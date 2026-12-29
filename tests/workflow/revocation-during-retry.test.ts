/**
 * Enterprise M4 exit test: "revocation during retry". Each try of a read
 * passes the step gate again, and reads its credential again, so what was
 * taken away between two tries is not used by the second.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { resetConfig } from '../../src/core/config.js';
import { computePlanChecksum } from '../../src/core/crypto.js';
import { closeDatabase, execute, queryAll, runMigrations } from '../../src/core/database.js';
import { generateIntentId, generatePlanId, generateStepId } from '../../src/core/ids.js';
import type { PlanManifest, PlanStep, StepExecutionResult } from '../../src/core/types.js';
import { authorizedStepExecutor } from '../../src/executor/authorized-step.js';
import { Executor } from '../../src/executor/index.js';
import { setNamedOperations } from '../../src/executor/named-operations.js';
import { WorkflowEngine, type StepExecutor } from '../../src/workflow/index.js';
import { stubPdp } from '../helpers/stub-pdp.js';

const dbPath = join(tmpdir(), `aegis-revocation-${randomUUID()}.db`);
const scratch = mkdtempSync(join(tmpdir(), 'aegis-revocation-'));
const SECRET = `synthetic-${randomUUID()}`;
let server: Server;
let origin = '';
/** Requests the stand-in saw, and what it does with each: called with the request's number, from 1. */
let seen: Array<{ authorization: string | undefined }> = [];
let onRequest: (n: number) => number = () => 200;
const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push({ authorization: req.headers['authorization'] });
      res.writeHead(onRequest(seen.length), { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const file = join(scratch, 'operations.json');
  writeFileSync(file, JSON.stringify({ operations: [{
    id: 'inventory.list', description: 'List items', owner: 'stock', origin, method: 'GET', path: '/v1/items', effect: 'read', dataClasses: ['stock'], parameters: {},
    credential: { secret: 'inventory_token', header: 'Authorization', scheme: 'Bearer' },
  }] }));
  for (const [key, value] of Object.entries({ DATABASE_PATH: dbPath, SANDBOX_ALLOW_LOCALHOST: 'true', AEGIS_CONNECTOR_OPERATIONS_FILE: file, AEGIS_CONNECTOR_SECRETS_DIR: scratch })) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  resetConfig();
  runMigrations();
});
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  closeDatabase();
  if (existsSync(dbPath)) unlinkSync(dbPath);
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  setNamedOperations([]);
  resetConfig();
  rmSync(scratch, { recursive: true, force: true });
});

/** A one-step plan reading inventory.list, stored for `tenantId`, run with `executorOf` as the engine's step executor. */
async function run(executorOf: () => Promise<StepExecutor> | StepExecutor, tenantId: string | null = null) {
  const now = new Date().toISOString();
  const planId = generatePlanId();
  const intentId = generateIntentId();
  const step: PlanStep = {
    stepId: generateStepId(), planId, sequenceNumber: 0, action: 'list', description: 'list', toolAdapter: 'op:inventory.list', parameters: {}, sideEffect: false, dependencies: [],
    requiredCapabilities: [], idempotencyKey: `idem-${planId}`, estimatedCost: 0, estimatedDuration: 1, riskLevel: 'low', approvalRequired: false, timeout: 5000,
    retryPolicy: { maxRetries: 2, backoffMs: 1, backoffMultiplier: 1 },
  };
  const plan: PlanManifest = { planId, intentId, version: 1, createdAt: now, updatedAt: now, steps: [step], totalEstimatedCost: 0, totalEstimatedDuration: 1, riskLevel: 'low', approvalRequired: false, checksum: '' };
  plan.checksum = computePlanChecksum(plan);
  if (tenantId) execute("INSERT INTO tenants (tenant_id, display_name, status, created_at, updated_at) VALUES (?, 'T', 'active', ?, ?)", [tenantId, now, now]);
  execute(
    `INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, policy_status, confidence, created_at, updated_at, tenant_id)
     VALUES (?, 'user-1', 'test', '{}', 'low', 'internal', '{}', 'approved', 0.9, ?, ?, ?)`, [intentId, now, now, tenantId]);
  execute(
    `INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at, tenant_id)
     VALUES (?, ?, 1, ?, 0, 1, 'low', 0, ?, ?, ?, ?)`, [planId, intentId, JSON.stringify(plan.steps), plan.checksum, now, now, tenantId]);
  seen = [];
  const engine = new WorkflowEngine();
  await engine.initialize();
  engine.setStepExecutor(await executorOf());
  const workflow = await engine.createWorkflow(plan);
  const state = await engine.startWorkflow(workflow.workflowId, plan);
  const attempts = queryAll<{ state: string; error_code: string | null }>('SELECT state, error_code FROM step_attempts WHERE workflow_id = ? ORDER BY attempt', [workflow.workflowId])
    .map((a) => `${a.state}${a.error_code ? `:${a.error_code}` : ''}`);
  return { status: state.status, error: state.error ?? '', attempts };
}
const realExecutor = async (): Promise<StepExecutor> => {
  const executor = new Executor({ dlpEnabled: false });
  await executor.initialize();
  return (s, c) => executor.executeStep(s, c);
};
/** A handler that reports a 503 the first time, with the step gate in front of it. */
function gated(decide: () => 'ALLOW' | 'DENY') {
  const handler = vi.fn(async (s: PlanStep): Promise<StepExecutionResult> => (handler.mock.calls.length === 1
    ? { stepId: s.stepId, status: 'failed', outputs: {}, error: 'http_status_503: answered with HTTP 503', durationMs: 1, costIncurred: 0 }
    : { stepId: s.stepId, status: 'completed', outputs: { ok: true }, durationMs: 1, costIncurred: 0 }));
  const pdp = stubPdp(() => (decide() === 'ALLOW'
    ? { outcome: 'ALLOW', policyId: 'aegis.step', ruleId: 'step-allow-stub' }
    : { outcome: 'DENY', policyId: 'aegis.step', ruleId: 'step-deny-now', reason: 'revoked' }));
  return { handler, executor: authorizedStepExecutor(handler, pdp) };
}

describe('what was taken away between two tries of a read', () => {
  it('nothing taken away: the read is tried again and completes', async () => {
    writeFileSync(join(scratch, 'inventory_token'), `${SECRET}\n`, { mode: 0o600 });
    onRequest = (n) => (n === 1 ? 503 : 200);
    const r = await run(realExecutor);
    expect(r).toMatchObject({ status: 'completed', attempts: ['failed', 'completed'] });
    expect(seen.map((s) => s.authorization)).toEqual([`Bearer ${SECRET}`, `Bearer ${SECRET}`]);
  });

  it('the credential: the second try is not sent, with or without it', async () => {
    writeFileSync(join(scratch, 'inventory_token'), `${SECRET}\n`, { mode: 0o600 });
    onRequest = (n) => { if (n === 1) unlinkSync(join(scratch, 'inventory_token')); return 503; };
    const r = await run(realExecutor);
    expect(seen).toHaveLength(1);
    expect(r.status).toBe('failed');
    expect(r.error).not.toContain(SECRET);
    expect(r.error).toMatch(/inventory_token/);
    expect(r.attempts[0]).toBe('failed');
    expect(r.attempts).toHaveLength(2);
  });

  it('the policy\'s consent: the second try is refused by the step gate and the handler is not called again', async () => {
    let decision: 'ALLOW' | 'DENY' = 'ALLOW';
    const g = gated(() => decision);
    g.handler.mockImplementationOnce(async (s: PlanStep) => { decision = 'DENY'; return { stepId: s.stepId, status: 'failed', outputs: {}, error: 'http_status_503: answered with HTTP 503', durationMs: 1, costIncurred: 0 }; });
    const r = await run(() => g.executor);
    expect(g.handler).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ status: 'failed', attempts: ['failed', 'refused:policy_denied'] });
    expect(r.error).toMatch(/^policy_denied: policy rule step-deny-now/);
  });

  it('the tenant\'s standing: the second try is refused with tenant_not_active', async () => {
    const tenantId = `tenant-${randomUUID()}`;
    const g = gated(() => 'ALLOW');
    g.handler.mockImplementationOnce(async (s: PlanStep) => {
      execute("UPDATE tenants SET status = 'suspended' WHERE tenant_id = ?", [tenantId]);
      return { stepId: s.stepId, status: 'failed', outputs: {}, error: 'http_status_503: answered with HTTP 503', durationMs: 1, costIncurred: 0 };
    });
    const r = await run(() => g.executor, tenantId);
    expect(g.handler).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ status: 'failed', attempts: ['failed', 'refused:tenant_not_active'] });
  });
});
