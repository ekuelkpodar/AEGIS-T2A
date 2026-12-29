/**
 * Enterprise M4: "Persist ... step attempts, stable operation ID, provider
 * receipt". A declared write can name the field of its answer that holds
 * the provider's own reference; it is kept with the attempt. Loopback only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
import type { PlanManifest, PlanStep } from '../../src/core/types.js';
import { Executor } from '../../src/executor/index.js';
import { operationDigest, parseNamedOperations, setNamedOperations } from '../../src/executor/named-operations.js';
import { WorkflowEngine } from '../../src/workflow/index.js';

const dbPath = join(tmpdir(), `aegis-receipt-${randomUUID()}.db`);
const scratch = mkdtempSync(join(tmpdir(), 'aegis-receipt-'));
let server: Server;
let origin = '';
/** What the stand-in answers with next. */
let answer: unknown = {};
const saved: Record<string, string | undefined> = {};

const declaration = (receipt: boolean) => ({ operations: [
  { id: 'orders.add_note', description: 'Add a note', owner: 'order-desk', origin, method: 'POST', path: '/v1/notes', effect: 'write', dataClasses: ['order-notes'],
    parameters: { text: { type: 'string', in: 'body', maxLength: 100 } }, ...(receipt ? { receipt: { field: 'result.id' } } : {}) },
  { id: 'orders.list', description: 'List notes', owner: 'order-desk', origin, method: 'GET', path: '/v1/notes', effect: 'read', dataClasses: ['order-notes'], parameters: {} },
] });

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => { res.writeHead(201, { 'content-type': 'application/json' }); res.end(JSON.stringify(answer)); });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const [key, value] of Object.entries({ DATABASE_PATH: dbPath, SANDBOX_ALLOW_LOCALHOST: 'true', AEGIS_CONNECTOR_OPERATIONS_FILE: join(scratch, 'operations.json') })) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  writeFileSync(join(scratch, 'operations.json'), JSON.stringify(declaration(true)));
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

/** One step calling `adapter`, run by the native engine with the real executor. */
async function run(adapter: string, parameters: Record<string, unknown>, withReceipt = true) {
  writeFileSync(join(scratch, 'operations.json'), JSON.stringify(declaration(withReceipt)));
  const now = new Date().toISOString();
  const planId = generatePlanId();
  const intentId = generateIntentId();
  const step: PlanStep = {
    stepId: generateStepId(), planId, sequenceNumber: 0, action: 'call', description: 'call', toolAdapter: adapter, parameters, sideEffect: adapter === 'op:orders.add_note',
    dependencies: [], requiredCapabilities: [], idempotencyKey: `idem-${planId}`, estimatedCost: 0, estimatedDuration: 1, riskLevel: 'low', approvalRequired: false, timeout: 5000,
  };
  const plan: PlanManifest = { planId, intentId, version: 1, createdAt: now, updatedAt: now, steps: [step], totalEstimatedCost: 0, totalEstimatedDuration: 1, riskLevel: 'low', approvalRequired: false, checksum: '' };
  plan.checksum = computePlanChecksum(plan);
  execute(
    `INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, policy_status, confidence, created_at, updated_at)
     VALUES (?, 'user-1', 'test', '{}', 'low', 'internal', '{}', 'approved', 0.9, ?, ?)`, [intentId, now, now]);
  execute(
    `INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at)
     VALUES (?, ?, 1, ?, 0, 1, 'low', 0, ?, ?, ?)`, [planId, intentId, JSON.stringify(plan.steps), plan.checksum, now, now]);
  const executor = new Executor({ dlpEnabled: false });
  await executor.initialize();
  const engine = new WorkflowEngine();
  await engine.initialize();
  engine.setStepExecutor((s, c) => executor.executeStep(s, c));
  const workflow = await engine.createWorkflow(plan);
  const state = await engine.startWorkflow(workflow.workflowId, plan);
  const attempts = queryAll<{ state: string; provider_receipt: string | null }>('SELECT state, provider_receipt FROM step_attempts WHERE workflow_id = ?', [workflow.workflowId]);
  return { status: state.status, attempts };
}

describe('the provider receipt of a declared write', () => {
  it('is kept with the attempt: the HTTP status and the reference found where the declaration says', async () => {
    answer = { result: { id: 'N-42', internal: 'not kept' } };
    expect(await run('op:orders.add_note', { text: 'hello' })).toEqual({ status: 'completed', attempts: [{ state: 'completed', provider_receipt: '{"status":201,"reference":"N-42"}' }] });
    answer = { result: { id: 9001 } };
    expect((await run('op:orders.add_note', { text: 'hello' })).attempts[0]!.provider_receipt).toBe('{"status":201,"reference":"9001"}');
  });

  it('keeps the status alone when the answer has no usable reference there', async () => {
    for (const body of [{}, { result: {} }, { result: { id: { nested: true } } }, { result: { id: '' } }, { result: { id: 'x'.repeat(201) } }, { result: { id: ['a'] } }, 'not json']) {
      answer = body;
      expect((await run('op:orders.add_note', { text: 'hello' })).attempts, JSON.stringify(body).slice(0, 40)).toEqual([{ state: 'completed', provider_receipt: '{"status":201,"reference":null}' }]);
    }
  });

  it('nothing is kept for a write that declares none, or for a read', async () => {
    answer = { result: { id: 'N-43' } };
    expect((await run('op:orders.add_note', { text: 'hello' }, false)).attempts).toEqual([{ state: 'completed', provider_receipt: null }]);
    expect((await run('op:orders.list', {})).attempts).toEqual([{ state: 'completed', provider_receipt: null }]);
  });

  it('is part of the declaration: only a write may declare it, and declaring it changes the operation\'s digest', () => {
    const [withReceipt] = parseNamedOperations(declaration(true));
    const [without] = parseNamedOperations(declaration(false));
    expect(operationDigest(withReceipt!)).not.toBe(operationDigest(without!));
    const onRead = declaration(false);
    Object.assign(onRead.operations[1]!, { receipt: { field: 'id' } });
    expect(() => parseNamedOperations(onRead)).toThrow('Connector operation orders.list: receipt is for an operation with effect write');
    const badField = declaration(false);
    Object.assign(badField.operations[0]!, { receipt: { field: 'result[0].id' } });
    expect(() => parseNamedOperations(badField)).toThrow();
  });
});
