/**
 * Enterprise M4: "short leases with fencing". An engine that stalls (a
 * frozen container, a long pause) is taken for stopped by another engine,
 * which ends or holds its run. When the first engine wakes it must send
 * nothing more and must not write its own state over what the other stored.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { getAuditLedger } from '../../src/audit/index.js';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, execute, queryAll, queryOne, runMigrations } from '../../src/core/database.js';
import type { PlanStep, StepExecutionResult } from '../../src/core/types.js';
import { AttemptTakenOverError, RunTakenOverError, WorkflowEngine } from '../../src/workflow/index.js';
import { seedWorkflow } from '../helpers/workflow-seed.js';

const dbPath = join(tmpdir(), `aegis-run-fence-${randomUUID()}.db`);
beforeAll(() => { process.env['DATABASE_PATH'] = dbPath; resetConfig(); runMigrations(); });
afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
  delete process.env['DATABASE_PATH'];
  resetConfig();
});
afterEach(() => { vi.restoreAllMocks(); });

const stored = (workflowId: string) => queryOne<{ status: string; error: string | null; completed_steps: string }>('SELECT status, error, completed_steps FROM workflows WHERE workflow_id = ?', [workflowId])!;
/** Another engine starts and looks for interrupted runs as if the usual 30 seconds of silence had passed. */
const anotherEngineTakesOver = async (): Promise<WorkflowEngine> => {
  const other = new WorkflowEngine();
  other.setAttemptTiming({ staleMs: -60_000 });
  await other.initialize();
  return other;
};
const makeWrites = (workflowId: string, plan: { steps: PlanStep[]; planId: string }) => {
  for (const step of plan.steps) step.sideEffect = true;
  execute('UPDATE plans SET steps = ? WHERE plan_id = ?', [JSON.stringify(plan.steps), plan.planId]);
  void workflowId;
};

describe('an engine whose run was taken over while it stalled', () => {
  it('stalled inside a step: the step\'s late answer is not acted on, nothing more is sent, and the stored state stays', async () => {
    const engine = new WorkflowEngine();
    await engine.initialize();
    const w = await seedWorkflow(engine, 3);
    const sent: string[] = [];
    engine.setStepExecutor(async (s): Promise<StepExecutionResult> => {
      sent.push(s.action);
      if (s.action === 'step-0') await anotherEngineTakesOver(); // this engine is "frozen" here while the other one decides
      return { stepId: s.stepId, status: 'completed', outputs: {}, durationMs: 1, costIncurred: 0 };
    });
    await expect(engine.startWorkflow(w.workflowId, w.plan)).rejects.toThrow(AttemptTakenOverError);
    expect(sent).toEqual(['step-0']);
    expect(stored(w.workflowId)).toMatchObject({ status: 'failed', error: 'Interrupted by system restart', completed_steps: '[]' });
  });

  it('stalled between two steps: the next step is not sent', async () => {
    const engine = new WorkflowEngine();
    await engine.initialize();
    const w = await seedWorkflow(engine, 3);
    const sent: string[] = [];
    engine.setStepExecutor(async (s): Promise<StepExecutionResult> => { sent.push(s.action); return { stepId: s.stepId, status: 'completed', outputs: {}, durationMs: 1, costIncurred: 0 }; });
    // The stall is put where the engine writes the audit record of the first step: after the step, before the next.
    const ledger = getAuditLedger();
    const record = ledger.record.bind(ledger);
    let taken = false;
    vi.spyOn(ledger, 'record').mockImplementation(async (input) => {
      const event = await record(input);
      if (!taken && input.eventType === 'step_completed' && input.workflowId === w.workflowId) { taken = true; await anotherEngineTakesOver(); }
      return event;
    });
    await expect(engine.startWorkflow(w.workflowId, w.plan)).rejects.toThrow(RunTakenOverError);
    expect(taken).toBe(true);
    expect(sent).toEqual(['step-0']);
    // What the other engine stored is what stays: the stalled engine's checkpoint was not written over it.
    expect(stored(w.workflowId)).toMatchObject({ status: 'failed', error: 'Interrupted by system restart', completed_steps: '[]' });
    expect(queryOne<{ token: number }>('SELECT token FROM workflow_runs WHERE workflow_id = ?', [w.workflowId])!.token).toBe(2);
  });

  it('stalled inside a write: the other engine holds the workflow as uncertain, and that hold stays', async () => {
    const engine = new WorkflowEngine();
    await engine.initialize();
    const w = await seedWorkflow(engine, 3);
    makeWrites(w.workflowId, w.plan);
    const sent: string[] = [];
    engine.setStepExecutor(async (s): Promise<StepExecutionResult> => {
      sent.push(s.action);
      if (s.action === 'step-0') await anotherEngineTakesOver();
      return { stepId: s.stepId, status: 'completed', outputs: {}, durationMs: 1, costIncurred: 0 };
    });
    await expect(engine.startWorkflow(w.workflowId, w.plan)).rejects.toThrow(AttemptTakenOverError);
    expect(sent).toEqual(['step-0']);
    const now = stored(w.workflowId);
    expect(now.status).toBe('paused');
    expect(now.error).toMatch(/^outcome_uncertain: the engine stopped while attempt 1 at this step was being sent/);
    expect(queryAll<{ state: string }>('SELECT state FROM step_attempts WHERE workflow_id = ? ORDER BY started_at', [w.workflowId]).map((a) => a.state)).toEqual(['uncertain']);
  });

  it('stalled just before a step is sent: the step is not sent', async () => {
    const engine = new WorkflowEngine();
    await engine.initialize();
    const w = await seedWorkflow(engine, 2);
    const sent: string[] = [];
    engine.setStepExecutor(async (s): Promise<StepExecutionResult> => { sent.push(s.action); return { stepId: s.stepId, status: 'completed', outputs: {}, durationMs: 1, costIncurred: 0 }; });
    // The stall is put after the engine has stored which step comes next and before it writes the attempt down:
    // the last look before a step leaves.
    type Inner = { executeStep: (...args: unknown[]) => Promise<StepExecutionResult> };
    const inner = engine as unknown as Inner;
    const executeStep = inner.executeStep.bind(engine);
    let calls = 0;
    vi.spyOn(inner, 'executeStep').mockImplementation(async (...args) => {
      if (++calls === 2) await anotherEngineTakesOver();
      return executeStep(...args);
    });
    await expect(engine.startWorkflow(w.workflowId, w.plan)).rejects.toThrow(RunTakenOverError);
    expect(sent).toEqual(['step-0']);
    // No attempt at the second step was written down, and the first step's record stays.
    expect(queryAll<{ state: string }>('SELECT state FROM step_attempts WHERE workflow_id = ?', [w.workflowId]).map((a) => a.state)).toEqual(['completed']);
    expect(stored(w.workflowId)).toMatchObject({ status: 'failed', error: 'Interrupted by system restart', completed_steps: JSON.stringify([w.plan.steps[0]!.stepId]) });
  });

  it('a run that nobody took over is not disturbed', async () => {
    const engine = new WorkflowEngine();
    await engine.initialize();
    const w = await seedWorkflow(engine, 2);
    engine.setStepExecutor(async (s): Promise<StepExecutionResult> => ({ stepId: s.stepId, status: 'completed', outputs: {}, durationMs: 1, costIncurred: 0 }));
    expect((await engine.startWorkflow(w.workflowId, w.plan)).status).toBe('completed');
    expect(queryOne<{ token: number }>('SELECT token FROM workflow_runs WHERE workflow_id = ?', [w.workflowId])!.token).toBe(1);
  });
});
