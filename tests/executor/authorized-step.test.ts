/**
 * Enterprise M3: the one gate a workflow step passes before a tool handler
 * sees it. Each refusal is a failed step with a stable code, and the
 * handler is never called.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { spawnSync } from 'child_process';
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join, relative, sep } from 'path';
import { resetConfig } from '../../src/core/config.js';
import { getAuditLedger } from '../../src/audit/index.js';
import { computePlanChecksum, verifyObjectSignature } from '../../src/core/crypto.js';
import { closeDatabase, execute, queryAll, runMigrations } from '../../src/core/database.js';
import { OpaPdp, type PolicyDecisionPoint } from '../../src/core/pdp.js';
import { generateIntentId, generatePlanId, generateStepId } from '../../src/core/ids.js';
import { EventType, type PlanManifest, type PlanStep, type StepExecutionResult } from '../../src/core/types.js';
import { STEP_POLICY_PATH, authorizedStepExecutor, readObligations, stepRefusal } from '../../src/executor/authorized-step.js';
import { WORKFLOW_APPROVAL_TTL_MS, recordWorkflowApproval, usableWorkflowApproval } from '../../src/workflow/approval-records.js';
import { type ExecutionContext, WorkflowEngine } from '../../src/workflow/index.js';
import { closedPort } from '../helpers/fake-opa.js';
import { stubPdp } from '../helpers/stub-pdp.js';
import { startRealOpa, type RealOpa } from '../helpers/real-opa.js';

const dbPath = join(tmpdir(), `aegis-authorized-step-${randomUUID()}.db`);
beforeAll(() => { process.env['DATABASE_PATH'] = dbPath; resetConfig(); runMigrations(); });
afterAll(() => { closeDatabase(); if (existsSync(dbPath)) unlinkSync(dbPath); delete process.env['DATABASE_PATH']; resetConfig(); });

interface Options { policyStatus?: string; tenantId?: string | null; compensation?: boolean }
function store(options: Options = {}): PlanManifest {
  const now = new Date().toISOString();
  const planId = generatePlanId();
  const step: PlanStep = {
    stepId: generateStepId(), planId, sequenceNumber: 0, action: 'post_note', description: 'Post a note', toolAdapter: 'http',
    parameters: { url: 'http://127.0.0.1:9/notes', body: { text: 'hello' } }, sideEffect: true, dependencies: [], requiredCapabilities: [],
    idempotencyKey: `idem-${planId}`, estimatedCost: 1, estimatedDuration: 1, riskLevel: 'low', approvalRequired: false, timeout: 1000,
    ...(options.compensation ? { compensationAction: { action: 'delete_note', toolAdapter: 'http', parameters: { url: 'http://127.0.0.1:9/notes/1' }, idempotencyKey: `undo-${planId}` } } : {}),
  };
  const intentId = generateIntentId();
  const plan: PlanManifest = {
    planId, intentId, version: 1, createdAt: now, updatedAt: now, steps: [step], totalEstimatedCost: 1, totalEstimatedDuration: 1,
    riskLevel: 'low', approvalRequired: false, checksum: '',
  };
  plan.checksum = computePlanChecksum(plan);
  execute(
    `INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, policy_status, confidence, created_at, updated_at, tenant_id)
     VALUES (?, 'user-1', 'test', '{}', 'low', 'internal', '{}', ?, 0.9, ?, ?, ?)`, [intentId, options.policyStatus ?? 'approved', now, now, options.tenantId ?? null]);
  execute(
    `INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at, tenant_id)
     VALUES (?, ?, 1, ?, 1, 1, 'low', 0, ?, ?, ?, ?)`, [planId, intentId, JSON.stringify(plan.steps), plan.checksum, now, now, options.tenantId ?? null]);
  return plan;
}
const contextOf = (plan: PlanManifest) => ({ workflowId: 'wfl_test', planId: plan.planId, intentId: plan.intentId, variables: new Map(), stepOutputs: new Map() });
const ok = (step: PlanStep): StepExecutionResult => ({ stepId: step.stepId, status: 'completed', outputs: { ran: true }, durationMs: 1, costIncurred: 1 });

/** A stand-in for the step policy with its shape: approval for risky steps, otherwise allow. The rules themselves are tested in Rego and, below, with a real OPA. */
const stepPolicy = () => stubPdp((_path, input) => {
  const risky = input.step.risk_level === 'high' || input.step.risk_level === 'destructive' || (input.step.risk_level === 'medium' && input.step.side_effect);
  return risky && input.approved !== true && input.compensation !== true
    ? { outcome: 'AWAIT_APPROVAL', policyId: 'aegis.step', ruleId: 'step-approval-stub', reason: 'needs a recorded approval' }
    : { outcome: 'ALLOW', policyId: 'aegis.step', ruleId: 'step-allow-stub' };
});

async function attempt(plan: PlanManifest, step: PlanStep, context = contextOf(plan), pdp: PolicyDecisionPoint = stepPolicy()) {
  const handler = vi.fn(async (s: PlanStep) => ok(s));
  const result = await authorizedStepExecutor(handler, pdp)(step, context);
  return { result, called: handler.mock.calls.length };
}

describe('a step that is what was stored and decided', () => {
  it('runs, with the handler\'s own result', async () => {
    const plan = store();
    const { result, called } = await attempt(plan, plan.steps[0]!);
    expect([result.status, result.outputs, called]).toEqual(['completed', { ran: true }, 1]);
    expect(stepRefusal(plan.steps[0]!, contextOf(plan))).toBeNull();
  });

  it('runs for a tenant with no registry row', async () => {
    const older = store({ tenantId: 'tenant-from-before-the-registry' });
    expect((await attempt(older, older.steps[0]!)).called).toBe(1);
  });
});

describe('a step that is not', () => {
  const refused = (r: { result: StepExecutionResult; called: number }, code: string) => {
    expect(r.called).toBe(0);
    expect(r.result).toMatchObject({ status: 'failed', errorCode: code, outputs: {}, costIncurred: 0 });
    expect(r.result.error).toMatch(new RegExp(`^${code}: .*; nothing was run$`));
  };

  it('changed parameters, adapter or action: plan_mismatch', async () => {
    const plan = store();
    const step = plan.steps[0]!;
    refused(await attempt(plan, { ...step, parameters: { ...step.parameters, url: 'http://127.0.0.1:9/admin' } }), 'plan_mismatch');
    refused(await attempt(plan, { ...step, parameters: { ...step.parameters, extra: true } }), 'plan_mismatch');
    refused(await attempt(plan, { ...step, toolAdapter: 'webhook' }), 'plan_mismatch');
    refused(await attempt(plan, { ...step, action: 'delete_everything' }), 'plan_mismatch');
  });

  it('a step from nowhere, or from another plan: plan_mismatch', async () => {
    const plan = store();
    const other = store();
    refused(await attempt(plan, { ...plan.steps[0]!, stepId: generateStepId() }), 'plan_mismatch');
    refused(await attempt(plan, other.steps[0]!), 'plan_mismatch');
    refused(await attempt(plan, plan.steps[0]!, { ...contextOf(plan), planId: 'pln_missing' }), 'plan_mismatch');
    refused(await attempt(plan, plan.steps[0]!, { ...contextOf(plan), intentId: other.intentId }), 'plan_mismatch');
  });

  it('a stored plan edited after it was written: plan_mismatch, even when the step given matches the edit', async () => {
    const plan = store();
    const edited = [{ ...plan.steps[0]!, parameters: { url: 'http://127.0.0.1:9/admin' } }];
    execute('UPDATE plans SET steps = ? WHERE plan_id = ?', [JSON.stringify(edited), plan.planId]);
    const r = await attempt(plan, edited[0]!);
    refused(r, 'plan_mismatch');
    expect(r.result.error).toContain('no longer matches its checksum');
  });

  it('an intent that policy denied: policy_denied, whatever the caller says', async () => {
    const plan = store({ policyStatus: 'denied' });
    refused(await attempt(plan, plan.steps[0]!), 'policy_denied');
    // Denied after the plan was made, before the step ran.
    const later = store();
    execute("UPDATE intents SET policy_status = 'denied' WHERE intent_id = ?", [later.intentId]);
    refused(await attempt(later, later.steps[0]!), 'policy_denied');
  });

  it('a suspended tenant: tenant_not_active', async () => {
    const now = new Date().toISOString();
    execute("INSERT INTO tenants (tenant_id, display_name, status, created_at, updated_at) VALUES ('tenant-gate', 'Gate', 'active', ?, ?)", [now, now]);
    const plan = store({ tenantId: 'tenant-gate' });
    expect((await attempt(plan, plan.steps[0]!)).called).toBe(1);
    execute("UPDATE tenants SET status = 'suspended' WHERE tenant_id = 'tenant-gate'");
    refused(await attempt(plan, plan.steps[0]!), 'tenant_not_active');
  });

  it('a compensation runs only as the plan gives it', async () => {
    const plan = store({ compensation: true });
    const undo = plan.steps[0]!.compensationAction!;
    const comp = (over: Partial<PlanStep> = {}): PlanStep => ({
      ...plan.steps[0]!, stepId: `${plan.steps[0]!.stepId}-compensation`, action: undo.action, toolAdapter: undo.toolAdapter,
      parameters: { ...undo.parameters, _originalOutputs: { id: 1 } }, ...over,
    });
    expect((await attempt(plan, comp())).called).toBe(1);
    refused(await attempt(plan, comp({ action: 'delete_all_notes' })), 'plan_mismatch');
    refused(await attempt(plan, comp({ parameters: { url: 'http://127.0.0.1:9/notes/2' } })), 'plan_mismatch');
    const none = store();
    refused(await attempt(none, { ...none.steps[0]!, stepId: `${none.steps[0]!.stepId}-compensation` }), 'plan_mismatch');
  });
});

describe('approval', () => {
  const refusedForApproval = (r: { result: StepExecutionResult; called: number }) => {
    expect(r.called).toBe(0);
    expect(r.result).toMatchObject({ status: 'failed', errorCode: 'approval_required', costIncurred: 0 });
  };
  /** A stored workflow for the plan, as the engine writes it. */
  async function workflowFor(plan: PlanManifest) {
    const engine = new WorkflowEngine();
    await engine.initialize();
    const workflow = await engine.createWorkflow(plan);
    return { engine, workflowId: workflow.workflowId, context: { ...contextOf(plan), workflowId: workflow.workflowId } };
  }
  const needing = (how: 'plan' | 'step' | 'policy'): PlanManifest => {
    const plan = store({ policyStatus: how === 'policy' ? 'pending' : 'approved' });
    if (how === 'plan') execute('UPDATE plans SET approval_required = 1 WHERE plan_id = ?', [plan.planId]);
    if (how === 'step') {
      plan.steps[0]!.approvalRequired = true;
      plan.checksum = computePlanChecksum(plan);
      execute('UPDATE plans SET steps = ?, checksum = ? WHERE plan_id = ?', [JSON.stringify(plan.steps), plan.checksum, plan.planId]);
    }
    return plan;
  };

  it('a step runs without one only when the plan, the step and the policy decision all say none is needed', async () => {
    for (const how of ['plan', 'step', 'policy'] as const) {
      const plan = needing(how);
      const { context } = await workflowFor(plan);
      refusedForApproval(await attempt(plan, plan.steps[0]!, context));
    }
  });

  it('an approval on record for this workflow and plan lets the step run', async () => {
    for (const how of ['plan', 'step', 'policy'] as const) {
      const plan = needing(how);
      const { workflowId, context } = await workflowFor(plan);
      const approval = recordWorkflowApproval({ workflowId, planId: plan.planId, approverId: 'approver-1', rationale: 'looked at it' });
      expect(approval).toMatchObject({ workflowId, planChecksum: plan.checksum, approverId: 'approver-1' });
      expect(Date.parse(approval!.expiresAt) - Date.parse(approval!.createdAt)).toBe(WORKFLOW_APPROVAL_TTL_MS);
      expect((await attempt(plan, plan.steps[0]!, context)).called, how).toBe(1);
    }
  });

  it('does not count: the requester\'s own, another workflow\'s, an expired one, one for a plan that changed, an edited row', async () => {
    const own = needing('plan');
    const a = await workflowFor(own);
    recordWorkflowApproval({ workflowId: a.workflowId, planId: own.planId, approverId: 'user-1' }); // user-1 made the intent
    refusedForApproval(await attempt(own, own.steps[0]!, a.context));

    const other = needing('plan');
    const b1 = await workflowFor(other);
    const b2 = await workflowFor(other);
    recordWorkflowApproval({ workflowId: b1.workflowId, planId: other.planId, approverId: 'approver-1' });
    refusedForApproval(await attempt(other, other.steps[0]!, b2.context));

    const old = needing('plan');
    const c = await workflowFor(old);
    recordWorkflowApproval({ workflowId: c.workflowId, planId: old.planId, approverId: 'approver-1' }, new Date(Date.now() - WORKFLOW_APPROVAL_TTL_MS));
    expect(usableWorkflowApproval(c.workflowId)).toBeNull();
    refusedForApproval(await attempt(old, old.steps[0]!, c.context));
    expect(usableWorkflowApproval(c.workflowId, new Date(Date.now() - 1000))).not.toBeNull(); // it was usable a second before it ran out

    // The plan is rewritten after approval (a valid checksum for the new steps): the approval was for the old one.
    const changed = needing('plan');
    const d = await workflowFor(changed);
    recordWorkflowApproval({ workflowId: d.workflowId, planId: changed.planId, approverId: 'approver-1' });
    const rewritten: PlanManifest = { ...changed, steps: [{ ...changed.steps[0]!, parameters: { url: 'http://127.0.0.1:9/admin' } }] };
    rewritten.checksum = computePlanChecksum(rewritten);
    execute('UPDATE plans SET steps = ?, checksum = ? WHERE plan_id = ?', [JSON.stringify(rewritten.steps), rewritten.checksum, changed.planId]);
    refusedForApproval(await attempt(rewritten, rewritten.steps[0]!, d.context));

    // Someone edits the approval row to name another approver or a later expiry: the signature no longer matches.
    const edited = needing('plan');
    const e = await workflowFor(edited);
    recordWorkflowApproval({ workflowId: e.workflowId, planId: edited.planId, approverId: 'user-1' });
    execute("UPDATE approvals SET approver_id = 'approver-1' WHERE workflow_id = ?", [e.workflowId]);
    refusedForApproval(await attempt(edited, edited.steps[0]!, e.context));
    const stretched = needing('plan');
    const f = await workflowFor(stretched);
    recordWorkflowApproval({ workflowId: f.workflowId, planId: stretched.planId, approverId: 'approver-1' }, new Date(Date.now() - WORKFLOW_APPROVAL_TTL_MS));
    execute("UPDATE approvals SET expires_at = '2099-01-01T00:00:00.000Z' WHERE workflow_id = ?", [f.workflowId]);
    refusedForApproval(await attempt(stretched, stretched.steps[0]!, f.context));
  });

  it('in the engine: a step that needs approval waits, runs once approved, and skipApproval no longer skips it', async () => {
    const plan = needing('step');
    const { engine, workflowId } = await workflowFor(plan);
    const handler = vi.fn(async (s: PlanStep) => ok(s));
    engine.setStepExecutor(authorizedStepExecutor(handler, stepPolicy()));
    expect((await engine.startWorkflow(workflowId, plan, { skipApproval: true })).status).toBe('awaiting_approval');
    expect(handler).not.toHaveBeenCalled();

    await engine.approveWorkflow(workflowId, 'approver-1');
    recordWorkflowApproval({ workflowId, planId: plan.planId, approverId: 'approver-1' });
    const done = await engine.startWorkflow(workflowId, plan);
    expect(done.status).toBe('completed'); // it used to pause again at the same step
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('in the engine: a step the policy holds for approval pauses the workflow; earlier steps are not undone, and it resumes once approved', async () => {
    // Two steps, neither marked as needing approval, in a plan stored as needing none. The second is high risk.
    const plan = store({ compensation: true });
    const second: PlanStep = { ...plan.steps[0]!, stepId: generateStepId(), sequenceNumber: 1, action: 'second', riskLevel: 'high', compensationAction: undefined };
    plan.steps.push(second);
    plan.checksum = computePlanChecksum(plan);
    execute('UPDATE plans SET steps = ?, checksum = ? WHERE plan_id = ?', [JSON.stringify(plan.steps), plan.checksum, plan.planId]);

    const { engine, workflowId } = await workflowFor(plan);
    const handler = vi.fn(async (s: PlanStep) => ok(s));
    engine.setStepExecutor(authorizedStepExecutor(handler, stepPolicy()));
    const paused = await engine.startWorkflow(workflowId, plan);
    expect(paused).toMatchObject({ status: 'awaiting_approval', currentStepId: second.stepId, completedSteps: [plan.steps[0]!.stepId], failedSteps: [] });
    expect(paused.error).toBeUndefined();
    // The first step ran once and was not undone: only it reached the handler.
    expect(handler.mock.calls.map(([s]) => s.stepId)).toEqual([plan.steps[0]!.stepId]);

    await engine.approveWorkflow(workflowId, 'approver-1');
    recordWorkflowApproval({ workflowId, planId: plan.planId, approverId: 'approver-1' });
    const done = await engine.startWorkflow(workflowId, plan);
    expect(done).toMatchObject({ status: 'completed', completedSteps: [plan.steps[0]!.stepId, second.stepId] });
    expect(handler.mock.calls.map(([s]) => s.stepId)).toEqual([plan.steps[0]!.stepId, second.stepId]); // the first was not run again
  });

  it('undoing a step that ran is not held back by a missing approval', async () => {
    const plan = store({ compensation: true });
    execute('UPDATE plans SET approval_required = 1 WHERE plan_id = ?', [plan.planId]);
    const { context } = await workflowFor(plan);
    const undo = plan.steps[0]!.compensationAction!;
    const comp: PlanStep = { ...plan.steps[0]!, stepId: `${plan.steps[0]!.stepId}-compensation`, action: undo.action, toolAdapter: undo.toolAdapter, parameters: { ...undo.parameters } };
    expect((await attempt(plan, comp, context)).called).toBe(1);
  });
});

describe('the policy decision on the step', () => {
  const risky = (): PlanManifest => {
    const plan = store();
    plan.steps[0]!.riskLevel = 'high';
    plan.checksum = computePlanChecksum(plan);
    execute('UPDATE plans SET steps = ?, checksum = ? WHERE plan_id = ?', [JSON.stringify(plan.steps), plan.checksum, plan.planId]);
    return plan;
  };

  it('is asked about the step as stored, with the approval as recorded, and its answer is kept on the result', async () => {
    const plan = risky();
    const pdp = stepPolicy();
    // The caller presents the step as low risk and read-only. The stored plan says otherwise.
    const r = await attempt(plan, { ...plan.steps[0]!, riskLevel: 'low', sideEffect: false }, contextOf(plan), pdp);
    expect(pdp.calls).toEqual([{ path: 'aegis.step.decision', input: { step: { tool_adapter: 'http', action: 'post_note', risk_level: 'high', side_effect: true, generic_write: false }, approved: false } }]);
    expect(r.called).toBe(0);
    expect(r.result).toMatchObject({ status: 'failed', errorCode: 'approval_required', policyDecision: { policyId: 'aegis.step', ruleId: 'step-approval-stub', outcome: 'AWAIT_APPROVAL' } });

    const fine = store();
    const allowed = await attempt(fine, fine.steps[0]!);
    expect(allowed.result).toMatchObject({ status: 'completed', policyDecision: { policyId: 'aegis.step', ruleId: 'step-allow-stub', outcome: 'ALLOW' } });
  });

  it('a denial, or no usable answer, stops the step', async () => {
    const plan = store();
    const denied = await attempt(plan, plan.steps[0]!, contextOf(plan), stubPdp(() => ({ outcome: 'DENY', policyId: 'aegis.step', ruleId: 'step-deny-malformed', reason: 'malformed' })));
    expect([denied.called, denied.result.errorCode, denied.result.error]).toEqual([0, 'policy_denied', 'policy_denied: policy rule step-deny-malformed: malformed; nothing was run']);

    const down = new OpaPdp({ url: `http://127.0.0.1:${await closedPort()}`, timeoutMs: 300 });
    const unavailable = await attempt(plan, plan.steps[0]!, contextOf(plan), down);
    expect(unavailable.called).toBe(0);
    expect(unavailable.result).toMatchObject({ status: 'failed', errorCode: 'policy_unavailable', costIncurred: 0 });
  });

  it('is not asked when the stored state already refuses; it is asked about undoing a step', async () => {
    const pdp = stepPolicy();
    const denied = store({ policyStatus: 'denied' });
    await attempt(denied, denied.steps[0]!, contextOf(denied), pdp);
    const plan = store({ compensation: true });
    const undo = plan.steps[0]!.compensationAction!;
    const comp: PlanStep = { ...plan.steps[0]!, stepId: `${plan.steps[0]!.stepId}-compensation`, action: undo.action, toolAdapter: undo.toolAdapter, parameters: { ...undo.parameters } };
    expect((await attempt(plan, comp, contextOf(plan), pdp)).called).toBe(1);
    // The undo is put to the policy as the stored undo, marked as a compensation, as a write, at the risk level of the step it undoes.
    expect(pdp.calls).toEqual([{ path: STEP_POLICY_PATH, input: {
      step: { tool_adapter: 'http', action: 'delete_note', risk_level: plan.steps[0]!.riskLevel, side_effect: true, generic_write: false }, approved: false, compensation: true,
    } }]);
  });

  it('an undo the policy denies, or gets no answer about, does not run', async () => {
    const plan = store({ compensation: true });
    const undo = plan.steps[0]!.compensationAction!;
    const comp: PlanStep = { ...plan.steps[0]!, stepId: `${plan.steps[0]!.stepId}-compensation`, action: undo.action, toolAdapter: undo.toolAdapter, parameters: { ...undo.parameters } };
    const denied = await attempt(plan, comp, contextOf(plan), stubPdp(() => ({ outcome: 'DENY', policyId: 'aegis.step', ruleId: 'step-deny-malformed', reason: 'no' })));
    expect([denied.called, denied.result.errorCode]).toEqual([0, 'policy_denied']);
    const down = new OpaPdp({ url: `http://127.0.0.1:${await closedPort()}`, timeoutMs: 300 });
    const unanswered = await attempt(plan, comp, contextOf(plan), down);
    expect([unanswered.called, unanswered.result.errorCode]).toEqual([0, 'policy_unavailable']);
  });

  const opaBin = process.env['AEGIS_OPA_BIN'] ?? 'opa';
  const haveOpa = spawnSync(opaBin, ['version'], { encoding: 'utf8' }).status === 0;
  describe.skipIf(!haveOpa)('with a real OPA and the shipped policy', () => {
    let server: RealOpa;
    let pdp: OpaPdp;
    beforeAll(async () => {
      server = await startRealOpa(opaBin);
      pdp = new OpaPdp({ url: server.url, timeoutMs: 2000 });
    }, 60_000);
    afterAll(() => { server?.stop(); });

    it('a low-risk step runs; a high-risk one waits for a recorded approval, then runs', async () => {
      const low = store();
      const ran = await attempt(low, low.steps[0]!, contextOf(low), pdp);
      expect(ran.result).toMatchObject({ status: 'completed', policyDecision: { policyId: 'aegis.step', ruleId: 'step-allow-low-risk-side-effect', outcome: 'ALLOW' } });

      const plan = risky();
      const engine = new WorkflowEngine();
      await engine.initialize();
      const workflow = await engine.createWorkflow(plan);
      const context = { ...contextOf(plan), workflowId: workflow.workflowId };
      const waiting = await attempt(plan, plan.steps[0]!, context, pdp);
      expect(waiting.called).toBe(0);
      expect(waiting.result).toMatchObject({ errorCode: 'approval_required', policyDecision: { ruleId: 'step-approval-high-risk', outcome: 'AWAIT_APPROVAL' } });

      recordWorkflowApproval({ workflowId: workflow.workflowId, planId: plan.planId, approverId: 'approver-1' });
      const approved = await attempt(plan, plan.steps[0]!, context, pdp);
      expect(approved.called).toBe(1);
      expect(approved.result.policyDecision).toEqual({ policyId: 'aegis.step', policyRevision: '2026-12-28.4', ruleId: 'step-allow-approved', outcome: 'ALLOW' });

      // Undoing a high-risk step is allowed by the shipped policy without an approval, and says by which rule.
      const undoable = store({ compensation: true });
      undoable.steps[0]!.riskLevel = 'high';
      undoable.checksum = computePlanChecksum(undoable);
      execute('UPDATE plans SET steps = ?, checksum = ? WHERE plan_id = ?', [JSON.stringify(undoable.steps), undoable.checksum, undoable.planId]);
      const u = undoable.steps[0]!.compensationAction!;
      const comp: PlanStep = { ...undoable.steps[0]!, stepId: `${undoable.steps[0]!.stepId}-compensation`, action: u.action, toolAdapter: u.toolAdapter, parameters: { ...u.parameters } };
      const undone = await attempt(undoable, comp, contextOf(undoable), pdp);
      expect(undone.called).toBe(1);
      expect(undone.result.policyDecision).toMatchObject({ ruleId: 'step-allow-compensation', outcome: 'ALLOW' });

      // Through the engine, the audit event names the policy, its revision, the rule and the outcome.
      const fresh = risky();
      engine.setStepExecutor(authorizedStepExecutor(async (s) => ok(s), pdp));
      const held = await engine.createWorkflow(fresh);
      await engine.startWorkflow(held.workflowId, fresh);
      expect(queryAll<{ policy_decision: string | null }>("SELECT event_type, error_code, success, policy_decision FROM audit_events WHERE workflow_id = ? ORDER BY rowid", [held.workflowId]).filter((e) => e.policy_decision))
        .toEqual([{ event_type: 'approval_requested', error_code: 'approval_required', success: 0, policy_decision: 'aegis.step@2026-12-28.4/step-approval-high-risk/AWAIT_APPROVAL' }]);
      // Held, not failed: no step_failed event is written for it.
      expect(queryAll("SELECT 1 FROM audit_events WHERE workflow_id = ? AND event_type = 'step_failed'", [held.workflowId])).toEqual([]);
    });
  });
});

describe('in the workflow engine', () => {
  it('a denied intent\'s workflow fails at its first step and the handler is never called', async () => {
    const plan = store({ policyStatus: 'denied' });
    const engine = new WorkflowEngine();
    await engine.initialize();
    const handler = vi.fn(async (s: PlanStep) => ok(s));
    engine.setStepExecutor(authorizedStepExecutor(handler, stepPolicy()));
    const workflow = await engine.createWorkflow(plan);
    const done = await engine.startWorkflow(workflow.workflowId, plan, { skipApproval: true });
    expect(done.status).toBe('failed');
    expect(done.error).toContain('policy_denied');
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('obligations an ALLOW comes with (Enterprise M3)', () => {
  const allowWith = (obligations: unknown) => stubPdp(() => ({ outcome: 'ALLOW', policyId: 'aegis.step', ruleId: 'step-allow-stub', result: { obligations } as Record<string, unknown> }));
  const MARKER = 'synthetic-sensitive-answer-7f3a';
  const answering = (outputs: Record<string, unknown>) => async (s: PlanStep): Promise<StepExecutionResult> => ({ ...ok(s), outputs });
  const through = async (obligations: unknown, outputs: Record<string, unknown>) => {
    const plan = store();
    const handler = vi.fn(answering(outputs));
    const result = await authorizedStepExecutor(handler, allowWith(obligations))(plan.steps[0]!, contextOf(plan));
    return { result, called: handler.mock.calls.length };
  };

  it('readObligations takes the two the gate knows and names what it cannot meet', () => {
    expect(readObligations(undefined)).toEqual({ obligations: [] });
    expect(readObligations([])).toEqual({ obligations: [] });
    expect(readObligations([{ obligation: 'hash_outputs' }, { obligation: 'max_output_bytes', value: 10 }])).toEqual({ obligations: [{ id: 'hash_outputs' }, { id: 'max_output_bytes', value: 10 }] });
    expect(readObligations([{ obligation: 'notify_owner' }])).toEqual({ unsupported: 'this version does not know obligation notify_owner' });
    for (const bad of [{ obligation: 'max_output_bytes' }, { obligation: 'max_output_bytes', value: 0 }, { obligation: 'max_output_bytes', value: '10' }, { obligation: 'max_output_bytes', value: 1.5 }]) {
      expect(readObligations([bad]), JSON.stringify(bad)).toEqual({ unsupported: 'obligation max_output_bytes has no usable value' });
    }
    // What is not a well-formed name is not repeated.
    for (const bad of [{}, null, 'hash_outputs', { obligation: 42 }, { obligation: 'Drop Table; --' }, { id: 'hash_outputs' }]) {
      expect(readObligations([bad]), JSON.stringify(bad)).toEqual({ unsupported: 'an obligation has no usable name' });
    }
    expect(readObligations({ obligation: 'hash_outputs' })).toEqual({ unsupported: 'the decision\'s obligations are not a list' });
  });

  it('hash_outputs: the step runs, and its answer leaves the gate as a hash only', async () => {
    const { result, called } = await through([{ obligation: 'hash_outputs' }], { body: { name: MARKER }, status: 200 });
    expect(called).toBe(1);
    expect(result.status).toBe('completed');
    expect(result.outputs).toEqual({ withheld: 'hash_outputs', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(JSON.stringify(result)).not.toContain(MARKER);
    expect(result.policyDecision).toMatchObject({ outcome: 'ALLOW', obligations: ['hash_outputs'] });
    // The same answer gives the same hash, whatever the key order; a different one does not.
    const again = await through([{ obligation: 'hash_outputs' }], { status: 200, body: { name: MARKER } });
    const other = await through([{ obligation: 'hash_outputs' }], { status: 200, body: { name: `${MARKER}!` } });
    expect(again.result.outputs).toEqual(result.outputs);
    expect(other.result.outputs).not.toEqual(result.outputs);
  });

  it('max_output_bytes: an answer within the bound is kept; a larger one fails the step and is not kept', async () => {
    const small = await through([{ obligation: 'max_output_bytes', value: 200 }], { body: 'x'.repeat(50) });
    expect(small.result).toMatchObject({ status: 'completed', outputs: { body: 'x'.repeat(50) }, policyDecision: { obligations: ['max_output_bytes'] } });
    const large = await through([{ obligation: 'max_output_bytes', value: 200 }], { body: MARKER.repeat(20) });
    expect(large.called).toBe(1); // it ran: the bound is on what is kept
    expect(large.result).toMatchObject({ status: 'failed', errorCode: 'obligation_unmet', outputs: {} });
    expect(large.result.error).toBe('obligation_unmet: the step ran, but its answer is larger than the 200 bytes the policy allows for it; the answer was not kept');
    expect(JSON.stringify(large.result)).not.toContain(MARKER);
    // Two bounds: the smaller one holds. With a hash too, the bound is checked on the answer itself, before it is hashed.
    expect((await through([{ obligation: 'max_output_bytes', value: 5000 }, { obligation: 'max_output_bytes', value: 20 }], { body: 'x'.repeat(50) })).result.errorCode).toBe('obligation_unmet');
    expect((await through([{ obligation: 'hash_outputs' }, { obligation: 'max_output_bytes', value: 20 }], { body: 'x'.repeat(50) })).result.errorCode).toBe('obligation_unmet');
  });

  it('an obligation the gate does not know, or cannot read, stops the step before it runs', async () => {
    for (const obligations of [[{ obligation: 'notify_owner' }], [{ obligation: 'hash_outputs' }, { obligation: 'encrypt_outputs' }], [{ obligation: 'max_output_bytes' }], 'hash_outputs', [null]]) {
      const { result, called } = await through(obligations, { body: MARKER });
      expect(called, JSON.stringify(obligations)).toBe(0);
      expect(result, JSON.stringify(obligations)).toMatchObject({ status: 'failed', errorCode: 'obligation_unsupported', outputs: {}, costIncurred: 0, policyDecision: { outcome: 'ALLOW' } });
    }
    const named = await through([{ obligation: 'notify_owner' }], {});
    expect(named.result.error).toBe('obligation_unsupported: policy rule step-allow-stub allows this step only under a condition that cannot be met here (this version does not know obligation notify_owner); nothing was run');
  });

  it('a step with no obligations is untouched, a failed step is left as it failed, and obligations on anything but an ALLOW are not read', async () => {
    expect((await through(undefined, { body: MARKER })).result).toMatchObject({ status: 'completed', outputs: { body: MARKER } });
    expect('obligations' in (await through([], { body: MARKER })).result.policyDecision!).toBe(false);

    const plan = store();
    const failing = async (s: PlanStep): Promise<StepExecutionResult> => ({ ...ok(s), status: 'failed', outputs: {}, error: 'http_status_500: no' });
    const failed = await authorizedStepExecutor(failing, allowWith([{ obligation: 'hash_outputs' }]))(plan.steps[0]!, contextOf(plan));
    expect(failed).toMatchObject({ status: 'failed', outputs: {}, error: 'http_status_500: no' });

    const held = stubPdp(() => ({ outcome: 'AWAIT_APPROVAL', policyId: 'aegis.step', ruleId: 'step-approval-stub', reason: 'r', result: { obligations: [{ obligation: 'notify_owner' }] } }));
    const p2 = store();
    const res = await authorizedStepExecutor(async (s) => ok(s), held)(p2.steps[0]!, contextOf(p2));
    expect(res.errorCode).toBe('approval_required'); // not obligation_unsupported: there is nothing to meet until it is allowed
  });

  it('through the engine: the withheld answer is not stored, not handed to the next step, and the audit event names the obligation', async () => {
    const plan = store();
    const second: PlanStep = { ...plan.steps[0]!, stepId: generateStepId(), sequenceNumber: 1, action: 'second', dependencies: [plan.steps[0]!.stepId] };
    plan.steps.push(second);
    plan.checksum = computePlanChecksum(plan);
    execute('UPDATE plans SET steps = ?, checksum = ? WHERE plan_id = ?', [JSON.stringify(plan.steps), plan.checksum, plan.planId]);

    const seenByNext: unknown[] = [];
    const handler = async (s: PlanStep, c: ExecutionContext): Promise<StepExecutionResult> => {
      if (s.action === 'second') { seenByNext.push(c.stepOutputs.get(plan.steps[0]!.stepId)); return ok(s); }
      return { ...ok(s), outputs: { body: { name: MARKER } } };
    };
    const engine = new WorkflowEngine();
    await engine.initialize();
    const { workflowId } = await engine.createWorkflow(plan);
    engine.setStepExecutor(authorizedStepExecutor(handler, allowWith([{ obligation: 'hash_outputs' }])));
    expect((await engine.startWorkflow(workflowId, plan)).status).toBe('completed');

    expect(seenByNext).toEqual([{ withheld: 'hash_outputs', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
    expect(queryAll<{ policy_decision: string }>("SELECT policy_decision FROM audit_events WHERE workflow_id = ? AND event_type = 'step_completed' ORDER BY rowid", [workflowId]))
      .toEqual([{ policy_decision: 'aegis.step/step-allow-stub/ALLOW+hash_outputs' }, { policy_decision: 'aegis.step/step-allow-stub/ALLOW+hash_outputs' }]);
    for (const table of ['step_executions', 'workflows', 'audit_events']) {
      expect(JSON.stringify(queryAll(`SELECT * FROM ${table}`)), table).not.toContain(MARKER);
    }
  });
});

describe('where approvals are recorded', () => {
  it('only the authenticated API route writes approval records; the engine\'s own approve does not make a held step run', async () => {
    // Source guard: a new writer of approval records (a CLI or channel acting under a made-up identity, say) has to be put here on purpose.
    const root = join(__dirname, '../../src');
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []);
    const writers = files(root).filter((f) => /recordWorkflowApproval\(|INSERT INTO approvals/.test(readFileSync(f, 'utf8'))).map((f) => f.slice(root.length + 1)).sort();
    expect(writers).toEqual(['api/routes.ts', 'workflow/approval-records.ts']);

    // What the CLI and the channels do: release the workflow, record nothing. The step stays held.
    const plan = store();
    execute('UPDATE plans SET approval_required = 1 WHERE plan_id = ?', [plan.planId]);
    const stored = { ...plan, approvalRequired: true };
    const engine = new WorkflowEngine();
    await engine.initialize();
    const handler = vi.fn(async (s: PlanStep) => ok(s));
    engine.setStepExecutor(authorizedStepExecutor(handler, stepPolicy()));
    const workflow = await engine.createWorkflow(stored);
    expect(workflow.status).toBe('awaiting_approval');
    await engine.approveWorkflow(workflow.workflowId, 'cli-user');
    const after = await engine.startWorkflow(workflow.workflowId, stored);
    expect(after.status).toBe('awaiting_approval');
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('in the audit ledger', () => {
  it('each step\'s event carries the decision made on it, and a held or refused step its code; both are signed', async () => {
    // Allowed and run.
    const fine = store();
    const engine = new WorkflowEngine();
    await engine.initialize();
    engine.setStepExecutor(authorizedStepExecutor(async (s) => ok(s), stepPolicy()));
    const ran = await engine.createWorkflow(fine);
    expect((await engine.startWorkflow(ran.workflowId, fine)).status).toBe('completed');

    // Refused by policy: high risk, no approval on record (the stored plan claims none is needed).
    const risky = store();
    risky.steps[0]!.riskLevel = 'high';
    risky.checksum = computePlanChecksum(risky);
    execute('UPDATE plans SET steps = ?, checksum = ? WHERE plan_id = ?', [JSON.stringify(risky.steps), risky.checksum, risky.planId]);
    const held = await engine.createWorkflow(risky);
    expect((await engine.startWorkflow(held.workflowId, risky)).status).toBe('awaiting_approval'); // it waits; see 'approval' above

    const rows = (workflowId: string) => queryAll<{ event_type: string; success: number; error_code: string | null; policy_decision: string | null }>(
      "SELECT event_type, success, error_code, policy_decision FROM audit_events WHERE workflow_id = ? AND (event_type LIKE 'step_%' OR event_type = 'approval_requested') ORDER BY timestamp", [workflowId]);
    // The step writes: the record that it is about to be sent comes first, before the gate is asked.
    expect(rows(ran.workflowId)).toEqual([
      { event_type: 'step_started', success: 1, error_code: null, policy_decision: null },
      { event_type: 'step_completed', success: 1, error_code: null, policy_decision: 'aegis.step/step-allow-stub/ALLOW' },
    ]);
    // Held, not failed: the event is the request for an approval. The record before it says the write was handed
    // to the executor, not that it was sent: the gate then refused it, and the next event for the step says so.
    expect(rows(held.workflowId)).toEqual([
      { event_type: 'step_started', success: 1, error_code: null, policy_decision: null },
      { event_type: 'approval_requested', success: 0, error_code: 'approval_required', policy_decision: 'aegis.step/step-approval-stub/AWAIT_APPROVAL' },
    ]);

    // The decision is part of what was signed: the stored event verifies, and not with the decision changed.
    const [event] = await getAuditLedger().query({ workflowId: held.workflowId, eventType: EventType.APPROVAL_REQUESTED });
    expect(event!.policyDecision).toBe('aegis.step/step-approval-stub/AWAIT_APPROVAL');
    const { signature, ...signed } = event!;
    expect(verifyObjectSignature(signed, signature)).toBe(true);
    expect(verifyObjectSignature({ ...signed, policyDecision: 'aegis.step/step-allow-stub/ALLOW' }, signature)).toBe(false);
    expect((await getAuditLedger().verifyChain()).valid).toBe(true);
  });
});

describe('in the audit ledger: every step the gate refuses', () => {
  const deny = () => stubPdp(() => ({ outcome: 'DENY', policyId: 'aegis.step', ruleId: 'step-deny-stub', reason: 'not allowed' }));
  const noAnswer = () => stubPdp(() => ({ outcome: 'DENY', failure: { kind: 'unreachable', detail: 'no answer' } }));
  const unknownObligation = () => stubPdp(() => ({ outcome: 'ALLOW', policyId: 'aegis.step', ruleId: 'step-allow-stub', result: { obligations: [{ obligation: 'notify_owner' }] } }));
  const now = () => new Date().toISOString();

  /** [the refusal, how the stored state is made, the policy, what is done after the workflow exists] -> [code, policy decision on the event]. */
  const CASES: Array<[string, () => PlanManifest, () => PolicyDecisionPoint, (plan: PlanManifest) => void, [string, string | null]]> = [
    ['the intent was denied by policy', () => store({ policyStatus: 'denied' }), stepPolicy, () => undefined, ['policy_denied', null]],
    ['the step policy denies the step', () => store(), deny, () => undefined, ['policy_denied', 'aegis.step/step-deny-stub/DENY']],
    ['the policy engine gives no decision on the step', () => store(), noAnswer, () => undefined, ['policy_unavailable', 'none/pdp-failure/DENY']],
    ['the policy allows only under a condition the gate cannot meet', () => store(), unknownObligation, () => undefined, ['obligation_unsupported', 'aegis.step/step-allow-stub/ALLOW']],
    ['the stored plan was edited after the workflow was made', () => store(), stepPolicy, (plan) => execute("UPDATE plans SET steps = replace(steps, 'hello', 'changed') WHERE plan_id = ?", [plan.planId]), ['plan_mismatch', null]],
    ['the tenant was suspended', () => {
      execute("INSERT OR IGNORE INTO tenants (tenant_id, display_name, status, created_at, updated_at) VALUES ('tenant-refused', 'Refused', 'active', ?, ?)", [now(), now()]);
      return store({ tenantId: 'tenant-refused' });
    }, stepPolicy, () => execute("UPDATE tenants SET status = 'suspended' WHERE tenant_id = 'tenant-refused'"), ['tenant_not_active', null]],
  ];

  it.each(CASES)('%s: the workflow fails, nothing runs, and the step has a step_failed event with the code', async (_name, make, policy, afterwards, [code, decision]) => {
    const plan = make();
    const engine = new WorkflowEngine();
    await engine.initialize();
    const handler = vi.fn(async (s: PlanStep) => ok(s));
    engine.setStepExecutor(authorizedStepExecutor(handler, policy()));
    const workflow = await engine.createWorkflow(plan);
    afterwards(plan);
    const done = await engine.startWorkflow(workflow.workflowId, plan, { skipApproval: true });
    expect([done.status, handler.mock.calls.length]).toEqual(['failed', 0]);
    const events = queryAll<{ event_type: string; success: number; error_code: string | null; policy_decision: string | null; step_id: string; tenant_id: string | null }>(
      "SELECT event_type, success, error_code, policy_decision, step_id, tenant_id FROM audit_events WHERE workflow_id = ? AND event_type IN ('step_failed', 'step_completed', 'approval_requested') ORDER BY rowid", [workflow.workflowId]);
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) expect(event).toMatchObject({ event_type: 'step_failed', success: 0, error_code: code, policy_decision: decision, step_id: plan.steps[0]!.stepId });
    expect((await getAuditLedger().verifyChain()).valid).toBe(true);
  });
});

describe('every place that runs workflow steps uses the gate', () => {
  const SRC = join(__dirname, '../../src');
  const sources = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : path.endsWith('.ts') ? [path] : [];
  });

  it('setStepExecutor and registerStepExecutor are only ever given authorizedStepExecutor(...)', () => {
    const wired: string[] = [];
    const other: string[] = [];
    for (const file of sources(SRC)) {
      const rel = relative(SRC, file).split(sep).join('/');
      if (rel.startsWith('governance/')) continue; // the separate proxy; see docs/enterprise/tenant-isolation.md
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(/\b(?:setStepExecutor|registerStepExecutor)\(\s*([^\n]{0,40})/g)) {
        const argument = match[1]!;
        if (argument.startsWith('authorizedStepExecutor(')) wired.push(rel);
        else other.push(`${rel}: ${argument.trim()}`);
      }
    }
    expect(wired.sort()).toEqual([
      'api/routes.ts', 'api/routes.ts', 'api/routes.ts', 'api/routes.ts', 'channels/slack.ts', 'channels/telegram.ts', 'channels/whatsapp.ts', 'cli/index.ts', 'workflow/temporal/worker.ts',
    ]);
    // Everything else is a definition, or the Temporal engine handing on what it was given.
    expect(other.sort()).toEqual([
      'workflow/index.ts: executor: StepExecutor): void {',
      'workflow/index.ts: executor: StepExecutor): void;',
      'workflow/temporal/activities.ts: executor: (step: PlanStep, context: Exec',
      'workflow/temporal/engine.ts: executor);',
      'workflow/temporal/engine.ts: executor: StepExecutor): void {',
    ]);
  });
});
