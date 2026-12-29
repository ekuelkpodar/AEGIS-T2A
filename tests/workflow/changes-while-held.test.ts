/**
 * Enterprise M4 exit tests: what changes while a workflow is held.
 *
 * A held workflow can wait for days. When it goes on, each step still
 * passes the step gate as things stand then, not as they stood when the
 * workflow began.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resetConfig } from '../../src/core/config.js';
import { computePlanChecksum } from '../../src/core/crypto.js';
import { closeDatabase, execute, runMigrations } from '../../src/core/database.js';
import { generateIntentId, generatePlanId, generateStepId } from '../../src/core/ids.js';
import type { PlanManifest, PlanStep, StepExecutionResult } from '../../src/core/types.js';
import { authorizedStepExecutor } from '../../src/executor/authorized-step.js';
import { parseNamedOperations, setNamedOperations } from '../../src/executor/named-operations.js';
import { WORKFLOW_APPROVAL_TTL_MS, recordWorkflowApproval } from '../../src/workflow/approval-records.js';
import { WorkflowEngine } from '../../src/workflow/index.js';
import { stubPdp } from '../helpers/stub-pdp.js';

const dbPath = join(tmpdir(), `aegis-changes-held-${randomUUID()}.db`);
beforeAll(() => { process.env['DATABASE_PATH'] = dbPath; resetConfig(); runMigrations(); });
afterAll(() => { closeDatabase(); if (existsSync(dbPath)) unlinkSync(dbPath); delete process.env['DATABASE_PATH']; resetConfig(); });

/** Three writes, each with an undo. The second one's answer is lost the first time it is sent. */
async function held(options: { tenantId?: string; approvalRequired?: boolean; approvedAt?: Date; thirdIsOperation?: boolean } = {}) {
  const now = new Date().toISOString();
  const planId = generatePlanId();
  const intentId = generateIntentId();
  const steps: PlanStep[] = ['first', 'second', 'third'].map((action, i) => ({
    stepId: generateStepId(), planId, sequenceNumber: i, action, description: action, toolAdapter: 'http',
    parameters: { url: `http://127.0.0.1:9/${action}`, body: { n: i } }, sideEffect: true, dependencies: [], requiredCapabilities: [],
    idempotencyKey: `idem-${planId}-${i}`, estimatedCost: 0, estimatedDuration: 1, riskLevel: 'low', approvalRequired: false, timeout: 1000,
    compensationAction: { action: `undo_${action}`, toolAdapter: 'http', parameters: { url: `http://127.0.0.1:9/${action}/undo` }, idempotencyKey: `undo-${planId}-${i}` },
  }));
  if (options.thirdIsOperation) Object.assign(steps[2]!, { toolAdapter: 'op:orders.add_note', parameters: { text: 'hello' } });
  const plan: PlanManifest = {
    planId, intentId, version: 1, createdAt: now, updatedAt: now, steps, totalEstimatedCost: 0, totalEstimatedDuration: 1,
    riskLevel: 'low', approvalRequired: options.approvalRequired === true, checksum: '',
  };
  plan.checksum = computePlanChecksum(plan);
  const tenantId = options.tenantId ?? null;
  if (tenantId) execute("INSERT INTO tenants (tenant_id, display_name, status, created_at, updated_at) VALUES (?, 'T', 'active', ?, ?)", [tenantId, now, now]);
  execute(
    `INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, policy_status, confidence, created_at, updated_at, tenant_id)
     VALUES (?, 'user-1', 'test', '{}', 'low', 'internal', '{}', 'approved', 0.9, ?, ?, ?)`, [intentId, now, now, tenantId]);
  execute(
    `INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at, tenant_id)
     VALUES (?, ?, 1, ?, 0, 1, 'low', ?, ?, ?, ?, ?)`, [planId, intentId, JSON.stringify(steps), options.approvalRequired ? 1 : 0, plan.checksum, now, now, tenantId]);

  let deny = false;
  // A stand-in with the step policy's shape. The rules themselves are tested in Rego.
  const pdp = stubPdp((_path, input) => {
    if (deny) return { outcome: 'DENY', policyId: 'aegis.step', ruleId: 'step-deny-now', reason: 'the policy changed' };
    const facts = input as { operation?: { id: string }; tenant_policy?: { enabled_operations: string[] }; compensation?: boolean };
    if (facts.operation && facts.compensation !== true && !facts.tenant_policy?.enabled_operations.includes(facts.operation.id)) {
      return { outcome: 'DENY', policyId: 'aegis.step', ruleId: 'operation-not-enabled-stub', reason: 'the tenant does not enable this operation' };
    }
    return { outcome: 'ALLOW', policyId: 'aegis.step', ruleId: 'step-allow-stub' };
  });
  let lost = false;
  const sent: string[] = [];
  const handler = vi.fn(async (s: PlanStep): Promise<StepExecutionResult> => {
    sent.push(s.action);
    if (s.action === 'second' && !lost) {
      lost = true;
      return { stepId: s.stepId, status: 'failed', outputs: {}, error: 'outcome_uncertain: the answer was lost', errorCode: 'outcome_uncertain', durationMs: 1, costIncurred: 0 };
    }
    return { stepId: s.stepId, status: 'completed', outputs: { ran: true }, durationMs: 1, costIncurred: 0 };
  });
  const engine = new WorkflowEngine();
  await engine.initialize();
  engine.setStepExecutor(authorizedStepExecutor(handler, pdp));
  const workflow = await engine.createWorkflow(plan);
  if (options.approvalRequired) {
    await engine.approveWorkflow(workflow.workflowId, 'approver-1').catch(() => undefined);
    recordWorkflowApproval({ workflowId: workflow.workflowId, planId, approverId: 'approver-1' }, options.approvedAt ?? new Date());
  }
  const state = await engine.startWorkflow(workflow.workflowId, plan);
  expect(state.status, state.error).toBe('paused');
  expect(state.error).toMatch(/^outcome_uncertain:/);
  expect(sent).toEqual(['first', 'second']);
  const resolve = (happened: boolean) => engine.resolveUncertainStep(workflow.workflowId, plan, { happened, resolvedBy: 'approver-1', note: 'looked at the provider' });
  return { engine, plan, workflowId: workflow.workflowId, sent, resolve, denyFromNow: () => { deny = true; }, tenantId, pdp };
}

const notUndone = (state: { error?: string | undefined }) => state.error?.split('compensation_incomplete: not undone: ')[1] ?? '';

describe('what changes while a workflow is held', () => {
  it('the policy now denies: nothing more is sent, not the next step and not the undos, and the workflow says so', async () => {
    const a = await held();
    a.denyFromNow();
    const state = await a.resolve(true);
    expect(a.sent).toEqual(['first', 'second']);
    expect(state.status).toBe('failed');
    expect(state.error).toMatch(/^policy_denied: policy rule step-deny-now: the policy changed; nothing was run \| compensation_incomplete: not undone: /);
    // Both steps that happened are named as not undone, each with why.
    for (const step of a.plan.steps.slice(0, 2)) expect(notUndone(state)).toContain(`${step.stepId} (policy_denied:`);
    expect(notUndone(state)).not.toContain(a.plan.steps[2]!.stepId);

    // Settled as "did not happen": only the first step is there to undo, and its undo is refused the same way.
    const b = await held();
    b.denyFromNow();
    const failed = await b.resolve(false);
    expect(b.sent).toEqual(['first', 'second']);
    expect(failed.status).toBe('failed');
    expect(notUndone(failed)).toContain(`${b.plan.steps[0]!.stepId} (policy_denied:`);
    expect(notUndone(failed)).not.toContain(b.plan.steps[1]!.stepId);
  });

  it('the tenant was suspended: the same, with tenant_not_active', async () => {
    for (const happened of [true, false]) {
      const a = await held({ tenantId: `tenant-${randomUUID()}` });
      execute("UPDATE tenants SET status = 'suspended' WHERE tenant_id = ?", [a.tenantId]);
      const state = await a.resolve(happened);
      expect(a.sent).toEqual(['first', 'second']);
      expect(state.status).toBe('failed');
      expect(notUndone(state)).toContain(`${a.plan.steps[0]!.stepId} (tenant_not_active:`);
      // The step policy is not asked about a suspended tenant's steps at all.
      expect(a.pdp.calls.length, String(happened)).toBe(2);
    }
  });

  it('the approval ran out: the workflow waits for a new one, and then goes on without sending anything twice', async () => {
    const a = await held({ approvalRequired: true, approvedAt: new Date(Date.now() - WORKFLOW_APPROVAL_TTL_MS + 400) });
    await new Promise((r) => setTimeout(r, 450));
    const waiting = await a.resolve(true);
    expect(waiting).toMatchObject({ status: 'awaiting_approval', currentStepId: a.plan.steps[2]!.stepId });
    expect(waiting.error).toBeUndefined();
    expect(a.sent).toEqual(['first', 'second']);
    // Starting it again without a new approval changes nothing.
    await expect(a.engine.startWorkflow(a.workflowId, a.plan)).rejects.toThrow('Workflow requires approval before execution');
    expect(a.sent).toEqual(['first', 'second']);

    await a.engine.approveWorkflow(a.workflowId, 'approver-2');
    recordWorkflowApproval({ workflowId: a.workflowId, planId: a.plan.planId, approverId: 'approver-2' });
    expect((await a.engine.startWorkflow(a.workflowId, a.plan)).status).toBe('completed');
    expect(a.sent).toEqual(['first', 'second', 'third']);
  });

  it('an approval that ran out does not hold back the undos', async () => {
    const a = await held({ approvalRequired: true, approvedAt: new Date(Date.now() - WORKFLOW_APPROVAL_TTL_MS + 400) });
    await new Promise((r) => setTimeout(r, 450));
    const state = await a.resolve(false);
    expect(state.status).toBe('failed');
    expect(state.error).not.toContain('compensation_incomplete');
    expect(a.sent).toEqual(['first', 'second', 'undo_first']);
  });

  it('the tenant no longer enables the operation: the policy is asked with the tenant\'s list as it is now', async () => {
    setNamedOperations(parseNamedOperations({ operations: [{
      id: 'orders.add_note', description: 'Add a note', owner: 'order-desk', origin: 'https://orders.example.com', method: 'POST', path: '/v1/notes', effect: 'write',
      dataClasses: ['order-notes'], parameters: { text: { type: 'string', in: 'body', maxLength: 100 } },
    }] }));
    try {
      const tenantId = `tenant-${randomUUID()}`;
      const enable = (operations: string[]) => execute(
        `INSERT INTO tenant_policy (tenant_id, version, release_freeze, enabled_operations, updated_at, updated_by) VALUES (?, 1, 0, ?, ?, 'test')
         ON CONFLICT(tenant_id) DO UPDATE SET enabled_operations = excluded.enabled_operations`, [tenantId, JSON.stringify(operations), new Date().toISOString()]);
      enable(['orders.add_note']);
      const a = await held({ tenantId, thirdIsOperation: true });
      enable([]);
      const state = await a.resolve(true);
      const asked = a.pdp.calls.filter((c) => (c.input as { step: { tool_adapter: string } }).step.tool_adapter === 'op:orders.add_note');
      expect(asked).toHaveLength(1);
      expect((asked[0]!.input as { tenant_policy: { enabled_operations: string[] } }).tenant_policy.enabled_operations).toEqual([]);
      // The stand-in policy refuses an operation the tenant does not enable, as the step policy's own rule does.
      expect(state.status).toBe('failed');
      expect(state.error).toMatch(/^policy_denied: policy rule operation-not-enabled-stub/);
      expect(state.error).not.toContain('compensation_incomplete');
      // The operation was not sent. The two steps before it were undone, newest first: their undos are still allowed.
      expect(a.sent).toEqual(['first', 'second', 'undo_second', 'undo_first']);
    } finally {
      setNamedOperations([]);
    }
  });
});
