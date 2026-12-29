/**
 * Enterprise M4: "Retry only classified transient failures when safe with
 * bounded backoff, jitter and deadlines. No blind retry for non-idempotent
 * writes."
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resetConfig } from '../../src/core/config.js';
import { computePlanChecksum } from '../../src/core/crypto.js';
import { closeDatabase, execute, queryAll, runMigrations } from '../../src/core/database.js';
import { generateIntentId, generatePlanId, generateStepId } from '../../src/core/ids.js';
import type { PlanManifest, PlanStep, StepExecutionResult } from '../../src/core/types.js';
import { WorkflowEngine } from '../../src/workflow/index.js';
import { MAX_BACKOFF_MS, RETRY_WINDOW_MS, backoffMs, isTransient } from '../../src/workflow/retry.js';

const dbPath = join(tmpdir(), `aegis-retry-${randomUUID()}.db`);
beforeAll(() => { process.env['DATABASE_PATH'] = dbPath; resetConfig(); runMigrations(); });
afterAll(() => { closeDatabase(); if (existsSync(dbPath)) unlinkSync(dbPath); delete process.env['DATABASE_PATH']; resetConfig(); });

type Outcome = 'ok' | { fail: string; code?: StepExecutionResult['errorCode'] } | { throw: string };
/** One step, run with an executor that gives `outcomes` in turn (the last one repeats). */
async function run(outcomes: Outcome[], options: { writes?: boolean; maxRetries?: number; onCall?: (call: number) => void; cancelAtCall?: number; cancelElsewhereAtCall?: number } = {}) {
  const now = new Date().toISOString();
  const planId = generatePlanId();
  const intentId = generateIntentId();
  const step: PlanStep = {
    stepId: generateStepId(), planId, sequenceNumber: 0, action: 'look', description: 'look', toolAdapter: 'capture', parameters: {}, sideEffect: options.writes === true,
    dependencies: [], requiredCapabilities: [], idempotencyKey: `idem-${planId}`, estimatedCost: 0, estimatedDuration: 1, riskLevel: 'low', approvalRequired: false, timeout: 1000,
    retryPolicy: { maxRetries: options.maxRetries ?? 3, backoffMs: 1, backoffMultiplier: 1 },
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
  let workflowId = '';
  const engine = new WorkflowEngine();
  await engine.initialize();
  engine.setStepExecutor(async (s): Promise<StepExecutionResult> => {
    const outcome = outcomes[Math.min(calls, outcomes.length - 1)]!;
    calls += 1;
    options.onCall?.(calls);
    if (options.cancelAtCall === calls) await engine.cancelWorkflow(workflowId);
    if (options.cancelElsewhereAtCall === calls) {
      // Another engine on the same database: it can only change what is stored.
      const other = new WorkflowEngine();
      await other.initialize();
      await other.cancelWorkflow(workflowId);
    }
    if (outcome === 'ok') return { stepId: s.stepId, status: 'completed', outputs: { ok: true }, durationMs: 1, costIncurred: 0 };
    if ('throw' in outcome) throw new Error(outcome.throw);
    return { stepId: s.stepId, status: 'failed', outputs: {}, error: outcome.fail, ...(outcome.code ? { errorCode: outcome.code } : {}), durationMs: 1, costIncurred: 0 };
  });
  const workflow = await engine.createWorkflow(plan);
  workflowId = workflow.workflowId;
  const state = await engine.startWorkflow(workflow.workflowId, plan);
  const attempts = queryAll<{ state: string }>('SELECT state FROM step_attempts WHERE workflow_id = ? ORDER BY attempt', [workflow.workflowId]).map((a) => a.state);
  return { status: state.status, error: state.error, calls, attempts };
}

const brief = (r: Awaited<ReturnType<typeof run>>) => `${r.status} calls=${r.calls} ${r.attempts.join(',')}`;

describe('what the native engine sends again', () => {
  it('a read whose failure may pass by itself: a 408, 429, 502, 503 or 504, a timeout, a lost connection', async () => {
    // Until this change a read that reported a 503 was not asked again at all.
    for (const status of [408, 429, 502, 503, 504]) {
      expect(brief(await run([{ fail: `http_status_${status}: answered with HTTP ${status}` }, 'ok'])), String(status)).toBe('completed calls=2 failed,completed');
    }
    for (const thrown of ['socket hang up', 'connect ECONNREFUSED 127.0.0.1:9', 'Step stp_x timed out after 1000ms']) {
      expect(brief(await run([{ throw: thrown }, 'ok'])), thrown).toBe('completed calls=2 failed,completed');
    }
  });

  it('nothing else: another status, a refusal, or an error in this program fails the step at once', async () => {
    for (const status of [400, 401, 403, 404, 409, 422, 500]) {
      expect(brief(await run([{ fail: `http_status_${status}: answered with HTTP ${status}` }, 'ok'])), String(status)).toBe('failed calls=1 failed');
    }
    expect(brief(await run([{ fail: 'policy_denied: no', code: 'policy_denied' }, 'ok']))).toBe('failed calls=1 refused');
    // A refusal is not retried even when its text looks like a timeout.
    expect(brief(await run([{ fail: 'policy_unavailable: the policy engine timed out', code: 'policy_unavailable' }, 'ok']))).toBe('failed calls=1 refused');
    // Until this change any thrown error was retried, this one included.
    expect(brief(await run([{ throw: 'Cannot read properties of undefined' }, 'ok']))).toBe('failed calls=1 failed');
  });

  it('within the step\'s retries, and no further', async () => {
    const gone = { fail: 'http_status_503: answered with HTTP 503' };
    expect(brief(await run([gone], { maxRetries: 2 }))).toBe('failed calls=3 failed,failed,failed');
    expect(brief(await run([gone], { maxRetries: 0 }))).toBe('failed calls=1 failed');
    const kept = await run([gone], { maxRetries: 1 });
    expect(kept.error).toBe('http_status_503: answered with HTTP 503');
  });

  it('never a write, whatever it reports', async () => {
    expect(brief(await run([{ fail: 'http_status_503: answered with HTTP 503' }, 'ok'], { writes: true }))).toBe('failed calls=1 failed');
    expect(brief(await run([{ throw: 'socket hang up' }, 'ok'], { writes: true }))).toBe('paused calls=1 uncertain');
  });
});

describe('the time all tries of one step may take', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  /** The clock the engine reads jumps ahead by `ms` during the first try; nothing really waits. */
  const jumpDuringFirstTry = (ms: number) => {
    const real = Date.now.bind(Date);
    let ahead = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => real() + ahead);
    return (call: number) => { if (call === 1) ahead = ms; };
  };

  it.each([
    ['reported by the executor', { fail: 'http_status_503: the service is unavailable' }],
    ['thrown by the executor', { throw: 'connection reset' }],
  ] as const)('a failure %s is not tried again once the window has passed, whatever retries are left', async (_name, failure) => {
    const late = await run([failure, 'ok'], { maxRetries: 3, onCall: jumpDuringFirstTry(RETRY_WINDOW_MS) });
    expect(brief(late)).toBe('failed calls=1 failed');
    vi.restoreAllMocks();
    // Just inside the window the same failure is tried again and the step completes.
    const inTime = await run([failure, 'ok'], { maxRetries: 3, onCall: jumpDuringFirstTry(RETRY_WINDOW_MS - 60_000) });
    expect(brief(inTime)).toBe('completed calls=2 failed,completed');
  });
});

describe('the wait between tries', () => {
  it('grows by the policy, is capped, and is cut by a random share of up to half', () => {
    const policy = { backoffMs: 1000, backoffMultiplier: 2 };
    expect([0, 1, 2, 3].map((n) => backoffMs(n, policy, () => 1))).toEqual([1000, 2000, 4000, 8000]);
    expect([0, 1, 2].map((n) => backoffMs(n, policy, () => 0))).toEqual([500, 1000, 2000]);
    expect(backoffMs(20, policy, () => 1)).toBe(MAX_BACKOFF_MS);
    expect(backoffMs(20, policy, () => 0)).toBe(MAX_BACKOFF_MS / 2);
    expect(backoffMs(0, undefined, () => 1)).toBe(1000);
    const drawn = Array.from({ length: 200 }, () => backoffMs(1, policy));
    expect(Math.min(...drawn)).toBeGreaterThanOrEqual(1000);
    expect(Math.max(...drawn)).toBeLessThanOrEqual(2000);
    expect(new Set(drawn).size).toBeGreaterThan(1);
  });

  it('what counts as passing by itself', () => {
    expect(['http_status_503: x', 'http_status_429', 'socket hang up after the request was sent', 'read ECONNRESET', 'connection reset', 'Step s timed out after 5ms'].map((e) => isTransient(e)))
      .toEqual([true, true, true, true, true, true]);
    expect([undefined, '', 'http_status_500: x', 'http_status_5031', 'invalid_parameters: x', 'boom'].map((e) => isTransient(e))).toEqual([false, false, false, false, false, false]);
  });
});

describe('cancelling while a read is being asked again', () => {
  it('no further attempt is made once the workflow is cancelled', async () => {
    // Cancelled during the second of up to six attempts, each failing in a way that may pass.
    const r = await run([{ fail: 'http_status_503' }], { maxRetries: 5, cancelAtCall: 2 });
    expect(brief(r)).toBe('cancelled calls=2 failed,failed');
  });

  it('nor when the cancel was given to another engine on the same database', async () => {
    const r = await run([{ fail: 'http_status_503' }], { maxRetries: 5, cancelElsewhereAtCall: 2 });
    expect(brief(r)).toBe('cancelled calls=2 failed,failed');
  });

  it('nor when the attempt throws', async () => {
    const r = await run([{ throw: 'socket hang up' }], { maxRetries: 5, cancelAtCall: 1 });
    expect(brief(r)).toBe('cancelled calls=1 failed');
  });
});
