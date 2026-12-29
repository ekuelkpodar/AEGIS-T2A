/**
 * Enterprise M4: cancelling a workflow. Cancelling stops what has not been
 * sent. It undoes nothing, and it does not dismiss a held workflow.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resetConfig } from '../../src/core/config.js';
import { computePlanChecksum } from '../../src/core/crypto.js';
import { closeDatabase, execute, queryOne, runMigrations } from '../../src/core/database.js';
import { generateIntentId, generatePlanId, generateStepId } from '../../src/core/ids.js';
import type { PlanManifest, PlanStep, StepExecutionResult } from '../../src/core/types.js';
import { explicitStateOf } from '../../src/workflow/explicit-state.js';
import { WORKFLOW_ENDED, WorkflowEngine } from '../../src/workflow/index.js';

const dbPath = join(tmpdir(), `aegis-cancel-${randomUUID()}.db`);
beforeAll(() => { process.env['DATABASE_PATH'] = dbPath; resetConfig(); runMigrations(); });
afterAll(() => { closeDatabase(); if (existsSync(dbPath)) unlinkSync(dbPath); delete process.env['DATABASE_PATH']; resetConfig(); });

/** Three writes with undos. `approvalAt` marks one step as needing approval; `planApproval` the whole plan. */
async function make(options: { approvalAt?: number; planApproval?: boolean } = {}) {
  const now = new Date().toISOString();
  const planId = generatePlanId();
  const intentId = generateIntentId();
  const steps: PlanStep[] = ['first', 'second', 'third'].map((action, i) => ({
    stepId: generateStepId(), planId, sequenceNumber: i, action, description: action, toolAdapter: 'capture', parameters: {}, sideEffect: true, dependencies: [],
    requiredCapabilities: [], idempotencyKey: `idem-${planId}-${i}`, estimatedCost: 0, estimatedDuration: 1, riskLevel: 'low', approvalRequired: options.approvalAt === i, timeout: 2000,
    compensationAction: { action: `undo_${action}`, toolAdapter: 'capture', parameters: {}, idempotencyKey: `undo-${planId}-${i}` },
  }));
  const plan: PlanManifest = { planId, intentId, version: 1, createdAt: now, updatedAt: now, steps, totalEstimatedCost: 0, totalEstimatedDuration: 1, riskLevel: 'low', approvalRequired: options.planApproval === true, checksum: '' };
  plan.checksum = computePlanChecksum(plan);
  execute(
    `INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, policy_status, confidence, created_at, updated_at)
     VALUES (?, 'user-1', 'test', '{}', 'low', 'internal', '{}', 'approved', 0.9, ?, ?)`, [intentId, now, now]);
  execute(
    `INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at)
     VALUES (?, ?, 1, ?, 0, 1, 'low', ?, ?, ?, ?)`, [planId, intentId, JSON.stringify(steps), options.planApproval ? 1 : 0, plan.checksum, now, now]);
  const sent: string[] = [];
  /** Set to make the next step wait until released. */
  const gate: { wait?: Promise<void>; entered?: () => void; failAction?: string; failCode?: StepExecutionResult['errorCode'] } = {};
  const engine = new WorkflowEngine();
  await engine.initialize();
  engine.setStepExecutor(async (s): Promise<StepExecutionResult> => {
    sent.push(s.action);
    gate.entered?.();
    if (gate.wait) await gate.wait;
    // The service answers that it did not do it: a known failure, not an unknown outcome.
    if (gate.failAction === s.action) return { stepId: s.stepId, status: 'failed', outputs: {}, error: 'the service answered: not done', ...(gate.failCode ? { errorCode: gate.failCode } : {}), durationMs: 1, costIncurred: 0 };
    return { stepId: s.stepId, status: 'completed', outputs: { ok: true }, durationMs: 1, costIncurred: 0 };
  });
  const workflow = await engine.createWorkflow(plan);
  return { engine, plan, workflowId: workflow.workflowId, sent, gate, ids: steps.map((s) => s.stepId) };
}

describe('cancelling', () => {
  it('a workflow that waits for approval and has sent nothing: it is cancelled, and can no longer be approved or started', async () => {
    const a = await make({ planApproval: true });
    expect((await a.engine.getWorkflow(a.workflowId))!.status).toBe('awaiting_approval');
    // Until this change cancelling did nothing here: the workflow kept waiting and could be approved and run later.
    await a.engine.cancelWorkflow(a.workflowId);
    const state = (await a.engine.getWorkflow(a.workflowId))!;
    expect(state.status).toBe('cancelled');
    expect(state.error).toBeUndefined();
    await expect(a.engine.approveWorkflow(a.workflowId, 'approver-1')).rejects.toThrow('Workflow is not awaiting approval');
    await expect(a.engine.startWorkflow(a.workflowId, a.plan)).rejects.toThrow(WORKFLOW_ENDED);
    expect(a.sent).toEqual([]);
  });

  it('one that waits for approval after earlier steps ran: cancelled, and it says which steps stay done; nothing is undone', async () => {
    const a = await make({ approvalAt: 1 });
    expect((await a.engine.startWorkflow(a.workflowId, a.plan)).status).toBe('awaiting_approval');
    await a.engine.cancelWorkflow(a.workflowId);
    const state = (await a.engine.getWorkflow(a.workflowId))!;
    expect(state).toMatchObject({ status: 'cancelled', completedSteps: [a.ids[0]] });
    expect(state.error).toBe(`cancelled: 1 step(s) already done were left in place, not undone: ${a.ids[0]}`);
    expect(a.sent).toEqual(['first']);
    await expect(a.engine.startWorkflow(a.workflowId, a.plan)).rejects.toThrow(WORKFLOW_ENDED);
  });

  it('one that is running: the step in flight finishes, nothing after it is sent, and it says which steps stay done', async () => {
    const a = await make();
    let release!: () => void;
    a.gate.wait = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { a.gate.entered = resolve; });
    const running = a.engine.startWorkflow(a.workflowId, a.plan);
    await entered;
    await a.engine.cancelWorkflow(a.workflowId);
    release();
    const state = await running;
    expect(a.sent).toEqual(['first']);
    expect(state).toMatchObject({ status: 'cancelled', completedSteps: [a.ids[0]] });
    expect(state.error).toBe(`cancelled: 1 step(s) already done were left in place, not undone: ${a.ids[0]}`);
  });

  it('cancelled while a step is in flight that then fails: it ends cancelled and earlier steps are not undone', async () => {
    const a = await make();
    a.gate.failAction = 'second';
    let release!: () => void;
    let calls = 0;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const secondEntered = new Promise<void>((resolve) => { a.gate.entered = () => { calls += 1; if (calls === 2) { a.gate.wait = hold; resolve(); } }; });
    const running = a.engine.startWorkflow(a.workflowId, a.plan);
    await secondEntered;
    await a.engine.cancelWorkflow(a.workflowId);
    release();
    const state = await running;
    // Until this change the failure started the undo of the first step, after the workflow had been cancelled,
    // and the workflow ended as failed.
    expect(a.sent).toEqual(['first', 'second']);
    expect(state).toMatchObject({ status: 'cancelled', completedSteps: [a.ids[0]], failedSteps: [a.ids[1]] });
    expect(state.error).toBe(
      `cancelled: 1 step(s) already done were left in place, not undone: ${a.ids[0]}; step ${a.ids[1]} had failed when the cancel took effect: the service answered: not done`);
    expect(explicitStateOf(state, [])).toBe('canceled');
  });

  it('cancelled while a step is in flight that is then refused for want of an approval: it stays cancelled', async () => {
    const a = await make();
    a.gate.failAction = 'second';
    a.gate.failCode = 'approval_required';
    let release!: () => void;
    let calls = 0;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const secondEntered = new Promise<void>((resolve) => { a.gate.entered = () => { calls += 1; if (calls === 2) { a.gate.wait = hold; resolve(); } }; });
    const running = a.engine.startWorkflow(a.workflowId, a.plan);
    await secondEntered;
    await a.engine.cancelWorkflow(a.workflowId);
    release();
    const state = await running;
    // Until this change it went back to waiting for approval, and could then be approved and run.
    expect(state.status).toBe('cancelled');
    expect(state.error).toBe(`cancelled: 1 step(s) already done were left in place, not undone: ${a.ids[0]}`);
    await expect(a.engine.approveWorkflow(a.workflowId, 'approver-1')).rejects.toThrow('Workflow is not awaiting approval');
    expect(a.sent).toEqual(['first', 'second']);
  });

  it('cancelled by another engine on the same database (the command line, a second API instance): the running one stops', async () => {
    const a = await make();
    let release!: () => void;
    a.gate.wait = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { a.gate.entered = resolve; });
    const running = a.engine.startWorkflow(a.workflowId, a.plan);
    await entered;
    // This engine is not the one running the workflow: it can only change what is stored.
    const other = new WorkflowEngine();
    await other.initialize();
    await other.cancelWorkflow(a.workflowId);
    a.gate.wait = undefined;
    release();
    const state = await running;
    // Until this change the running engine wrote its own state over the cancel and sent the other two steps.
    expect(a.sent).toEqual(['first']);
    expect(state).toMatchObject({ status: 'cancelled', completedSteps: [a.ids[0]] });
    expect((await other.getWorkflow(a.workflowId))!.status).toBe('cancelled');
  });

  it('a cancel from another engine that lands just before the running one writes its state is not written over', async () => {
    const a = await make();
    const other = new WorkflowEngine();
    await other.initialize();
    // After the first step has returned and the running engine has looked at the stored status, and before it
    // next writes its own state: the narrowest place for a cancel to land.
    const internals = a.engine as unknown as { recordStepExecution: (...args: unknown[]) => Promise<void> };
    const original = internals.recordStepExecution.bind(a.engine);
    let cancelled = false;
    internals.recordStepExecution = async (...args: unknown[]) => {
      if (!cancelled) { cancelled = true; await other.cancelWorkflow(a.workflowId); }
      return original(...args);
    };
    const state = await a.engine.startWorkflow(a.workflowId, a.plan);
    expect(a.sent).toEqual(['first']);
    expect(state).toMatchObject({ status: 'cancelled', completedSteps: [a.ids[0]] });
    expect(state.error).toBe(`cancelled: 1 step(s) already done were left in place, not undone: ${a.ids[0]}`);
  });

  it('the same failure without a cancel still undoes the earlier step', async () => {
    const a = await make();
    a.gate.failAction = 'second';
    const state = await a.engine.startWorkflow(a.workflowId, a.plan);
    expect(a.sent).toEqual(['first', 'second', 'undo_first']);
    expect(state.status).not.toBe('cancelled');
  });

  it('cancelled while its last step is in flight: every step was sent, so it completes', async () => {
    const a = await make();
    let release!: () => void;
    let calls = 0;
    const lastEntered = new Promise<void>((resolve) => { a.gate.entered = () => { calls += 1; if (calls === 3) resolve(); }; });
    const running = a.engine.startWorkflow(a.workflowId, a.plan);
    // Let the first two steps through; hold the third.
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const original = a.gate.entered!;
    a.gate.entered = () => { original(); if (calls === 3) a.gate.wait = hold; };
    await lastEntered;
    await a.engine.cancelWorkflow(a.workflowId);
    release();
    const state = await running;
    expect(a.sent).toEqual(['first', 'second', 'third']);
    expect(state.status).toBe('completed');
    expect(state.completedSteps).toEqual(a.ids);
    expect(state.error).toBeUndefined();
  });

  it('one that has ended, or is held: nothing changes', async () => {
    const done = await make();
    expect((await done.engine.startWorkflow(done.workflowId, done.plan)).status).toBe('completed');
    await done.engine.cancelWorkflow(done.workflowId);
    expect((await done.engine.getWorkflow(done.workflowId))!.status).toBe('completed');

    for (const error of ['outcome_uncertain: connection lost', 'evidence_not_recorded: no audit record']) {
      const held = await make();
      execute("UPDATE workflows SET status = 'paused', current_step_id = ?, error = ? WHERE workflow_id = ?", [held.ids[0], error, held.workflowId]);
      await held.engine.cancelWorkflow(held.workflowId);
      expect(await held.engine.getWorkflow(held.workflowId)).toMatchObject({ status: 'paused', error });
    }
  });
});

describe('a decision made from a reading of the workflow that is no longer true (another process wrote in between)', () => {
  /** Makes `engine` read the workflow once as it was at this moment, whatever is stored by then. */
  async function staleRead(engine: WorkflowEngine, workflowId: string) {
    const asRead = (await engine.getWorkflow(workflowId))!;
    const real = engine.getWorkflow.bind(engine);
    let used = false;
    engine.getWorkflow = async (id: string) => { if (!used && id === workflowId) { used = true; return structuredClone(asRead); } return real(id); };
  }
  const storedStatus = (workflowId: string) => queryOne<{ status: string }>('SELECT status FROM workflows WHERE workflow_id = ?', [workflowId])!.status;

  it('an approval does not bring back a workflow that was rejected meanwhile', async () => {
    const a = await make({ planApproval: true });
    const other = new WorkflowEngine();
    await other.initialize();
    await staleRead(a.engine, a.workflowId);
    await other.rejectWorkflow(a.workflowId, 'approver-2', 'not now');
    // Until this change the approval wrote the workflow back as it had read it: waiting to run, the rejection gone.
    await expect(a.engine.approveWorkflow(a.workflowId, 'approver-1')).rejects.toThrow('Workflow is not awaiting approval');
    expect(storedStatus(a.workflowId)).toBe('cancelled');
    expect((await other.getWorkflow(a.workflowId))!.error).toBe('Rejected by approver-2: not now');
  });

  it('a rejection does not end a workflow that was approved and ran meanwhile', async () => {
    const a = await make({ planApproval: true });
    const other = new WorkflowEngine();
    await other.initialize();
    other.setStepExecutor(async (s) => ({ stepId: s.stepId, status: 'completed', outputs: { ok: true }, durationMs: 1, costIncurred: 0 }));
    await staleRead(a.engine, a.workflowId);
    await other.approveWorkflow(a.workflowId, 'approver-2');
    expect((await other.startWorkflow(a.workflowId, { ...a.plan, approvalRequired: false })).status).toBe('completed');
    await expect(a.engine.rejectWorkflow(a.workflowId, 'approver-1', 'no')).rejects.toThrow('A workflow that is completed cannot be rejected');
    const now = (await other.getWorkflow(a.workflowId))!;
    expect([now.status, now.completedSteps.length, now.error]).toEqual(['completed', 3, undefined]);
  });

  it('a cancel does not rewrite a workflow that completed meanwhile', async () => {
    const a = await make();
    const other = new WorkflowEngine();
    await other.initialize();
    other.setStepExecutor(async (s) => ({ stepId: s.stepId, status: 'completed', outputs: { ok: true }, durationMs: 1, costIncurred: 0 }));
    await staleRead(a.engine, a.workflowId);
    expect((await other.startWorkflow(a.workflowId, a.plan)).status).toBe('completed');
    await a.engine.cancelWorkflow(a.workflowId);
    const now = (await other.getWorkflow(a.workflowId))!;
    expect([now.status, now.completedSteps.length]).toEqual(['completed', 3]);
  });
});
