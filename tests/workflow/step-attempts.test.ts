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
import { closeDatabase, execute, queryAll, queryOne, runMigrations } from '../../src/core/database.js';
import { generateIntentId, generatePlanId, generateStepId } from '../../src/core/ids.js';
import { AttemptTakenOverError, NOT_HELD_UNCERTAIN, PLAN_IN_PROGRESS, WORKFLOW_ENDED, WorkflowEngine } from '../../src/workflow/index.js';
import { listHeldWorkflows } from '../../src/workflow/held.js';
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
    expect(r.state.status).toBe('paused');
    expect(r.state.completedSteps).toEqual([]);
    expect(r.state.error).toMatch(/^outcome_uncertain: socket hang up after the request was sent; the step writes, so it was not sent again$/);
    expect(brief(r.workflowId)).toEqual([[1, 'uncertain', 'outcome_uncertain']]);
    const audited = queryAll<{ error_code: string | null; success: number }>(
      "SELECT error_code, success FROM audit_events WHERE workflow_id = ? AND step_id = ? ORDER BY rowid", [r.workflowId, r.stepId]);
    // The record that the write was about to be sent, then how it ended.
    expect(audited).toEqual([{ error_code: null, success: 1 }, { error_code: 'outcome_uncertain', success: 0 }]);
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
    expect(r.state.status).toBe('paused');
    expect(r.calls()).toBe(1);
    expect(most).toBe(1);
    expect(brief(r.workflowId)).toEqual([[1, 'uncertain', 'outcome_uncertain']]);
    await new Promise((resolve) => setTimeout(resolve, 250)); // let the stand-in send end before the database closes
  });

  it('is held the same way when the executor itself reports that the answer was lost', async () => {
    const r = await run({ sideEffect: true }, async (_c, s) => ({
      stepId: s.stepId, status: 'failed', outputs: {}, error: 'outcome_uncertain: Execution timed out after 300ms; the request may have been acted on',
      errorCode: 'outcome_uncertain', durationMs: 1, costIncurred: 0,
    }));
    expect(r.calls()).toBe(1);
    expect(r.state).toMatchObject({ status: 'paused', currentStepId: r.stepId, failedSteps: [] });
    expect(brief(r.workflowId)).toEqual([[1, 'uncertain', 'outcome_uncertain']]);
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
    expect(state.status).toBe('paused');
    expect(state.error).toMatch(/^outcome_uncertain: how attempt 1 at this step ended is not known/);
    expect(brief(workflow.workflowId)).toEqual([[1, 'running', null]]);
  });

  it('two engines started on the same workflow at once send the write once', async () => {
    const plan = makePlan({ sideEffect: true });
    let sends = 0;
    const executor = async (s: PlanStep) => { sends += 1; await new Promise((resolve) => setTimeout(resolve, 40)); return done(s.stepId); };
    const first = new WorkflowEngine();
    const second = new WorkflowEngine();
    await first.initialize();
    await second.initialize();
    first.setStepExecutor(executor);
    second.setStepExecutor(executor);
    const workflow = await first.createWorkflow(plan);
    const results = await Promise.allSettled([first.startWorkflow(workflow.workflowId, plan), second.startWorkflow(workflow.workflowId, plan)]);
    expect(sends).toBe(1);
    expect(attempts(workflow.workflowId).filter((a) => a.state === 'completed')).toHaveLength(1);
    // The engine that came second did not get the run: it is told so, sends nothing and changes nothing. Until the
    // run was claimed in one statement it went on, found the first one's open attempt and reported the workflow as
    // held, though the first engine's write completed.
    expect(results.map((r) => (r.status === 'fulfilled' ? r.value.status : `threw: ${(r.reason as Error).message}`)).sort()).toEqual(['completed', 'threw: Workflow is already running']);
    expect((await first.getWorkflow(workflow.workflowId))?.status).toBe('completed');
    expect(brief(workflow.workflowId)).toEqual([[1, 'completed', null]]);
  });

  /** An engine in the middle of a write: the executor has been called and has not answered. `answer()` lets it. */
  async function midWrite(timing: { heartbeatMs?: number; staleMs?: number } = {}) {
    const plan = makePlan({ sideEffect: true, timeout: 60_000 }, { sideEffect: false });
    const first = new WorkflowEngine();
    first.setAttemptTiming(timing);
    await first.initialize();
    let sends = 0;
    let answer!: () => void;
    const called = new Promise<void>((isCalled) => {
      first.setStepExecutor((s) => {
        if (!s.sideEffect) return Promise.resolve(done(s.stepId));
        sends += 1;
        isCalled();
        return new Promise<StepExecutionResult>((resolve) => { answer = () => resolve(done(s.stepId)); });
      });
    });
    const workflow = await first.createWorkflow(plan);
    const running = first.startWorkflow(workflow.workflowId, plan);
    await called;
    return { first, plan, workflowId: workflow.workflowId, running, answer: () => answer(), sends: () => sends };
  }
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('an engine that starts while another is in the middle of a write leaves that workflow alone', async () => {
    const a = await midWrite();
    expect(queryOne<{ owner: string | null; heartbeat_at: string | null }>('SELECT owner, heartbeat_at FROM step_attempts WHERE workflow_id = ?', [a.workflowId]))
      .toEqual({ owner: expect.stringMatching(/.+/), heartbeat_at: expect.stringMatching(/^\d{4}-/) });
    const second = new WorkflowEngine();
    await second.initialize();
    expect((await second.getWorkflow(a.workflowId))?.status).toBe('running');
    expect(brief(a.workflowId)).toEqual([[1, 'running', null]]);
    a.answer();
    expect((await a.running).status).toBe('completed');
    expect(a.sends()).toBe(1);
  });

  it('an open attempt keeps saying it is alive, so a long step is not taken for an abandoned one', async () => {
    const a = await midWrite({ heartbeatMs: 10 });
    const beat = () => queryOne<{ heartbeat_at: string }>('SELECT heartbeat_at FROM step_attempts WHERE workflow_id = ?', [a.workflowId])!.heartbeat_at;
    const before = beat();
    await wait(60);
    expect(beat() > before).toBe(true);
    // Much longer than the age at which silence counts as abandoned, and still alive.
    const second = new WorkflowEngine();
    second.setAttemptTiming({ staleMs: 40 });
    await second.initialize();
    expect((await second.getWorkflow(a.workflowId))?.status).toBe('running');
    a.answer();
    expect((await a.running).status).toBe('completed');
    // Closed attempts stop saying so.
    const closed = queryAll<{ heartbeat_at: string }>('SELECT heartbeat_at FROM step_attempts WHERE workflow_id = ? ORDER BY attempt', [a.workflowId]).map((r) => r.heartbeat_at);
    await wait(40);
    expect(queryAll<{ heartbeat_at: string }>('SELECT heartbeat_at FROM step_attempts WHERE workflow_id = ? ORDER BY attempt', [a.workflowId]).map((r) => r.heartbeat_at)).toEqual(closed);
  });

  it('an engine that went silent is taken over: the workflow is held, and if the silent one comes back it stops without recording anything', async () => {
    const a = await midWrite({ heartbeatMs: 60_000 }); // it will not say it is alive again
    await wait(60);
    const second = new WorkflowEngine();
    second.setAttemptTiming({ staleMs: 40 });
    await second.initialize();
    const held = await second.getWorkflow(a.workflowId);
    expect(held).toMatchObject({ status: 'paused', currentStepId: a.plan.steps[0]!.stepId });
    expect(held?.error).toMatch(/^outcome_uncertain: the engine stopped while attempt 1 at this step was being sent/);
    expect(brief(a.workflowId)).toEqual([[1, 'uncertain', 'outcome_uncertain']]);

    // The first engine was only slow. Its answer arrives; it must not carry on with the plan or overwrite the record.
    a.answer();
    await expect(a.running).rejects.toThrow(AttemptTakenOverError);
    expect(await second.getWorkflow(a.workflowId)).toMatchObject({ status: 'paused', completedSteps: [] });
    expect(brief(a.workflowId)).toEqual([[1, 'uncertain', 'outcome_uncertain']]);
    expect(a.sends()).toBe(1);
  });

  it('a workflow that may still be alive when an engine starts is looked at again once its silence is old enough', async () => {
    const a = await midWrite({ heartbeatMs: 60_000 });
    const second = new WorkflowEngine();
    second.setAttemptTiming({ staleMs: 80 });
    await second.initialize(); // the attempt was opened a moment ago: possibly alive
    expect((await second.getWorkflow(a.workflowId))?.status).toBe('running');
    for (let i = 0; i < 100 && (await second.getWorkflow(a.workflowId))?.status === 'running'; i++) await wait(20);
    expect((await second.getWorkflow(a.workflowId))?.status).toBe('paused');
    a.answer();
    await expect(a.running).rejects.toThrow(AttemptTakenOverError);
  });

  it('an engine looking again does not take its own running workflow for an interrupted one', async () => {
    // Another engine's silent workflow makes this engine look again later, while it is in the middle of its own write.
    const silent = await midWrite({ heartbeatMs: 60_000 });
    const plan = makePlan({ sideEffect: true, timeout: 60_000 });
    const engine = new WorkflowEngine();
    engine.setAttemptTiming({ staleMs: 60, heartbeatMs: 60_000 });
    await engine.initialize();
    let answer!: () => void;
    const called = new Promise<void>((isCalled) => {
      engine.setStepExecutor((s) => { isCalled(); return new Promise<StepExecutionResult>((resolve) => { answer = () => resolve(done(s.stepId)); }); });
    });
    const workflow = await engine.createWorkflow(plan);
    const running = engine.startWorkflow(workflow.workflowId, plan);
    await called;
    for (let i = 0; i < 100 && (await engine.getWorkflow(silent.workflowId))?.status === 'running'; i++) await wait(20);
    expect((await engine.getWorkflow(silent.workflowId))?.status).toBe('paused'); // it did look again
    expect(brief(workflow.workflowId)).toEqual([[1, 'running', null]]); // and left its own alone
    answer();
    expect((await running).status).toBe('completed');
    silent.answer();
    await expect(silent.running).rejects.toThrow(AttemptTakenOverError);
  });

  it('two workflows of the same plan started at once: one runs, the other is refused and sends nothing', async () => {
    const plan = makePlan({ sideEffect: true });
    let sends = 0;
    const executor = async (s: PlanStep) => { sends += 1; await new Promise((resolve) => setTimeout(resolve, 40)); return done(s.stepId); };
    const first = new WorkflowEngine();
    const second = new WorkflowEngine();
    await first.initialize();
    await second.initialize();
    first.setStepExecutor(executor);
    second.setStepExecutor(executor);
    // Two requests to run the plan, each given its own workflow, as two instances of the API would.
    const one = await first.createWorkflow(plan);
    const two = await second.createWorkflow(plan);
    const results = await Promise.allSettled([first.startWorkflow(one.workflowId, plan), second.startWorkflow(two.workflowId, plan)]);
    // Until this change both ran, and the plan's write was sent twice.
    expect(sends).toBe(1);
    expect(results.map((r) => (r.status === 'fulfilled' ? r.value.status : `threw: ${(r.reason as Error).message}`)))
      .toEqual(['completed', `threw: ${PLAN_IN_PROGRESS}: workflow ${one.workflowId} of this plan is running`]);
    // The refused one was not started and nothing was recorded for it.
    expect((await second.getWorkflow(two.workflowId))?.status).toBe('pending');
    expect(attempts(two.workflowId)).toEqual([]);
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
  const twoSteps = () => makePlan(
    { action: 'reserve', sideEffect: true, compensationAction: { action: 'release', toolAdapter: 'http', parameters: {}, idempotencyKey: 'undo-reserve' } },
    { action: 'charge', sideEffect: true, compensationAction: { action: 'refund', toolAdapter: 'http', parameters: {}, idempotencyKey: 'undo-charge' } },
    { action: 'notify', sideEffect: true },
  );
  async function held() {
    const engine = new WorkflowEngine();
    await engine.initialize();
    const seen: string[] = [];
    let lose = true;
    engine.setStepExecutor(async (s) => {
      seen.push(s.action);
      if (s.action === 'charge' && lose) throw new Error('connection lost after the request was sent');
      if (s.action === 'notify' && !lose) throw new Error('also lost');
      return done(s.stepId);
    });
    const plan = twoSteps();
    const workflow = await engine.createWorkflow(plan);
    const state = await engine.startWorkflow(workflow.workflowId, plan);
    return { engine, plan, seen, state, workflowId: workflow.workflowId, ids: plan.steps.map((s) => s.stepId), loseNext: (v: boolean) => { lose = v; } };
  }
  const resolutions = (workflowId: string) => queryAll<Record<string, unknown>>(
    'SELECT state, resolution, resolved_by, resolution_note, resolved_at IS NOT NULL AS dated FROM step_attempts WHERE workflow_id = ? AND resolution IS NOT NULL', [workflowId]);
  const resolveEvents = (workflowId: string) => queryAll<Record<string, unknown>>(
    "SELECT event_type, actor_id, step_id, success, error_code FROM audit_events WHERE workflow_id = ? AND action = 'resolve_uncertain_step'", [workflowId]);

  it('the workflow is held at that step: nothing is undone and nothing more is sent', async () => {
    const h = await held();
    expect(h.seen).toEqual(['reserve', 'charge']); // until this change the engine went on to send 'release'
    expect(h.state).toMatchObject({ status: 'paused', currentStepId: h.ids[1], completedSteps: [h.ids[0]], failedSteps: [] });
    expect(h.state.error).toMatch(/^outcome_uncertain: connection lost/);
    // It cannot be dismissed by rejecting or cancelling it, whoever calls the engine.
    await expect(h.engine.rejectWorkflow(h.workflowId, 'cli-user', 'make it go away')).rejects.toThrow('A workflow that is paused cannot be rejected');
    await h.engine.cancelWorkflow(h.workflowId);
    expect(await h.engine.getWorkflow(h.workflowId)).toMatchObject({ status: 'paused', currentStepId: h.ids[1] });
    // Resuming does not send it again; it stays held.
    const again = await h.engine.resumeWorkflow(h.workflowId, h.plan);
    expect(again.status).toBe('paused');
    expect(h.seen).toEqual(['reserve', 'charge']);
  });

  it('"it happened": the step counts as completed, the rest of the plan runs, and the resolution is on record', async () => {
    const h = await held();
    h.loseNext(true);
    const after = await h.engine.resolveUncertainStep(h.workflowId, h.plan, { happened: true, resolvedBy: 'riley', note: 'charge 4411 is on the provider statement' });
    expect(h.seen).toEqual(['reserve', 'charge', 'notify']); // 'charge' was not sent again
    expect(after).toMatchObject({ status: 'completed', completedSteps: h.ids, failedSteps: [] });
    expect(after.error ?? null).toBeNull();
    expect(resolutions(h.workflowId)).toEqual([{ state: 'completed', resolution: 'happened', resolved_by: 'riley', resolution_note: 'charge 4411 is on the provider statement', dated: 1 }]);
    expect(resolveEvents(h.workflowId)).toEqual([{ event_type: 'step_completed', actor_id: 'riley', step_id: h.ids[1], success: 1, error_code: null }]);
    // It is no longer held, so there is nothing more to resolve.
    await expect(h.engine.resolveUncertainStep(h.workflowId, h.plan, { happened: false, resolvedBy: 'riley', note: 'second thoughts' })).rejects.toThrow('not held');
  });

  it('"it happened", and a later step fails: the resolved step is undone with the others', async () => {
    const h = await held();
    h.loseNext(false);
    h.engine.setStepExecutor(async (s) => {
      h.seen.push(s.action);
      if (s.action === 'notify') return { stepId: s.stepId, status: 'failed', outputs: {}, error: 'refused by the provider', durationMs: 1, costIncurred: 0 };
      return done(s.stepId);
    });
    const after = await h.engine.resolveUncertainStep(h.workflowId, h.plan, { happened: true, resolvedBy: 'riley', note: 'seen on the statement' });
    expect(after.status).toBe('failed');
    expect(h.seen).toEqual(['reserve', 'charge', 'notify', 'refund', 'release']);
  });

  it('"it did not happen": the step failed and the earlier step is undone; the step is not sent again', async () => {
    const h = await held();
    const after = await h.engine.resolveUncertainStep(h.workflowId, h.plan, { happened: false, resolvedBy: 'riley', note: 'no charge on the provider statement' });
    expect(h.seen).toEqual(['reserve', 'charge', 'release']);
    expect(after).toMatchObject({ status: 'failed', completedSteps: [h.ids[0]], failedSteps: [h.ids[1]] });
    expect(after.error).toContain('did not happen, as found by riley');
    expect(resolutions(h.workflowId)).toMatchObject([{ state: 'failed', resolution: 'did_not_happen', resolved_by: 'riley' }]);
    expect(resolveEvents(h.workflowId)).toEqual([{ event_type: 'step_failed', actor_id: 'riley', step_id: h.ids[1], success: 0, error_code: 'did_not_happen' }]);
  });

  it('only a workflow held this way can be resolved, and only with its own plan', async () => {
    const h = await held();
    await expect(h.engine.resolveUncertainStep(h.workflowId, twoSteps(), { happened: true, resolvedBy: 'riley', note: 'wrong plan' })).rejects.toThrow('not held');
    await expect(h.engine.resolveUncertainStep('wf-missing', h.plan, { happened: true, resolvedBy: 'riley', note: 'missing' })).rejects.toThrow('not found');
    const fine = await run({ sideEffect: true }, async (_c, s) => done(s.stepId));
    const engine = new WorkflowEngine();
    await engine.initialize();
    await expect(engine.resolveUncertainStep(fine.workflowId, makePlan({}), { happened: true, resolvedBy: 'riley', note: 'not held' })).rejects.toThrow('not held');
    expect(resolutions(h.workflowId)).toEqual([]);
    expect(h.seen).toEqual(['reserve', 'charge']);
  });
});

describe('undoing a step', () => {
  const twoSteps = () => makePlan(
    { action: 'reserve', sideEffect: true, compensationAction: { action: 'release', toolAdapter: 'http', parameters: {}, idempotencyKey: 'undo-reserve' } },
    { action: 'charge', sideEffect: true },
  );
  async function failAtCharge(undo: (s: PlanStep) => Promise<StepExecutionResult>) {
    const engine = new WorkflowEngine();
    await engine.initialize();
    const plan = twoSteps();
    engine.setStepExecutor(async (s) => {
      if (s.action === 'reserve') return done(s.stepId);
      if (s.action === 'charge') return { stepId: s.stepId, status: 'failed', outputs: {}, error: 'http_status_422', durationMs: 1, costIncurred: 0 };
      return undo(s);
    });
    const workflow = await engine.createWorkflow(plan);
    const state = await engine.startWorkflow(workflow.workflowId, plan);
    const undoRows = queryAll<{ step_id: string; attempt: number; writes: number; state: string; error_code: string | null }>(
      "SELECT step_id, attempt, writes, state, error_code FROM step_attempts WHERE workflow_id = ? AND step_id LIKE '%-compensation'", [workflow.workflowId]);
    return { state, reserveId: plan.steps[0]!.stepId, undoRows };
  }

  it('an undo that is refused or fails, without throwing, is written on the workflow as not undone', async () => {
    const refused = await failAtCharge(async (s) => ({ stepId: s.stepId, status: 'failed', outputs: {}, error: 'policy_denied: undo refused', errorCode: 'policy_denied', durationMs: 1, costIncurred: 0 }));
    expect(refused.state.status).toBe('failed');
    // Until this change the error was just 'http_status_422': nothing said the reservation was still in place.
    expect(refused.state.error).toBe(`http_status_422 | compensation_incomplete: not undone: ${refused.reserveId} (policy_denied: undo refused)`);
    expect(refused.undoRows).toEqual([{ step_id: `${refused.reserveId}-compensation`, attempt: 1, writes: 1, state: 'refused', error_code: 'policy_denied' }]);

    const failed = await failAtCharge(async (s) => ({ stepId: s.stepId, status: 'failed', outputs: {}, error: 'http_status_500', durationMs: 1, costIncurred: 0 }));
    expect(failed.state.error).toContain(`compensation_incomplete: not undone: ${failed.reserveId} (http_status_500)`);
    expect(failed.undoRows).toMatchObject([{ state: 'failed', error_code: null }]);
  });

  it('an undo that throws has no known end: the workflow is held at it, not called "not undone"', async () => {
    const thrown = await failAtCharge(async () => { throw new Error('connection lost'); });
    // Until this change: failed, with "compensation_incomplete: not undone: <step> (connection lost)", and nothing to resolve.
    expect(thrown.state).toMatchObject({ status: 'paused', currentStepId: `${thrown.reserveId}-compensation` });
    expect(thrown.state.error).toBe(`outcome_uncertain: whether the undo of ${thrown.reserveId} happened is not known (connection lost); the undos still to come wait`);
    expect(thrown.undoRows).toMatchObject([{ state: 'uncertain', error_code: 'outcome_uncertain' }]);
  });

  /** Reserve a seat, reserve a room, then a charge that fails. The undos run room first, then seat. */
  async function failAfterTwo(roomUndo: (call: number, s: PlanStep) => Promise<StepExecutionResult>, over: Partial<PlanStep['compensationAction']> = {}) {
    const engine = new WorkflowEngine();
    await engine.initialize();
    const undoOf = (what: string) => ({ action: `release-${what}`, toolAdapter: 'http', parameters: {}, idempotencyKey: `undo-${what}-${Math.random()}`, ...over });
    const plan = makePlan(
      { action: 'reserve-seat', sideEffect: true, compensationAction: undoOf('seat') },
      { action: 'reserve-room', sideEffect: true, compensationAction: undoOf('room') },
      { action: 'charge', sideEffect: true },
    );
    const seen: string[] = [];
    let roomUndos = 0;
    engine.setStepExecutor(async (s) => {
      seen.push(s.action);
      if (s.action.startsWith('reserve')) return done(s.stepId);
      if (s.action === 'charge') return { stepId: s.stepId, status: 'failed', outputs: {}, error: 'http_status_422', durationMs: 1, costIncurred: 0 };
      if (s.action === 'release-room') { roomUndos += 1; return roomUndo(roomUndos, s); }
      return done(s.stepId);
    });
    const workflow = await engine.createWorkflow(plan);
    const state = await engine.startWorkflow(workflow.workflowId, plan);
    const [seat, room] = plan.steps.map((st) => st.stepId);
    const undos = () => queryAll<{ step_id: string; state: string; resolution: string | null; resolved_by: string | null }>(
      "SELECT step_id, state, resolution, resolved_by FROM step_attempts WHERE workflow_id = ? AND step_id LIKE '%-compensation' ORDER BY started_at, attempt", [workflow.workflowId]);
    return { engine, plan, workflowId: workflow.workflowId, state, seen, seat: seat!, room: room!, undos };
  }
  const lost = async () => { throw new Error('connection lost'); };

  it('the undos still to come wait for an undo with no known end, and run once a person says it happened', async () => {
    const h = await failAfterTwo(lost);
    expect(h.state).toMatchObject({ status: 'paused', currentStepId: `${h.room}-compensation` });
    expect(h.seen).toEqual(['reserve-seat', 'reserve-room', 'charge', 'release-room']); // the seat is not released yet
    expect(listHeldWorkflows().find((w) => w.workflowId === h.workflowId)).toMatchObject({ stepId: `${h.room}-compensation`, attempt: 1 });

    // Resuming or starting it again runs nothing: not the plan's steps, and not the undo.
    expect((await h.engine.resumeWorkflow(h.workflowId, h.plan)).status).toBe('paused');
    expect((await h.engine.startWorkflow(h.workflowId, h.plan)).status).toBe('paused');
    expect(h.seen).toHaveLength(4);

    const resolved = await h.engine.resolveUncertainStep(h.workflowId, h.plan, { happened: true, resolvedBy: 'bob', note: 'the room shows as free' });
    expect(h.seen).toEqual(['reserve-seat', 'reserve-room', 'charge', 'release-room', 'release-seat']);
    // The workflow is failed for the reason it failed, with everything undone.
    expect(resolved).toMatchObject({ status: 'failed', error: 'http_status_422' });
    expect(h.undos()).toEqual([
      { step_id: `${h.room}-compensation`, state: 'completed', resolution: 'happened', resolved_by: 'bob' },
      { step_id: `${h.seat}-compensation`, state: 'completed', resolution: null, resolved_by: null },
    ]);
    // It is settled: nothing more to resolve, and nothing is sent again.
    await expect(h.engine.resolveUncertainStep(h.workflowId, h.plan, { happened: true, resolvedBy: 'bob', note: 'again' })).rejects.toThrow(NOT_HELD_UNCERTAIN);
    expect(h.seen).toHaveLength(5);
  });

  it('"it did not happen": the other undos run, and the workflow says which step is still in place and who found that', async () => {
    const h = await failAfterTwo(lost);
    const resolved = await h.engine.resolveUncertainStep(h.workflowId, h.plan, { happened: false, resolvedBy: 'bob', note: 'the room is still booked' });
    expect(h.seen).toEqual(['reserve-seat', 'reserve-room', 'charge', 'release-room', 'release-seat']); // the room's undo is not sent again
    expect(resolved.status).toBe('failed');
    expect(resolved.error).toBe(`http_status_422 | compensation_incomplete: not undone: ${h.room} (did not happen, as found by bob)`);
    expect(h.undos()[0]).toEqual({ step_id: `${h.room}-compensation`, state: 'failed', resolution: 'did_not_happen', resolved_by: 'bob' });
  });

  it('an undo that reports an unknown outcome, or gives no answer within its time, is held the same way', async () => {
    const reported = await failAfterTwo(async (_n, s) => ({ stepId: s.stepId, status: 'failed', outputs: {}, error: 'outcome_uncertain: socket hang up; the request may have been acted on', errorCode: 'outcome_uncertain', durationMs: 1, costIncurred: 0 }));
    expect(reported.state.status).toBe('paused');
    expect(reported.state.error).toBe(`outcome_uncertain: whether the undo of ${reported.room} happened is not known (socket hang up; the request may have been acted on); the undos still to come wait`);

    const silent = await failAfterTwo(() => new Promise<StepExecutionResult>(() => { /* never answers */ }), { timeout: 30 });
    expect(silent.state.status).toBe('paused');
    expect(silent.state.error).toContain('timed out after 30ms');
    expect(silent.seen).not.toContain('release-seat');
  });

  it('an undo known to have failed still does not stop the others', async () => {
    const h = await failAfterTwo(async (_n, s) => ({ stepId: s.stepId, status: 'failed', outputs: {}, error: 'http_status_500', durationMs: 1, costIncurred: 0 }));
    expect(h.seen).toEqual(['reserve-seat', 'reserve-room', 'charge', 'release-room', 'release-seat']);
    expect(h.state).toMatchObject({ status: 'failed', error: `http_status_422 | compensation_incomplete: not undone: ${h.room} (http_status_500)` });
  });

  it('a workflow that has ended is not started again: nothing is sent', async () => {
    const h = await failAfterTwo(async (_n, s) => done(s.stepId));
    expect(h.state.status).toBe('failed');
    const sent = h.seen.length;
    // Until this change the failed charge and whatever followed it would have been sent again, after both undos.
    await expect(h.engine.startWorkflow(h.workflowId, h.plan)).rejects.toThrow(`${WORKFLOW_ENDED}: it is failed`);
    await expect(h.engine.startWorkflow(h.workflowId, h.plan, { skipApproval: true })).rejects.toThrow(WORKFLOW_ENDED);
    execute("UPDATE workflows SET status = 'compensating' WHERE workflow_id = ?", [h.workflowId]);
    await expect(h.engine.startWorkflow(h.workflowId, h.plan)).rejects.toThrow(`${WORKFLOW_ENDED}: it is compensating`);
    execute("UPDATE workflows SET status = 'failed' WHERE workflow_id = ?", [h.workflowId]);

    const plan = makePlan({ sideEffect: true });
    const pending = await h.engine.createWorkflow(plan);
    await h.engine.rejectWorkflow(pending.workflowId, 'bob', 'not wanted');
    await expect(h.engine.startWorkflow(pending.workflowId, plan)).rejects.toThrow(`${WORKFLOW_ENDED}: it is cancelled`);
    expect(h.seen).toHaveLength(sent);
  });

  it('an engine that stopped while sending an undo: held at that undo when it starts again', async () => {
    const h = await failAfterTwo(async (_n, s) => done(s.stepId));
    // The state such an engine leaves behind, written as the engine writes it.
    execute("UPDATE workflows SET status = 'compensating' WHERE workflow_id = ?", [h.workflowId]);
    execute("UPDATE step_attempts SET state = 'running', ended_at = NULL, owner = NULL WHERE workflow_id = ? AND step_id = ?", [h.workflowId, `${h.room}-compensation`]);
    // Its engine is gone: nothing of this workflow carries a live owner.
    execute('UPDATE step_attempts SET owner = NULL WHERE workflow_id = ?', [h.workflowId]);
    execute('DELETE FROM step_attempts WHERE workflow_id = ? AND step_id = ?', [h.workflowId, `${h.seat}-compensation`]);
    const next = new WorkflowEngine();
    await next.initialize();
    const sent: string[] = [];
    next.setStepExecutor(async (s) => { sent.push(s.action); return done(s.stepId); });
    const held = (await next.getWorkflow(h.workflowId))!;
    expect(held).toMatchObject({ status: 'paused', currentStepId: `${h.room}-compensation` });
    expect(held.error).toBe(`outcome_uncertain: whether the undo of ${h.room} happened is not known (the engine stopped while it was being sent); the undos still to come wait`);
    const resolved = await next.resolveUncertainStep(h.workflowId, h.plan, { happened: true, resolvedBy: 'bob', note: 'checked' });
    expect(sent).toEqual(['release-seat']);
    expect(resolved).toMatchObject({ status: 'failed', error: 'http_status_422' });
  });

  it('an engine that stopped between two undos: failed, and the workflow says the rest were not sent', async () => {
    const h = await failAfterTwo(async (_n, s) => done(s.stepId));
    execute("UPDATE workflows SET status = 'compensating' WHERE workflow_id = ?", [h.workflowId]);
    execute("UPDATE step_attempts SET owner = NULL WHERE workflow_id = ?", [h.workflowId]);
    const next = new WorkflowEngine();
    await next.initialize();
    expect(await next.getWorkflow(h.workflowId)).toMatchObject({
      status: 'failed', error: 'http_status_422 | compensation_incomplete: the engine stopped while undoing; undos with no completed attempt on record were not sent',
    });
  });

  it('an undo that completes leaves no such note, and is on record as an attempt', async () => {
    const fine = await failAtCharge(async (s) => done(s.stepId));
    expect(fine.state.error).toBe('http_status_422');
    expect(fine.undoRows).toMatchObject([{ attempt: 1, writes: 1, state: 'completed', error_code: null }]);
  });
});
