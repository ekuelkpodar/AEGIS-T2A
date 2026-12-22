/**
 * Characterization (Enterprise M0): what the native engine and the Temporal
 * activity do today with and without a registered step executor.
 *
 * Without one, both report the step as completed with `{ mock: true }`.
 * That is a mock success, not a verified outcome. These tests pin the
 * current behaviour so the change planned in M3 / PLAN A6 (typed
 * executor_unavailable error) is deliberate; they are expected to change then.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { tmpdir } from 'os';
import { join } from 'path';
import { existsSync, unlinkSync } from 'fs';
import { resetConfig } from '../../src/core/config.js';
import { runMigrations, closeDatabase, execute } from '../../src/core/database.js';
import { generateIntentId, generatePlanId, generateStepId } from '../../src/core/ids.js';
import { WorkflowEngine } from '../../src/workflow/index.js';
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
  it('without a step executor: completes the step with a mock result', async () => {
    const engine = new WorkflowEngine();
    await engine.initialize();
    const plan = makePlan();
    const workflow = await engine.createWorkflow(plan);
    const done = await engine.startWorkflow(workflow.workflowId, plan);
    expect(done.status).toBe('completed');
    expect(done.completedSteps).toEqual([plan.steps[0]!.stepId]);
    const outputs = (done.checkpointData as { stepOutputs: Record<string, unknown> }).stepOutputs;
    expect(outputs[plan.steps[0]!.stepId]).toEqual({ mock: true });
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

  it('without a registered executor: reports completed with a mock result and the estimated cost', async () => {
    registerStepExecutor(null as never);
    const req = request();
    const result = await executePlanStep(req);
    expect(result).toEqual({
      stepId: req.step.stepId, status: 'completed', outputs: { mock: true }, durationMs: 0, costIncurred: 0.25,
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
