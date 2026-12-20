import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'crypto';
import { tmpdir } from 'os';
import { join } from 'path';
import { existsSync, unlinkSync } from 'fs';

// Fake the Temporal SDK with the shape of the umbrella `Client`: workflows
// live under client.workflow and schedules under client.schedule. The legacy
// WorkflowClient the code used to build has neither, so these calls threw.
const workflowStart = vi.fn();
const scheduleCreate = vi.fn();
const signal = vi.fn();
const cancel = vi.fn();
const getHandle = vi.fn(() => ({ signal, cancel, query: vi.fn() }));

vi.mock('@temporalio/client', () => {
  class WorkflowExecutionAlreadyStartedError extends Error {}
  return {
    Connection: { connect: vi.fn(async () => ({})) },
    Client: class {
      workflow = { start: workflowStart, getHandle };
      schedule = { create: scheduleCreate };
    },
    WorkflowExecutionAlreadyStartedError,
  };
});

import { resetConfig } from '../../src/core/config.js';
import { runMigrations, closeDatabase, execute } from '../../src/core/database.js';
import { generateIntentId, generatePlanId } from '../../src/core/ids.js';
import { TemporalWorkflowEngine } from '../../src/workflow/temporal/engine.js';
import { ensureSchedule } from '../../src/workflow/temporal/schedules.js';
import type { PlanManifest } from '../../src/core/types.js';

const dbPath = join(tmpdir(), `aegis-temporal-client-test-${randomUUID()}.db`);

/** Build a plan and insert the intent and plan rows the workflows FKs need. */
function makePlan(): PlanManifest {
  const now = new Date().toISOString();
  const plan: PlanManifest = {
    planId: generatePlanId(),
    intentId: generateIntentId(),
    version: 1,
    createdAt: now,
    updatedAt: now,
    steps: [],
    totalEstimatedCost: 0,
    totalEstimatedDuration: 0,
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
     VALUES (?, ?, 1, '[]', 0, 0, 'low', 0, 'test-checksum', ?, ?)`,
    [plan.planId, plan.intentId, now, now]
  );
  return plan;
}

describe('Temporal client usage', () => {
  let savedDbPath: string | undefined;

  beforeAll(() => {
    savedDbPath = process.env['DATABASE_PATH'];
    process.env['DATABASE_PATH'] = dbPath;
    resetConfig();
    runMigrations();
  });

  afterAll(() => {
    closeDatabase();
    if (savedDbPath === undefined) delete process.env['DATABASE_PATH'];
    else process.env['DATABASE_PATH'] = savedDbPath;
    resetConfig();
    for (const suffix of ['', '-wal', '-shm']) {
      if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('starts planWorkflow through client.workflow.start', async () => {
    const engine = new TemporalWorkflowEngine();
    const plan = makePlan();

    const workflow = await engine.createWorkflow(plan);

    expect(workflowStart).toHaveBeenCalledTimes(1);
    expect(workflowStart).toHaveBeenCalledWith(
      'planWorkflow',
      expect.objectContaining({ workflowId: workflow.workflowId })
    );
  });

  it('signals and cancels through client.workflow.getHandle', async () => {
    const engine = new TemporalWorkflowEngine();

    await engine.approveWorkflow('wfl-1', 'approver-1');
    await engine.rejectWorkflow('wfl-1', 'approver-1', 'too risky');
    await engine.cancelWorkflow('wfl-1');

    expect(getHandle).toHaveBeenCalledWith('wfl-1');
    expect(signal).toHaveBeenCalledWith('approve', 'approver-1');
    expect(signal).toHaveBeenCalledWith('reject', 'too risky');
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('creates schedules through client.schedule.create', async () => {
    await ensureSchedule({
      scheduleId: 'nightly',
      workflowType: 'complianceSweep',
      taskQueue: 'aegis',
      everyMinutes: 60,
    });

    expect(scheduleCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        scheduleId: 'nightly',
        spec: { intervals: [{ every: '60m' }] },
        action: expect.objectContaining({ type: 'startWorkflow', workflowType: 'complianceSweep' }),
      })
    );
  });
});
