/**
 * What the native engine and the Temporal activity do with and without a
 * registered step executor.
 *
 * Until Enterprise M3 both reported the step as completed with
 * `{ mock: true }` and charged its estimated cost: a made-up success. This
 * file pinned that in M0 so the change would be deliberate. Now, with no
 * executor, nothing is run and the step fails with `executor_unavailable`
 * (PLAN A6).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { tmpdir } from 'os';
import { join } from 'path';
import { existsSync, unlinkSync } from 'fs';
import { resetConfig } from '../../src/core/config.js';
import { runMigrations, closeDatabase, execute, queryOne } from '../../src/core/database.js';
import { generateIntentId, generatePlanId, generateStepId } from '../../src/core/ids.js';
import { EXECUTOR_UNAVAILABLE, WorkflowEngine } from '../../src/workflow/index.js';
import { executePlanStep, registerStepExecutor } from '../../src/workflow/temporal/activities.js';
import type { PlanManifest, PlanStep, StepExecutionResult } from '../../src/core/types.js';

const dbPath = join(tmpdir(), `aegis-missing-executor-${randomUUID()}.db`);

function makePlan(): PlanManifest {
  const now = new Date().toISOString();
  const planId = generatePlanId();
  const step: PlanStep = {
    stepId: generateStepId(),
    planId,
    sequenceNumber: 0,
    action: 'get_status',
    description: 'Read a status',
    toolAdapter: 'http',
    parameters: { url: 'http://127.0.0.1:9/never-called' },
    sideEffect: false,
    dependencies: [],
    requiredCapabilities: [],
    idempotencyKey: `idem-${planId}`,
    estimatedCost: 0.25,
    estimatedDuration: 1,
    riskLevel: 'low',
    approvalRequired: false,
    timeout: 1000,
  };
  const plan: PlanManifest = {
    planId,
    intentId: generateIntentId(),
    version: 1,
    createdAt: now,
    updatedAt: now,
    steps: [step],
    totalEstimatedCost: 0.25,
    totalEstimatedDuration: 1,
    riskLevel: 'low',
    approvalRequired: false,
    checksum: 'test-checksum',
  };
  execute(
    `INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level,
       sensitivity, budget, confidence, created_at, updated_at)
     VALUES (?, 'user-1', 'test', '{}', 'low', 'internal', '{}', 0.9, ?, ?)`,
    [plan.intentId, now, now]
  );
  execute(
    `INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost,
       total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at)
     VALUES (?, ?, 1, ?, 0.25, 1, 'low', 0, 'test-checksum', ?, ?)`,
    [plan.planId, plan.intentId, JSON.stringify(plan.steps), now, now]
  );
  return plan;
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

describe('native workflow engine', () => {
  it('without a step executor: the step fails with executor_unavailable and nothing is recorded as done', async () => {
    const engine = new WorkflowEngine();
    await engine.initialize();
    const plan = makePlan();
    const workflow = await engine.createWorkflow(plan);
    const done = await engine.startWorkflow(workflow.workflowId, plan);
    expect(done.status).toBe('failed');
    expect(done.completedSteps).toEqual([]);
    expect(done.failedSteps).toEqual([plan.steps[0]!.stepId]);
    expect(done.error).toContain('executor_unavailable');
    expect(JSON.stringify(done)).not.toContain('mock');
    const recorded = queryOne<{ status: string; error: string; cost_incurred: number }>(
      'SELECT status, error, cost_incurred FROM step_executions WHERE workflow_id = ?', [workflow.workflowId]);
    if (recorded) expect(recorded).toMatchObject({ status: 'failed', cost_incurred: 0 });
  });

  it('compensation that could not run, or failed, is written on the workflow, not only logged', async () => {
    const stack = (stepId: string) => [{ stepId, outputs: {}, compensationAction: { action: 'undo', toolAdapter: 'http', parameters: {}, idempotencyKey: `undo-${stepId}` } }];
    const context = (workflowId: string, plan: PlanManifest) => ({ workflowId, planId: plan.planId, intentId: plan.intentId, variables: new Map(), stepOutputs: new Map() });

    // No executor: nothing undid the step.
    const engine = new WorkflowEngine();
    await engine.initialize();
    const plan = makePlan();
    const workflow = await engine.createWorkflow(plan);
    workflow.compensationStack = stack(plan.steps[0]!.stepId) as never;
    workflow.error = 'step failed';
    await engine.compensate(workflow, context(workflow.workflowId, plan), {});
    const stored = await engine.getWorkflow(workflow.workflowId);
    expect(stored!.status).toBe('failed');
    expect(stored!.error).toBe(`step failed | compensation_incomplete: not undone: ${plan.steps[0]!.stepId} (${EXECUTOR_UNAVAILABLE})`);

    // An executor that throws: the same record.
    const failing = new WorkflowEngine();
    await failing.initialize();
    failing.setStepExecutor(async () => { throw new Error('provider said no'); });
    const plan2 = makePlan();
    const workflow2 = await failing.createWorkflow(plan2);
    workflow2.compensationStack = stack(plan2.steps[0]!.stepId) as never;
    await failing.compensate(workflow2, context(workflow2.workflowId, plan2), {});
    // An undo that threw may have been taken: its outcome is not known, and the workflow is held at it (M4).
    // Until that change this read `compensation_incomplete: not undone: <step> (provider said no)`.
    expect(await failing.getWorkflow(workflow2.workflowId)).toMatchObject({
      status: 'paused',
      error: `outcome_uncertain: whether the undo of ${plan2.steps[0]!.stepId} happened is not known (provider said no); the undos still to come wait`,
    });

    // An executor that works: no such note.
    const working = new WorkflowEngine();
    await working.initialize();
    const undo = vi.fn(async (step: PlanStep): Promise<StepExecutionResult> => ({ stepId: step.stepId, status: 'completed', outputs: {}, durationMs: 1, costIncurred: 0 }));
    working.setStepExecutor(undo);
    const plan3 = makePlan();
    const workflow3 = await working.createWorkflow(plan3);
    workflow3.compensationStack = stack(plan3.steps[0]!.stepId) as never;
    await working.compensate(workflow3, context(workflow3.workflowId, plan3), {});
    expect(undo).toHaveBeenCalledTimes(1);
    expect((await working.getWorkflow(workflow3.workflowId))!.error ?? '').not.toContain('compensation_incomplete');
  });

  it('with a step executor: calls it once and keeps its outputs', async () => {
    const engine = new WorkflowEngine();
    await engine.initialize();
    const executor = vi.fn(async (step: PlanStep): Promise<StepExecutionResult> => ({
      stepId: step.stepId, status: 'completed', outputs: { real: 'value' }, durationMs: 1, costIncurred: 0,
    }));
    engine.setStepExecutor(executor);
    const plan = makePlan();
    const workflow = await engine.createWorkflow(plan);
    const done = await engine.startWorkflow(workflow.workflowId, plan);
    expect(done.status).toBe('completed');
    expect(executor).toHaveBeenCalledTimes(1);
    const outputs = (done.checkpointData as { stepOutputs: Record<string, unknown> }).stepOutputs;
    expect(outputs[plan.steps[0]!.stepId]).toEqual({ real: 'value' });
  });
});

describe('Temporal executePlanStep activity', () => {
  const request = () => {
    const plan = makePlan();
    return {
      step: plan.steps[0]!, workflowId: 'wfl_test', planId: plan.planId, intentId: plan.intentId,
      variables: {}, stepOutputs: {},
    };
  };

  it('without a registered executor: reports failed with executor_unavailable and no cost', async () => {
    registerStepExecutor(null as never);
    const req = request();
    const result = await executePlanStep(req);
    expect(result).toEqual({
      stepId: req.step.stepId, status: 'failed', outputs: {}, errorCode: 'executor_unavailable', durationMs: 0, costIncurred: 0,
      error: 'executor_unavailable: no step executor is registered in this worker; nothing was run',
    });
  });

  it('with a registered executor (as worker.ts does): delegates to it', async () => {
    const executor = vi.fn(async (step: PlanStep): Promise<StepExecutionResult> => ({
      stepId: step.stepId, status: 'completed', outputs: { real: true }, durationMs: 2, costIncurred: 0,
    }));
    registerStepExecutor(executor);
    const req = request();
    const result = await executePlanStep(req);
    expect(executor).toHaveBeenCalledTimes(1);
    expect(result.outputs).toEqual({ real: true });
    registerStepExecutor(null as never);
  });

  it('worker.ts registers an executor before it creates the worker', async () => {
    const { readFileSync } = await import('fs');
    const src = readFileSync(join(__dirname, '../../src/workflow/temporal/worker.ts'), 'utf8');
    expect(src.indexOf('registerStepExecutor(')).toBeGreaterThan(-1);
    expect(src.indexOf('registerStepExecutor(')).toBeLessThan(src.indexOf('Worker.create('));
  });
});
