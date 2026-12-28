/**
 * Enterprise M4: attempts at a workflow step in the native engine.
 *
 * Every time a step is handed to the executor is written down first (`step_attempts`) and closed when it
 * ends. A step that only reads is tried again after an error or a timeout. A step that writes is not: the
 * first send may have been accepted, so the step ends as `outcome_uncertain`. Until this change the engine
 * sent a write again in both cases, with the earlier send still under way; the first version of this file
 * pinned that. No network: the executor is a function in the test.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { tmpdir } from 'os';
import { join } from 'path';
import { existsSync, unlinkSync } from 'fs';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, execute, queryAll, runMigrations } from '../../src/core/database.js';
import { generateIntentId, generatePlanId, generateStepId } from '../../src/core/ids.js';
import { WorkflowEngine } from '../../src/workflow/index.js';
import type { PlanManifest, PlanStep, StepExecutionResult } from '../../src/core/types.js';

const dbPath = join(tmpdir(), `aegis-step-attempts-${randomUUID()}.db`);

function makePlan(first: Partial<PlanStep>, ...more: Partial<PlanStep>[]): PlanManifest {
  const now = new Date().toISOString();
  const planId = generatePlanId();
  const steps = [first, ...more].map((step, i): PlanStep => ({
    stepId: generateStepId(), planId, sequenceNumber: i, action: 'do', description: 'A step', toolAdapter: 'http',
    parameters: {}, sideEffect: false, dependencies: [], requiredCapabilities: [], idempotencyKey: `idem-${planId}-${i}`,
    estimatedCost: 0, estimatedDuration: 1, riskLevel: 'low', approvalRequired: false, timeout: 1000,
    retryPolicy: { maxRetries: 3, backoffMs: 1, backoffMultiplier: 1 },
    ...step,
  }));
  const plan: PlanManifest = {
    planId, intentId: generateIntentId(), version: 1, createdAt: now, updatedAt: now, steps,
    totalEstimatedCost: 0, totalEstimatedDuration: 1, riskLevel: 'low', approvalRequired: false, checksum: 'test-checksum',
  };
  execute(
    `INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, confidence, created_at, updated_at)
     VALUES (?, 'user-1', 'test', '{}', 'low', 'internal', '{}', 0.9, ?, ?)`, [plan.intentId, now, now]);
  execute(
    `INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at)
     VALUES (?, ?, 1, ?, 0, 1, 'low', 0, 'test-checksum', ?, ?)`, [plan.planId, plan.intentId, JSON.stringify(plan.steps), now, now]);
  return plan;
}

const attempts = (workflowId: string) => queryAll<{ attempt: number; writes: number; state: string; error_code: string | null; ended: number; operation_id: string }>(
  'SELECT attempt, writes, state, error_code, ended_at IS NOT NULL AS ended, operation_id FROM step_attempts WHERE workflow_id = ? ORDER BY attempt', [workflowId]);
const brief = (workflowId: string) => attempts(workflowId).map((a) => [a.attempt, a.state, a.error_code]);

const done = (stepId: string): StepExecutionResult => ({ stepId, status: 'completed', outputs: { ok: true }, durationMs: 1, costIncurred: 0 });

async function run(step: Partial<PlanStep>, executor: (call: number, step: PlanStep) => Promise<StepExecutionResult>) {
  const engine = new WorkflowEngine();
  await engine.initialize();
  let calls = 0;
  engine.setStepExecutor((s) => { calls += 1; return executor(calls, s); });
  const plan = makePlan(step);
  const workflow = await engine.createWorkflow(plan);
  const state = await engine.startWorkflow(workflow.workflowId, plan);
  return { state, workflowId: workflow.workflowId, stepId: plan.steps[0]!.stepId, calls: () => calls };
}

beforeAll(() => {
  process.env['DATABASE_PATH'] = dbPath;
  resetConfig();
  runMigrations();
});

afterAll(() => {
  closeDatabase();
  if (existsSync(dbPath)) unlinkSync(dbPath);
  delete process.env['DATABASE_PATH'];
  resetConfig();
});

describe('a step that only reads', () => {
  it('is tried again when the executor throws, up to its retry limit', async () => {
    const once = await run({ sideEffect: false }, async (call, s) => { if (call === 1) throw new Error('connection reset'); return done(s.stepId); });
    expect(once.state.status).toBe('completed');
    expect(once.calls()).toBe(2);
    expect(brief(once.workflowId)).toEqual([[1, 'failed', null], [2, 'completed', null]]);
    expect(attempts(once.workflowId).every((a) => a.writes === 0 && a.ended === 1 && /^[0-9a-f]{64}$/.test(a.operation_id))).toBe(true);
    expect(new Set(attempts(once.workflowId).map((a) => a.operation_id)).size).toBe(1);

    const never = await run({ sideEffect: false, retryPolicy: { maxRetries: 2, backoffMs: 1, backoffMultiplier: 1 } }, async () => { throw new Error('connection reset'); });
    expect(never.state.status).toBe('failed');
    expect(never.calls()).toBe(3);
    expect(brief(never.workflowId)).toEqual([[1, 'failed', null], [2, 'failed', null], [3, 'failed', null]]);
  });

  it('is tried again when it outlasts its timeout', async () => {
    const r = await run({ sideEffect: false, timeout: 30, retryPolicy: { maxRetries: 1, backoffMs: 1, backoffMultiplier: 1 } }, async (call, s) => {
      if (call === 1) await new Promise((resolve) => setTimeout(resolve, 150));
      return done(s.stepId);
    });
    expect(r.state.status).toBe('completed');
    expect(brief(r.workflowId)).toEqual([[1, 'failed', null], [2, 'completed', null]]);
    await new Promise((resolve) => setTimeout(resolve, 200));
  });

  it('a failure the executor reports, without throwing, is not tried again', async () => {
    const r = await run({ sideEffect: false }, async (_c, s) => ({ stepId: s.stepId, status: 'failed', outputs: {}, error: 'no', durationMs: 1, costIncurred: 0 }));
    expect(r.state.status).toBe('failed');
    expect(r.calls()).toBe(1);
    expect(brief(r.workflowId)).toEqual([[1, 'failed', null]]);
  });

  it('a refusal, where nothing was run, is written down as refused', async () => {
    const r = await run({ sideEffect: true }, async (_c, s) => ({ stepId: s.stepId, status: 'failed', outputs: {}, error: 'policy_denied: no', errorCode: 'policy_denied', durationMs: 1, costIncurred: 0 }));
    expect(r.calls()).toBe(1);
    expect(brief(r.workflowId)).toEqual([[1, 'refused', 'policy_denied']]);
  });
});

describe('a step that writes', () => {
  it('completes once, and the attempt says so', async () => {
    const r = await run({ sideEffect: true }, async (_c, s) => done(s.stepId));
    expect(r.state.status).toBe('completed');
    expect(attempts(r.workflowId)).toMatchObject([{ attempt: 1, writes: 1, state: 'completed', error_code: null, ended: 1 }]);
    // The table itself refuses a second completion of the same writing step in the same workflow.
    expect(() => execute(
      "INSERT INTO step_attempts (attempt_id, workflow_id, step_id, operation_id, attempt, writes, state, started_at) VALUES ('dup', ?, ?, 'x', 2, 1, 'completed', 'now')",
      [r.workflowId, r.stepId])).toThrow(/UNIQUE/);
  });

  it('is not sent again when the executor throws: the first send may have been accepted', async () => {
    const r = await run({ sideEffect: true }, async (call, s) => { if (call === 1) throw new Error('socket hang up after the request was sent'); return done(s.stepId); });
    expect(r.calls()).toBe(1);
    expect(r.state.status).toBe('failed');
    expect(r.state.completedSteps).toEqual([]);
    expect(r.state.error).toMatch(/^outcome_uncertain: socket hang up after the request was sent; the step writes, so it was not sent again$/);
    expect(brief(r.workflowId)).toEqual([[1, 'uncertain', 'outcome_uncertain']]);
    const audited = queryAll<{ error_code: string | null; success: number }>(
      "SELECT error_code, success FROM audit_events WHERE workflow_id = ? AND step_id = ?", [r.workflowId, r.stepId]);
    expect(audited).toEqual([{ error_code: 'outcome_uncertain', success: 0 }]);
  });

  it('is not sent again when it outlasts its timeout: one send, never two under way', async () => {
    let underWay = 0;
    let most = 0;
    const r = await run({ sideEffect: true, timeout: 30, retryPolicy: { maxRetries: 2, backoffMs: 1, backoffMultiplier: 1 } }, async (_c, s) => {
      underWay += 1;
      most = Math.max(most, underWay);
      await new Promise((resolve) => setTimeout(resolve, 200));
      underWay -= 1;
      return done(s.stepId);
    });
    expect(r.state.status).toBe('failed');
    expect(r.calls()).toBe(1);
    expect(most).toBe(1);
    expect(brief(r.workflowId)).toEqual([[1, 'uncertain', 'outcome_uncertain']]);
    await new Promise((resolve) => setTimeout(resolve, 250)); // let the stand-in send end before the database closes
  });

  it('is not sent while an earlier send of it in the same workflow has no known end, as after a crash', async () => {
    const engine = new WorkflowEngine();
    await engine.initialize();
    let calls = 0;
    engine.setStepExecutor(async (s) => { calls += 1; return done(s.stepId); });
    const plan = makePlan({ sideEffect: true });
    const workflow = await engine.createWorkflow(plan);
    // What a process that died mid-send leaves behind: an attempt opened and never closed.
    execute(
      "INSERT INTO step_attempts (attempt_id, workflow_id, step_id, operation_id, attempt, writes, state, started_at) VALUES (?, ?, ?, 'op', 1, 1, 'running', ?)",
      [randomUUID(), workflow.workflowId, plan.steps[0]!.stepId, new Date().toISOString()]);
    const state = await engine.startWorkflow(workflow.workflowId, plan);
    expect(calls).toBe(0);
    expect(state.status).toBe('failed');
    expect(state.error).toMatch(/^outcome_uncertain: how attempt 1 at this step ended is not known/);
    expect(brief(workflow.workflowId)).toEqual([[1, 'running', null]]);
  });

  it('another workflow of the same plan is a separate run and is sent', async () => {
    const engine = new WorkflowEngine();
    await engine.initialize();
    let calls = 0;
    engine.setStepExecutor(async (s) => { calls += 1; return done(s.stepId); });
    const plan = makePlan({ sideEffect: true });
    const first = await engine.createWorkflow(plan);
    await engine.startWorkflow(first.workflowId, plan);
    const second = await engine.createWorkflow(plan);
    expect((await engine.startWorkflow(second.workflowId, plan)).status).toBe('completed');
    expect(calls).toBe(2);
    // Both attempts name the same logical operation, so the repeat can be found.
    const ops = [...attempts(first.workflowId), ...attempts(second.workflowId)].map((a) => a.operation_id);
    expect(ops).toHaveLength(2);
    expect(new Set(ops).size).toBe(1);
  });
});

describe('after a write whose outcome is not known', () => {
  it('TODAY: the workflow fails and the earlier step is undone, though the write may have happened', async () => {
    const engine = new WorkflowEngine();
    await engine.initialize();
    const seen: string[] = [];
    const plan = makePlan(
      { action: 'reserve', sideEffect: true, compensationAction: { action: 'release', toolAdapter: 'http', parameters: {}, idempotencyKey: 'undo-reserve' } },
      { action: 'charge', sideEffect: true },
    );
    engine.setStepExecutor(async (s) => {
      seen.push(s.action);
      if (s.action === 'charge') throw new Error('connection lost after the request was sent');
      return done(s.stepId);
    });
    const workflow = await engine.createWorkflow(plan);
    const state = await engine.startWorkflow(workflow.workflowId, plan);
    expect(seen).toEqual(['reserve', 'charge', 'release']);
    expect(state.status).toBe('failed');
    expect(state.completedSteps).toEqual([plan.steps[0]!.stepId]);
    expect(state.failedSteps).toEqual([plan.steps[1]!.stepId]);
  });
});
