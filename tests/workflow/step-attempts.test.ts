/**
 * Enterprise M4: attempts at a workflow step in the native engine.
 *
 * Characterization of what the engine does when the executor throws or outlasts the step's timeout.
 * No network: the executor is a function in the test.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { tmpdir } from 'os';
import { join } from 'path';
import { existsSync, unlinkSync } from 'fs';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, execute, runMigrations } from '../../src/core/database.js';
import { generateIntentId, generatePlanId, generateStepId } from '../../src/core/ids.js';
import { WorkflowEngine } from '../../src/workflow/index.js';
import type { PlanManifest, PlanStep, StepExecutionResult } from '../../src/core/types.js';

const dbPath = join(tmpdir(), `aegis-step-attempts-${randomUUID()}.db`);

function makePlan(step: Partial<PlanStep>): PlanManifest {
  const now = new Date().toISOString();
  const planId = generatePlanId();
  const full: PlanStep = {
    stepId: generateStepId(), planId, sequenceNumber: 0, action: 'do', description: 'A step', toolAdapter: 'http',
    parameters: {}, sideEffect: false, dependencies: [], requiredCapabilities: [], idempotencyKey: `idem-${planId}`,
    estimatedCost: 0, estimatedDuration: 1, riskLevel: 'low', approvalRequired: false, timeout: 1000,
    retryPolicy: { maxRetries: 3, backoffMs: 1, backoffMultiplier: 1 },
    ...step,
  };
  const plan: PlanManifest = {
    planId, intentId: generateIntentId(), version: 1, createdAt: now, updatedAt: now, steps: [full],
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

    const never = await run({ sideEffect: false, retryPolicy: { maxRetries: 2, backoffMs: 1, backoffMultiplier: 1 } }, async () => { throw new Error('connection reset'); });
    expect(never.state.status).toBe('failed');
    expect(never.calls()).toBe(3);
  });

  it('a failure the executor reports, without throwing, is not tried again', async () => {
    const r = await run({ sideEffect: false }, async (_c, s) => ({ stepId: s.stepId, status: 'failed', outputs: {}, error: 'no', durationMs: 1, costIncurred: 0 }));
    expect(r.state.status).toBe('failed');
    expect(r.calls()).toBe(1);
  });
});

describe('a step that writes', () => {
  it('TODAY: is sent again when the executor throws, though the first send may have been accepted', async () => {
    const r = await run({ sideEffect: true }, async (call, s) => { if (call === 1) throw new Error('socket hang up after the request was sent'); return done(s.stepId); });
    expect(r.state.status).toBe('completed');
    expect(r.calls()).toBe(2);
  });

  it('TODAY: is sent again when it outlasts its timeout, while the first send is still under way', async () => {
    let underWay = 0;
    let most = 0;
    const r = await run({ sideEffect: true, timeout: 30, retryPolicy: { maxRetries: 2, backoffMs: 1, backoffMultiplier: 1 } }, async (_c, s) => {
      underWay += 1;
      most = Math.max(most, underWay);
      await new Promise((resolve) => setTimeout(resolve, 400));
      underWay -= 1;
      return done(s.stepId);
    });
    expect(r.state.status).toBe('failed');
    expect(r.calls()).toBe(3);
    expect(most).toBe(3);
    await new Promise((resolve) => setTimeout(resolve, 450)); // let the stand-in sends end before the database closes
  });
});
