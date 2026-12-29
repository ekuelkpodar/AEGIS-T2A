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
 * Then the policy decision point is asked about the step (aegis.step), as
 * stored and with the approval as recorded. Anything but ALLOW, including no
 * answer, is a refusal.
 *
 * A refusal is a failed step with a stable code. Nothing is run. The
 * governed release path has its own, stricter checks and does not use this.
 */
import { canonicalJson, computePlanChecksum, sha256 } from '../core/crypto.js';
import { queryOne } from '../core/database.js';
import { componentLogger } from '../core/logger.js';
import { getPolicyDecisionPoint, type PolicyDecisionPoint } from '../core/pdp.js';
import type { PlanStep, StepErrorCode, StepExecutionResult } from '../core/types.js';
import type { ExecutionContext } from '../workflow/index.js';
import { getMetricsRegistry } from '../observability/metrics.js';
import { usableWorkflowApproval } from '../workflow/approval-records.js';
import { getExecutor } from './index.js';
import { isGenericWrite, operationFor } from './manifests.js';
import { VERIFY_SUFFIX, isNamedOperationAdapter, namedManifest, namedOperation, operationDigest, verifyStepFor } from './named-operations.js';
import { getTenantPolicy } from '../release/tenant-policy.js';

const logger = componentLogger('authorized-step');

export type StepRunner = (step: PlanStep, context: ExecutionContext) => Promise<StepExecutionResult>;

const COMPENSATION_SUFFIX = '-compensation';

type Refusal = { code: StepErrorCode; detail: string };
/** What the stored state says about a step: a refusal, or the facts the policy is asked about. */
/** `planned` is what the policy is asked about: the stored step, or for a compensation the stored undo of it. */
type StoredCheck = { refusal: Refusal } | { refusal: null; planned: PlanStep; compensation: boolean; verification: boolean; approved: boolean; tenantId: string | null };

/** Why this step may not run by stored state alone, or null. The policy decision comes after this. */
export function stepRefusal(step: PlanStep, context: ExecutionContext): Refusal | null {
  return checkStored(step, context).refusal;
}

function checkStored(step: PlanStep, context: ExecutionContext): StoredCheck {
  const refuse = (code: StepErrorCode, detail: string): StoredCheck => ({ refusal: { code, detail } });
  const plan = queryOne<{ plan_id: string; intent_id: string; version: number; steps: string; checksum: string; tenant_id: string | null; approval_required: number }>(
    'SELECT plan_id, intent_id, version, steps, checksum, tenant_id, approval_required FROM plans WHERE plan_id = ?', [context.planId]);
  if (!plan) return refuse('plan_mismatch', 'no stored plan for this workflow');

  let stored: PlanStep[];
  try { stored = JSON.parse(plan.steps) as PlanStep[]; } catch { return refuse('plan_mismatch', 'the stored plan cannot be read'); }
  if (computePlanChecksum({ planId: plan.plan_id, intentId: plan.intent_id, version: plan.version, steps: stored }) !== plan.checksum) {
    return refuse('plan_mismatch', 'the stored plan no longer matches its checksum');
  }
  if (plan.intent_id !== context.intentId) return refuse('plan_mismatch', 'the workflow names a different intent than the plan');

  let stepNeedsApproval = false;
  let isVerification = false;
  let plannedStep: PlanStep | null = null;
  if (step.stepId.endsWith(COMPENSATION_SUFFIX)) {
    const original = stored.find((s) => s.stepId === step.stepId.slice(0, -COMPENSATION_SUFFIX.length));
    const undo = original?.compensationAction;
    if (!undo || undo.action !== step.action || undo.toolAdapter !== step.toolAdapter) {
      return refuse('plan_mismatch', 'this compensation is not the one the plan gives for that step');
    }
    const { _originalOutputs: _ignored, ...given } = step.parameters;
    if (canonicalJson(given) !== canonicalJson(undo.parameters ?? {})) {
      return refuse('plan_mismatch', 'this compensation has different parameters than the plan gives');
    }
    // An undo changes something by definition, and carries the risk level of the step it undoes.
    plannedStep = { ...original, action: undo.action, toolAdapter: undo.toolAdapter, parameters: undo.parameters ?? {}, sideEffect: true };
  } else if (step.stepId.endsWith(VERIFY_SUFFIX) && !stored.some((s) => s.stepId === step.stepId)) {
    // The read that tells whether a write of this plan happened. It is not in the plan; it is the one the
    // write's declaration gives, built here from the stored step and compared with what was handed in.
    const original = stored.find((s) => s.stepId === step.stepId.slice(0, -VERIFY_SUFFIX.length));
    const expected = original ? verifyStepFor(original) : null;
    if (!original || !expected) return refuse('plan_mismatch', 'the plan has no step whose operation declares this verification');
    if (expected.action !== step.action || expected.toolAdapter !== step.toolAdapter || canonicalJson(expected.parameters) !== canonicalJson(step.parameters ?? {})) {
      return refuse('plan_mismatch', 'this verification is not the one the write\'s declaration gives for that step');
    }
    stepNeedsApproval = original.approvalRequired === true;
    plannedStep = expected;
    isVerification = true;
  } else {
    const planned = stored.find((s) => s.stepId === step.stepId);
    if (!planned) return refuse('plan_mismatch', 'this step is not part of the stored plan');
    const same = (a: PlanStep, b: PlanStep) =>
      a.action === b.action && a.toolAdapter === b.toolAdapter && canonicalJson(a.parameters ?? {}) === canonicalJson(b.parameters ?? {});
    if (!same(planned, step)) return refuse('plan_mismatch', 'this step differs from the stored plan (action, adapter or parameters)');
    stepNeedsApproval = planned.approvalRequired === true;
    plannedStep = planned;
  }

  const intent = queryOne<{ policy_status: string; tenant_id: string | null }>(
    'SELECT policy_status, tenant_id FROM intents WHERE intent_id = ?', [plan.intent_id]);
  if (!intent) return refuse('plan_mismatch', 'the plan has no stored intent');
  if (intent.policy_status === 'denied') return refuse('policy_denied', 'policy denied this intent; none of its steps may run');

  const tenantId = plan.tenant_id ?? intent.tenant_id;
  if (tenantId) {
    // A tenant with no row predates the registry and is treated as active, as the registry does.
    const tenant = queryOne<{ status: string }>('SELECT status FROM tenants WHERE tenant_id = ?', [tenantId]);
    if (tenant && tenant.status !== 'active') return refuse('tenant_not_active', 'the tenant this plan belongs to is not active');
  }

  // Approval: needed when the plan, this step or the policy decision on the intent says so. It must be
  // on record for this workflow and this plan, unexpired, from someone other than the requester.
  // Undoing a step that already ran is not held back by it.
  const isCompensation = step.stepId.endsWith(COMPENSATION_SUFFIX);
  const approved = !isCompensation && usableWorkflowApproval(context.workflowId) !== null;
  if (!isCompensation && (plan.approval_required === 1 || stepNeedsApproval || intent.policy_status === 'pending')) {
    if (!approved) {
      return refuse('approval_required', 'this step needs an approval that is on record for this workflow and plan, unexpired, from someone other than the requester');
    }
  }
  if (!plannedStep) return refuse('plan_mismatch', 'this step is not part of the stored plan');
  return { refusal: null, planned: plannedStep, compensation: isCompensation, verification: isVerification, approved, tenantId: tenantId ?? null };
}

export const STEP_POLICY_PATH = 'aegis.step.decision';
/**
 * What an ALLOW may come with. The gate meets each one itself, after the step has run and before its
 * result goes anywhere else. An obligation it does not know is a reason not to run the step at all.
 */
export type StepObligation = { id: 'max_output_bytes'; value: number } | { id: 'hash_outputs' };

/** The obligations in a decision, or the reason they cannot be met. Nothing from the decision is echoed but a well-formed id. */
export function readObligations(raw: unknown): { obligations: StepObligation[] } | { unsupported: string } {
  if (raw === undefined || raw === null) return { obligations: [] };
  if (!Array.isArray(raw)) return { unsupported: 'the decision\'s obligations are not a list' };
  const obligations: StepObligation[] = [];
  for (const item of raw) {
    const id = item !== null && typeof item === 'object' ? (item as { obligation?: unknown }).obligation : undefined;
    if (id === 'hash_outputs') obligations.push({ id });
    else if (id === 'max_output_bytes') {
      const value = (item as { value?: unknown }).value;
      if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) return { unsupported: 'obligation max_output_bytes has no usable value' };
      obligations.push({ id, value });
    } else {
      return { unsupported: typeof id === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(id) ? `this version does not know obligation ${id}` : 'an obligation has no usable name' };
    }
  }
  return { obligations };
}

/** Meet the obligations on a step that ran. */
function meetObligations(result: StepExecutionResult, obligations: StepObligation[]): StepExecutionResult {
  if (result.status !== 'completed') return result;
  let outputs = result.outputs ?? {};
  const limit = obligations.filter((o): o is Extract<StepObligation, { id: 'max_output_bytes' }> => o.id === 'max_output_bytes').reduce((min, o) => Math.min(min, o.value), Infinity);
  if (Buffer.byteLength(JSON.stringify(outputs)) > limit) {
    return {
      ...result, status: 'failed', outputs: {}, errorCode: 'obligation_unmet',
      error: `obligation_unmet: the step ran, but its answer is larger than the ${limit} bytes the policy allows for it; the answer was not kept`,
    };
  }
  // The answer is known by its hash only: it is not stored, audited or handed to later steps.
  if (obligations.some((o) => o.id === 'hash_outputs')) outputs = { withheld: 'hash_outputs', sha256: sha256(canonicalJson(outputs)) };
  return { ...result, outputs };
}

/**
 * For a named operation: what its declaration says it carries, whether the plan belongs to a tenant, and
 * which operations that tenant has enabled and which it trusts.
 * Both are read from the installation's declaration and the tenant's stored policy, never from the plan.
 */
function operationFacts(toolAdapter: string, tenantId: string | null): Record<string, unknown> {
  const manifest = isNamedOperationAdapter(toolAdapter) ? namedManifest(toolAdapter) : undefined;
  const declaration = namedOperation(toolAdapter);
  if (!manifest) return {};
  const policy = tenantId ? getTenantPolicy(tenantId) : null;
  return {
    operation: {
      id: manifest.operations[0]!.operationId, uses_credential: manifest.credential !== undefined, data_classes: manifest.dataClasses, owner: manifest.owner,
      digest: declaration ? operationDigest(declaration) : null,
    },
    tenant_policy: {
      scoped: tenantId !== null,
      enabled_operations: policy?.enabledOperations ?? [],
      enabled_digests: policy?.enabledOperationDigests ?? {},
      trusted_operations: policy?.trustedOperations ?? [],
    },
  };
}

/** The step policy's rule catalog, for listing. */
export const STEP_CATALOG_PATH = 'aegis.step.catalog';

type Refuse = (refusal: Refusal, policyDecision?: StepExecutionResult['policyDecision']) => StepExecutionResult;
const refuser = (step: PlanStep, context: ExecutionContext, started: number): Refuse => (refusal, policyDecision) => {
  getMetricsRegistry().inc('aegis_step_authorization_refused_total', 1);
  logger.error({ stepId: step.stepId, workflowId: context.workflowId, code: refusal.code }, 'Step refused before execution');
  return {
    stepId: step.stepId, status: 'failed', outputs: {}, error: `${refusal.code}: ${refusal.detail}; nothing was run`,
    errorCode: refusal.code, durationMs: Date.now() - started, costIncurred: 0, ...(policyDecision ? { policyDecision } : {}),
  };
};

/**
 * The policy question and what follows from its answer, the same for every door: ask aegis.step about
 * `planned`, refuse on anything but ALLOW, run `step`, then meet the obligations the ALLOW came with.
 */
async function decideThenRun(
  planned: PlanStep, facts: { approved: boolean; tenantId: string | null; compensation: boolean; verification: boolean },
  step: PlanStep, context: ExecutionContext, refused: Refuse, run?: StepRunner, pdp?: PolicyDecisionPoint,
): Promise<StepExecutionResult> {
  let policyDecision: StepExecutionResult['policyDecision'];
  let obligations: StepObligation[] = [];
  {
    const decision = await (pdp ?? getPolicyDecisionPoint()).decide(STEP_POLICY_PATH, {
      // The effect is the operation's own where a manifest gives one: a writing call is a write, whatever the plan labels it.
      step: {
        tool_adapter: planned.toolAdapter, action: planned.action, risk_level: planned.riskLevel,
        side_effect: planned.sideEffect || operationFor(planned.toolAdapter, planned.parameters ?? {})?.effect === 'write',
        generic_write: isGenericWrite(planned.toolAdapter, planned.parameters ?? {}),
      },
      approved: facts.approved,
      ...operationFacts(planned.toolAdapter, facts.tenantId),
      ...(facts.compensation ? { compensation: true } : {}),
      ...(facts.verification ? { verification: true } : {}),
    });
    getMetricsRegistry().inc('aegis_step_policy_decisions_total', 1);
    policyDecision = {
      policyId: decision.policyId, ...(decision.policyRevision ? { policyRevision: decision.policyRevision } : {}),
      ruleId: decision.ruleId, outcome: decision.outcome,
    };
    const read = decision.outcome === 'ALLOW' && !decision.failure ? readObligations(decision.result?.['obligations']) : { obligations: [] };
    if ('unsupported' in read) {
      return refused({ code: 'obligation_unsupported', detail: `policy rule ${decision.ruleId} allows this step only under a condition that cannot be met here (${read.unsupported})` }, policyDecision);
    }
    obligations = read.obligations;
    if (obligations.length > 0) policyDecision = { ...policyDecision, obligations: obligations.map((o) => o.id).sort() };
    if (decision.failure) {
      return refused({ code: 'policy_unavailable', detail: `no usable policy decision for this step (${decision.failure.kind})` }, policyDecision);
    }
    if (decision.outcome === 'AWAIT_APPROVAL') return refused({ code: 'approval_required', detail: `policy rule ${decision.ruleId}: ${decision.reason}` }, policyDecision);
    if (decision.outcome !== 'ALLOW') return refused({ code: 'policy_denied', detail: `policy rule ${decision.ruleId}: ${decision.reason}` }, policyDecision);
  }
  const result = meetObligations(await (run ?? ((s, c) => getExecutor().executeStep(s, c)))(step, context), obligations);
  return policyDecision ? { ...result, policyDecision } : result;
}

/**
 * Wrap a step runner so that no step reaches it unless the stored state allows it and the policy
 * decision point says ALLOW for this step. The policy is asked about the step as stored, with the
 * approval as recorded. No answer, or an answer that cannot be read, is a refusal.
 * Undoing a step that already ran is put to the policy too, marked as a compensation: the policy
 * does not hold it for an approval, but a deny, or no answer, stops it.
 */
export function authorizedStepExecutor(run?: StepRunner, pdp?: PolicyDecisionPoint): StepRunner {
  return async (step, context) => {
    const refused = refuser(step, context, Date.now());
    const stored = checkStored(step, context);
    if (!('planned' in stored)) return refused(stored.refusal);
    return decideThenRun(stored.planned, stored, step, context, refused, run, pdp);
  };
}

/**
 * A declared read made for a governed operation, outside a stored workflow plan. The caller has made its own
 * stored checks (the governed release path does); this adds what the step gate adds for a named operation:
 * the tenant is active, and aegis.step is asked with the operation's declaration and the tenant's own list
 * of enabled operations and reviewed digests, then its obligations are met. It can only read: anything but a
 * declared operation whose effect is `read` is refused here, whatever the policy would say.
 */
export async function authorizedDeclaredRead(
  step: PlanStep, context: ExecutionContext, facts: { tenantId: string; approved: boolean }, run?: StepRunner, pdp?: PolicyDecisionPoint,
): Promise<StepExecutionResult> {
  const refused = refuser(step, context, Date.now());
  const declaration = namedOperation(step.toolAdapter);
  if (!isNamedOperationAdapter(step.toolAdapter) || !declaration) {
    return refused({ code: 'capability_unavailable', detail: 'this installation declares no such operation' });
  }
  if (declaration.effect !== 'read') return refused({ code: 'policy_denied', detail: 'only a declared read may be made this way' });
  const tenant = queryOne<{ status: string }>('SELECT status FROM tenants WHERE tenant_id = ?', [facts.tenantId]);
  if (tenant && tenant.status !== 'active') return refused({ code: 'tenant_not_active', detail: 'the tenant this read is made for is not active' });
  const planned: PlanStep = { ...step, sideEffect: false };
  return decideThenRun(planned, { approved: facts.approved, tenantId: facts.tenantId, compensation: false, verification: false }, planned, context, refused, run, pdp);
}
