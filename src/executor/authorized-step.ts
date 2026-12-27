/**
 * The one way a plan step reaches a tool handler (Enterprise M3).
 *
 * Every caller that runs workflow steps wraps the executor with
 * `authorizedStepExecutor`. Before a step is handed to a handler it is
 * checked against what was stored and decided, read from the database at
 * that moment and never from the caller:
 *
 *  - the plan is stored, unchanged since it was written (its checksum), and
 *    this step is one of its steps, parameter for parameter;
 *  - a compensation step undoes a step of that plan, with the action and
 *    adapter the plan gave for it;
 *  - the policy decision on the plan's intent was not a denial;
 *  - the tenant the plan belongs to, if any, is active;
 *  - where the plan, the step or the policy decision calls for approval, one
 *    is on record for this workflow and this plan (see approval-records.ts).
 *
 * A refusal is a failed step with a stable code. Nothing is run.
 *
 * Not checked here yet: a policy decision per step. The governed release
 * path has its own, stricter checks and does not use this.
 */
import { canonicalJson, computePlanChecksum } from '../core/crypto.js';
import { queryOne } from '../core/database.js';
import { componentLogger } from '../core/logger.js';
import type { PlanStep, StepErrorCode, StepExecutionResult } from '../core/types.js';
import type { ExecutionContext } from '../workflow/index.js';
import { getMetricsRegistry } from '../observability/metrics.js';
import { usableWorkflowApproval } from '../workflow/approval-records.js';
import { getExecutor } from './index.js';

const logger = componentLogger('authorized-step');

export type StepRunner = (step: PlanStep, context: ExecutionContext) => Promise<StepExecutionResult>;

const COMPENSATION_SUFFIX = '-compensation';

/** Why this step may not run, or null when it may. Reads stored state only. */
export function stepRefusal(step: PlanStep, context: ExecutionContext): { code: StepErrorCode; detail: string } | null {
  const plan = queryOne<{ plan_id: string; intent_id: string; version: number; steps: string; checksum: string; tenant_id: string | null; approval_required: number }>(
    'SELECT plan_id, intent_id, version, steps, checksum, tenant_id, approval_required FROM plans WHERE plan_id = ?', [context.planId]);
  if (!plan) return { code: 'plan_mismatch', detail: 'no stored plan for this workflow' };

  let stored: PlanStep[];
  try { stored = JSON.parse(plan.steps) as PlanStep[]; } catch { return { code: 'plan_mismatch', detail: 'the stored plan cannot be read' }; }
  if (computePlanChecksum({ planId: plan.plan_id, intentId: plan.intent_id, version: plan.version, steps: stored }) !== plan.checksum) {
    return { code: 'plan_mismatch', detail: 'the stored plan no longer matches its checksum' };
  }
  if (plan.intent_id !== context.intentId) return { code: 'plan_mismatch', detail: 'the workflow names a different intent than the plan' };

  let stepNeedsApproval = false;
  if (step.stepId.endsWith(COMPENSATION_SUFFIX)) {
    const original = stored.find((s) => s.stepId === step.stepId.slice(0, -COMPENSATION_SUFFIX.length));
    const undo = original?.compensationAction;
    if (!undo || undo.action !== step.action || undo.toolAdapter !== step.toolAdapter) {
      return { code: 'plan_mismatch', detail: 'this compensation is not the one the plan gives for that step' };
    }
    const { _originalOutputs: _ignored, ...given } = step.parameters;
    if (canonicalJson(given) !== canonicalJson(undo.parameters ?? {})) {
      return { code: 'plan_mismatch', detail: 'this compensation has different parameters than the plan gives' };
    }
  } else {
    const planned = stored.find((s) => s.stepId === step.stepId);
    if (!planned) return { code: 'plan_mismatch', detail: 'this step is not part of the stored plan' };
    const same = (a: PlanStep, b: PlanStep) =>
      a.action === b.action && a.toolAdapter === b.toolAdapter && canonicalJson(a.parameters ?? {}) === canonicalJson(b.parameters ?? {});
    if (!same(planned, step)) return { code: 'plan_mismatch', detail: 'this step differs from the stored plan (action, adapter or parameters)' };
    stepNeedsApproval = planned.approvalRequired === true;
  }

  const intent = queryOne<{ policy_status: string; tenant_id: string | null }>(
    'SELECT policy_status, tenant_id FROM intents WHERE intent_id = ?', [plan.intent_id]);
  if (!intent) return { code: 'plan_mismatch', detail: 'the plan has no stored intent' };
  if (intent.policy_status === 'denied') return { code: 'policy_denied', detail: 'policy denied this intent; none of its steps may run' };

  const tenantId = plan.tenant_id ?? intent.tenant_id;
  if (tenantId) {
    // A tenant with no row predates the registry and is treated as active, as the registry does.
    const tenant = queryOne<{ status: string }>('SELECT status FROM tenants WHERE tenant_id = ?', [tenantId]);
    if (tenant && tenant.status !== 'active') return { code: 'tenant_not_active', detail: 'the tenant this plan belongs to is not active' };
  }

  // Approval: needed when the plan, this step or the policy decision on the intent says so. It must be
  // on record for this workflow and this plan, unexpired, from someone other than the requester.
  // Undoing a step that already ran is not held back by it.
  const isCompensation = step.stepId.endsWith(COMPENSATION_SUFFIX);
  if (!isCompensation && (plan.approval_required === 1 || stepNeedsApproval || intent.policy_status === 'pending')) {
    if (!usableWorkflowApproval(context.workflowId)) {
      return { code: 'approval_required', detail: 'this step needs an approval that is on record for this workflow and plan, unexpired, from someone other than the requester' };
    }
  }
  return null;
}

/** Wrap a step runner so that no step reaches it unless `stepRefusal` finds nothing. */
export function authorizedStepExecutor(run?: StepRunner): StepRunner {
  return async (step, context) => {
    const started = Date.now();
    const refusal = stepRefusal(step, context);
    if (refusal) {
      getMetricsRegistry().inc('aegis_step_authorization_refused_total', 1);
      logger.error({ stepId: step.stepId, workflowId: context.workflowId, code: refusal.code }, 'Step refused before execution');
      return {
        stepId: step.stepId, status: 'failed', outputs: {}, error: `${refusal.code}: ${refusal.detail}; nothing was run`,
        errorCode: refusal.code, durationMs: Date.now() - started, costIncurred: 0,
      };
    }
    return (run ?? ((s, c) => getExecutor().executeStep(s, c)))(step, context);
  };
}
