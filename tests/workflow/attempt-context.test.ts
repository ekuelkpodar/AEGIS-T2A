/**
 * Enterprise M4: "Persist workflow revision, step attempts, stable operation
 * ID, provider receipt, preconditions, approval reference, deadlines..."
 * Each attempt says which plan it was made under, how long the engine
 * waits for it, and which approval was on record.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resetConfig } from '../../src/core/config.js';
import { computePlanChecksum } from '../../src/core/crypto.js';
import { closeDatabase, execute, runMigrations } from '../../src/core/database.js';
import { generateIntentId, generatePlanId, generateStepId } from '../../src/core/ids.js';
import type { PlanManifest, PlanStep, StepExecutionResult } from '../../src/core/types.js';
import { recordWorkflowApproval } from '../../src/workflow/approval-records.js';
import { attemptsOfWorkflow } from '../../src/workflow/held.js';
import { WorkflowEngine } from '../../src/workflow/index.js';

const dbPath = join(tmpdir(), `aegis-attempt-context-${randomUUID()}.db`);
beforeAll(() => { process.env['DATABASE_PATH'] = dbPath; resetConfig(); runMigrations(); });
afterAll(() => { closeDatabase(); if (existsSync(dbPath)) unlinkSync(dbPath); delete process.env['DATABASE_PATH']; resetConfig(); });

async function run(options: { approved?: boolean; timeout?: number; fail?: boolean } = {}) {
  const now = new Date().toISOString();
  const planId = generatePlanId();
  const intentId = generateIntentId();
  const step: PlanStep = {
    stepId: generateStepId(), planId, sequenceNumber: 0, action: 'look', description: 'look', toolAdapter: 'capture', parameters: {}, sideEffect: false,
    dependencies: [], requiredCapabilities: [], idempotencyKey: `idem-${planId}`, estimatedCost: 0, estimatedDuration: 1, riskLevel: 'low', approvalRequired: false,
    timeout: options.timeout ?? 1000, retryPolicy: { maxRetries: 1, backoffMs: 1, backoffMultiplier: 1 },
  };
  const plan: PlanManifest = { planId, intentId, version: 1, createdAt: now, updatedAt: now, steps: [step], totalEstimatedCost: 0, totalEstimatedDuration: 1, riskLevel: 'low', approvalRequired: false, checksum: '' };
  plan.checksum = computePlanChecksum(plan);
  execute(
    `INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, policy_status, confidence, created_at, updated_at)
     VALUES (?, 'user-1', 'test', '{}', 'low', 'internal', '{}', 'approved', 0.9, ?, ?)`, [intentId, now, now]);
  execute(
    `INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at)
     VALUES (?, ?, 1, ?, 0, 1, 'low', 0, ?, ?, ?)`, [planId, intentId, JSON.stringify(plan.steps), plan.checksum, now, now]);
  let calls = 0;
  const engine = new WorkflowEngine();
  await engine.initialize();
  engine.setStepExecutor(async (s): Promise<StepExecutionResult> => {
    calls += 1;
    if (options.fail && calls === 1) throw new Error('connection reset');
    return { stepId: s.stepId, status: 'completed', outputs: {}, durationMs: 1, costIncurred: 0 };
  });
  const workflow = await engine.createWorkflow(plan);
  const approval = options.approved ? recordWorkflowApproval({ workflowId: workflow.workflowId, planId, approverId: 'approver-1' }) : null;
  const state = await engine.startWorkflow(workflow.workflowId, plan);
  return { state, plan, approval, attempts: attemptsOfWorkflow(workflow.workflowId) };
}

describe('what an attempt says it was made under', () => {
  it('the plan as stored, the time the engine waits until, and no approval when none is on record', async () => {
    const { state, plan, attempts } = await run({ timeout: 7000 });
    expect(state.status).toBe('completed');
    expect(attempts).toHaveLength(1);
    const [a] = attempts;
    expect(a!.planChecksum).toBe(plan.checksum);
    expect(Date.parse(a!.deadlineAt!) - Date.parse(a!.startedAt)).toBe(7000);
    expect(a!.approvalId).toBeNull();
  });

  it('the approval on record for the workflow, on every try', async () => {
    const { approval, attempts, plan } = await run({ approved: true, fail: true });
    expect(approval!.approvalId).toMatch(/^apr_/);
    expect(attempts.map((a) => [a.state, a.approvalId, a.planChecksum])).toEqual([
      ['failed', approval!.approvalId, plan.checksum], ['completed', approval!.approvalId, plan.checksum],
    ]);
  });

  it('an attempt made before this was recorded reads as not known, not as an error', async () => {
    const { attempts, state } = await run();
    execute('UPDATE step_attempts SET plan_checksum = NULL, deadline_at = NULL, approval_id = NULL WHERE workflow_id = ?', [state.workflowId]);
    expect(attemptsOfWorkflow(state.workflowId)[0]).toMatchObject({ stepId: attempts[0]!.stepId, planChecksum: null, deadlineAt: null, approvalId: null });
  });
});
