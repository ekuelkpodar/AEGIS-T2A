/**
 * Enterprise M4 exit scenario "competing workers", with real processes: two
 * engines in two operating-system processes start the same workflow at the
 * same instant. The write must be sent once.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, execute, queryAll, runMigrations } from '../../src/core/database.js';
import { generateIntentId, generatePlanId, generateStepId } from '../../src/core/ids.js';
import type { PlanManifest, PlanStep } from '../../src/core/types.js';
import { WorkflowEngine } from '../../src/workflow/index.js';

const dbPath = join(tmpdir(), `aegis-competing-${randomUUID()}.db`);
const root = join(__dirname, '../..');
beforeAll(() => {
  process.env['DATABASE_PATH'] = dbPath;
  resetConfig();
  runMigrations();
  execute('CREATE TABLE test_sends (runner TEXT NOT NULL, step_id TEXT NOT NULL, at TEXT NOT NULL)');
});
afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
  delete process.env['DATABASE_PATH'];
  resetConfig();
});

/** A stored workflow of one write, not started. */
async function stored(): Promise<{ workflowId: string; stepId: string }> {
  const now = new Date().toISOString();
  const planId = generatePlanId();
  const intentId = generateIntentId();
  const step: PlanStep = {
    stepId: generateStepId(), planId, sequenceNumber: 0, action: 'write', description: 'write', toolAdapter: 'capture', parameters: {}, sideEffect: true, dependencies: [],
    requiredCapabilities: [], idempotencyKey: `idem-${planId}`, estimatedCost: 0, estimatedDuration: 1, riskLevel: 'low', approvalRequired: false, timeout: 5000,
  };
  const plan: PlanManifest = { planId, intentId, version: 1, createdAt: now, updatedAt: now, steps: [step], totalEstimatedCost: 0, totalEstimatedDuration: 1, riskLevel: 'low', approvalRequired: false, checksum: 'test-checksum' };
  execute(
    `INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, confidence, created_at, updated_at)
     VALUES (?, 'user-1', 'test', '{}', 'low', 'internal', '{}', 0.9, ?, ?)`, [intentId, now, now]);
  execute(
    `INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at)
     VALUES (?, ?, 1, ?, 0, 1, 'low', 0, 'test-checksum', ?, ?)`, [planId, intentId, JSON.stringify(plan.steps), now, now]);
  const engine = new WorkflowEngine();
  await engine.initialize();
  return { workflowId: (await engine.createWorkflow(plan)).workflowId, stepId: step.stepId };
}

const runner = (workflowId: string, name: string, startAt: number, resolution?: 'happened' | 'did_not_happen') => new Promise<{ code: number | null; result: string; stderr: string }>((resolve) => {
  const child = spawn(join(root, 'node_modules/.bin/tsx'), [join(root, 'tests/tools/engine-runner.ts'), workflowId, name, String(startAt), ...(resolution ? [resolution] : [])], {
    cwd: root, env: { ...process.env, DATABASE_PATH: dbPath, LOG_LEVEL: 'fatal' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  child.on('close', (code) => resolve({ code, result: /RESULT (.*)/.exec(stdout)?.[1] ?? '', stderr: stderr.slice(-400) }));
});

describe('two processes start the same workflow at the same instant', () => {
  it('the write is handed to an executor once, and one completed attempt is on record', async () => {
    const ROUNDS = Number(process.env['COMPETING_ROUNDS'] ?? '3');
    const sendsPerRound: number[] = [];
    const outcomes: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const { workflowId, stepId } = await stored();
      const startAt = Date.now() + 2500;
      const results = await Promise.all([runner(workflowId, 'one', startAt), runner(workflowId, 'two', startAt)]);
      expect(results.map((r) => r.code), results.map((r) => r.stderr).join('\n')).toEqual([0, 0]);
      sendsPerRound.push(queryAll('SELECT 1 FROM test_sends WHERE step_id = ?', [stepId]).length);
      const completed = queryAll("SELECT 1 FROM step_attempts WHERE workflow_id = ? AND state = 'completed'", [workflowId]).length;
      expect(completed, `round ${round}: ${results.map((r) => r.result).join(' / ')}`).toBeLessThanOrEqual(1);
      const storedStatus = queryAll<{ status: string }>('SELECT status FROM workflows WHERE workflow_id = ?', [workflowId])[0]!.status;
      outcomes.push(`${results.map((r) => r.result).sort().join(' / ')} -> ${storedStatus}`);
    }
    expect(sendsPerRound).toEqual(Array.from({ length: ROUNDS }, () => 1));
    // One process ran it to the end. The other was told the workflow is not its to start, and changed nothing.
    expect(outcomes).toEqual(Array.from({ length: ROUNDS }, () => 'completed / threw: Workflow is already running -> completed'));
  }, 240_000);
});

/** Three writes; the first has an undo. Run here until the second ends with no known outcome: the workflow is held there. */
async function heldAtSecond(): Promise<{ workflowId: string; ids: string[] }> {
  const now = new Date().toISOString();
  const planId = generatePlanId();
  const intentId = generateIntentId();
  const steps: PlanStep[] = ['first', 'second', 'third'].map((action, i) => ({
    stepId: generateStepId(), planId, sequenceNumber: i, action, description: action, toolAdapter: 'capture', parameters: {}, sideEffect: true, dependencies: [],
    requiredCapabilities: [], idempotencyKey: `idem-${planId}-${i}`, estimatedCost: 0, estimatedDuration: 1, riskLevel: 'low', approvalRequired: false, timeout: 5000,
    ...(i === 0 ? { compensationAction: { action: 'undo_first', toolAdapter: 'capture', parameters: {}, idempotencyKey: `undo-${planId}` } } : {}),
  }));
  const plan: PlanManifest = { planId, intentId, version: 1, createdAt: now, updatedAt: now, steps, totalEstimatedCost: 0, totalEstimatedDuration: 1, riskLevel: 'low', approvalRequired: false, checksum: 'test-checksum' };
  execute(
    `INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, confidence, created_at, updated_at)
     VALUES (?, 'user-1', 'test', '{}', 'low', 'internal', '{}', 0.9, ?, ?)`, [intentId, now, now]);
  execute(
    `INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at)
     VALUES (?, ?, 1, ?, 0, 1, 'low', 0, 'test-checksum', ?, ?)`, [planId, intentId, JSON.stringify(steps), now, now]);
  const engine = new WorkflowEngine();
  await engine.initialize();
  engine.setStepExecutor(async (s) => {
    if (s.action === 'second') throw new Error('socket hang up');
    return { stepId: s.stepId, status: 'completed', outputs: { ok: true }, durationMs: 1, costIncurred: 0 };
  });
  const workflow = await engine.createWorkflow(plan);
  const state = await engine.startWorkflow(workflow.workflowId, plan);
  if (state.status !== 'paused') throw new Error(`expected a held workflow, got ${state.status}`);
  return { workflowId: workflow.workflowId, ids: steps.map((x) => x.stepId) };
}

describe('two people resolve the same held workflow at the same instant, one each way', () => {
  it('one resolution takes effect: the plan goes on, or the earlier step is undone, never both', async () => {
    const ROUNDS = Number(process.env['COMPETING_ROUNDS'] ?? '3');
    const seen: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const { workflowId, ids } = await heldAtSecond();
      const startAt = Date.now() + 2500;
      const results = await Promise.all([runner(workflowId, 'ana', startAt, 'happened'), runner(workflowId, 'ben', startAt, 'did_not_happen')]);
      expect(results.map((r) => r.code), results.map((r) => r.stderr).join('\n')).toEqual([0, 0]);
      const sent = queryAll<{ step_id: string }>('SELECT step_id FROM test_sends WHERE step_id IN (?, ?)', [ids[2]!, `${ids[0]}-compensation`]).map((r) => r.step_id);
      const wentOn = sent.includes(ids[2]!);
      const undone = sent.includes(`${ids[0]}-compensation`);
      const resolutions = queryAll<{ resolution: string }>('SELECT resolution FROM step_attempts WHERE workflow_id = ? AND resolution IS NOT NULL', [workflowId]).length;
      seen.push(`${wentOn && undone ? 'BOTH' : wentOn ? 'went on' : undone ? 'undone' : 'neither'}, ${results.filter((r) => r.result.startsWith('threw')).length} refused, ${resolutions} resolution(s) on record`);
    }
    for (const line of seen) expect(line, seen.join(' | ')).toMatch(/^(went on|undone), 1 refused, 1 resolution\(s\) on record$/);
  }, 240_000);
});
