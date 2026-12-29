/**
 * Enterprise M4: reconcile by asking. A write operation may declare a read
 * that tells whether the write happened. When the write was sent and how it
 * ended is not known, that read is asked, through the step gate. Only a "yes"
 * moves the workflow on; anything else leaves it held for a person.
 *
 * Everything here runs against a loopback stand-in. No real provider is
 * contacted.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { resetConfig } from '../../src/core/config.js';
import { computePlanChecksum } from '../../src/core/crypto.js';
import { closeDatabase, execute, queryAll, runMigrations } from '../../src/core/database.js';
import { generateIntentId, generatePlanId, generateStepId } from '../../src/core/ids.js';
import type { PlanManifest, PlanStep } from '../../src/core/types.js';
import { authorizedStepExecutor } from '../../src/executor/authorized-step.js';
import { Executor } from '../../src/executor/index.js';
import { manifestFor } from '../../src/executor/manifests.js';
import { namedOperation, operationDigest, parseNamedOperations, setNamedOperations, verifyStepFor } from '../../src/executor/named-operations.js';
import { NOT_HELD_UNCERTAIN, WorkflowEngine } from '../../src/workflow/index.js';
import { listHeldWorkflows } from '../../src/workflow/held.js';
import { stubPdp } from '../helpers/stub-pdp.js';

const dbPath = join(tmpdir(), `aegis-reconcile-${randomUUID()}.db`);
const opsPath = join(tmpdir(), `aegis-reconcile-${randomUUID()}.json`);
let server: Server;
let port = 0;
const seen: string[] = [];
/** The notes the stand-in holds, as `<orderId>/<ref>`. */
const notes = new Set<string>();
/** What the stand-in does with the next write: answer, take it and drop the connection, or drop it untaken. */
let nextWrite: 'answer' | 'apply_then_drop' | 'drop' = 'answer';
let readsDown = false;

beforeAll(async () => {
  process.env['DATABASE_PATH'] = dbPath;
  process.env['SANDBOX_ALLOW_LOCALHOST'] = 'true';
  resetConfig();
  runMigrations();
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const path = (req.url ?? '').split('?')[0]!;
      seen.push(`${req.method} ${path}`);
      const write = /^\/orders\/(\d+)\/notes$/.exec(path);
      const read = /^\/orders\/(\d+)\/notes\/([A-Za-z0-9-]+)$/.exec(path);
      if (req.method === 'POST' && write) {
        const mode = nextWrite;
        nextWrite = 'answer';
        if (mode !== 'drop') notes.add(`${write[1]}/${(JSON.parse(body) as { ref: string }).ref}`);
        if (mode !== 'answer') { req.socket.destroy(); return; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ result: { status: 'accepted' } }));
        return;
      }
      if (req.method === 'GET' && read) {
        res.writeHead(readsDown ? 503 : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ found: notes.has(`${read[1]}/${read[2]}`) }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  closeDatabase();
  for (const f of [dbPath, opsPath]) if (existsSync(f)) unlinkSync(f);
  for (const k of ['DATABASE_PATH', 'SANDBOX_ALLOW_LOCALHOST', 'AEGIS_CONNECTOR_OPERATIONS_FILE']) delete process.env[k];
  setNamedOperations([]);
  resetConfig();
});
afterEach(() => { seen.length = 0; notes.clear(); nextWrite = 'answer'; readsDown = false; });

const origin = () => `http://127.0.0.1:${port}`;
const addNote = (over: Record<string, unknown> = {}) => ({
  id: 'orders.add_note', description: 'Add a note to an order', owner: 'sales', origin: origin(), method: 'POST', path: '/orders/{orderId}/notes', effect: 'write',
  parameters: { orderId: { type: 'integer', in: 'path', minimum: 1 }, ref: { type: 'string', in: 'body', pattern: '[A-Za-z0-9-]{1,40}' }, text: { type: 'string', in: 'body', maxLength: 40 } },
  success: { field: 'result.status', equals: 'accepted' },
  verify: { operation: 'orders.get_note', parameters: { orderId: 'orderId', ref: 'ref' } },
  ...over,
});
const getNote = (over: Record<string, unknown> = {}) => ({
  id: 'orders.get_note', description: 'Whether an order has a note', owner: 'sales', origin: origin(), method: 'GET', path: '/orders/{orderId}/notes/{ref}', effect: 'read',
  parameters: { orderId: { type: 'integer', in: 'path', minimum: 1 }, ref: { type: 'string', in: 'path', pattern: '[A-Za-z0-9-]{1,40}' } },
  success: { field: 'found', equals: true },
  ...over,
});
const plainWrite = () => ({
  id: 'orders.close', description: 'Close an order', owner: 'sales', origin: origin(), method: 'POST', path: '/orders/{orderId}/notes', effect: 'write',
  parameters: { orderId: { type: 'integer', in: 'path', minimum: 1 }, ref: { type: 'string', in: 'body' } },
});
const ping = () => ({ id: 'status.ping', description: 'A read', owner: 'ops', origin: origin(), method: 'GET', path: '/ping', effect: 'read' });
const declaration = () => ({ operations: [addNote(), getNote(), plainWrite(), ping()] });

const stepOf = (toolAdapter: string, parameters: Record<string, unknown>, over: Partial<PlanStep> = {}): PlanStep => ({
  stepId: generateStepId(), planId: 'pln_t', sequenceNumber: 0, action: 'call', description: 'call', toolAdapter, parameters, sideEffect: false,
  dependencies: [], requiredCapabilities: [], idempotencyKey: `k-${randomUUID()}`, estimatedCost: 1, estimatedDuration: 1, riskLevel: 'low', approvalRequired: false, timeout: 2000, ...over,
});

function store(steps: PlanStep[]): PlanManifest {
  const now = new Date().toISOString();
  const planId = generatePlanId();
  const intentId = generateIntentId();
  const plan: PlanManifest = {
    planId, intentId, version: 1, createdAt: now, updatedAt: now, steps: steps.map((s, i) => ({ ...s, planId, sequenceNumber: i })), totalEstimatedCost: 1, totalEstimatedDuration: 1,
    riskLevel: 'low', approvalRequired: false, checksum: '',
  };
  plan.checksum = computePlanChecksum(plan);
  execute(
    `INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, policy_status, confidence, created_at, updated_at)
     VALUES (?, 'user-1', 'test', '{}', 'low', 'internal', '{}', 'approved', 0.9, ?, ?)`, [intentId, now, now]);
  execute(
    `INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at)
     VALUES (?, ?, 1, ?, 1, 1, 'low', 0, ?, ?, ?)`, [planId, intentId, JSON.stringify(plan.steps), plan.checksum, now, now]);
  return plan;
}

const allow = () => stubPdp(() => ({ outcome: 'ALLOW', policyId: 'aegis.step', ruleId: 'step-allow' }));

/** A stored two-step plan (the write, then a read), a real executor behind the real step gate, and the native engine. */
async function harness(writeAdapter = 'op:orders.add_note', pdp = allow()) {
  writeFileSync(opsPath, JSON.stringify(declaration()));
  process.env['AEGIS_CONNECTOR_OPERATIONS_FILE'] = opsPath;
  resetConfig();
  const executor = new Executor({ dlpEnabled: false });
  await executor.initialize();
  const ref = `r-${randomUUID().slice(0, 8)}`;
  const parameters = writeAdapter === 'op:orders.add_note' ? { orderId: 7, ref, text: 'call back' } : { orderId: 7, ref };
  const plan = store([stepOf(writeAdapter, parameters, { sideEffect: true }), stepOf('op:status.ping', {})]);
  const engine = new WorkflowEngine();
  await engine.initialize();
  const gate = authorizedStepExecutor((s, c) => executor.executeStep(s, c), pdp);
  engine.setStepExecutor(gate);
  const workflow = await engine.createWorkflow(plan);
  return { engine, plan, workflowId: workflow.workflowId, ref, pdp, gate, write: plan.steps[0]!, context: { workflowId: workflow.workflowId, planId: plan.planId, intentId: plan.intentId, variables: new Map(), stepOutputs: new Map() } };
}

const attempts = (workflowId: string) => queryAll<{ step_id: string; attempt: number; state: string; error_code: string | null; resolution: string | null; resolved_by: string | null }>(
  'SELECT step_id, attempt, state, error_code, resolution, resolved_by FROM step_attempts WHERE workflow_id = ? ORDER BY started_at, step_id, attempt', [workflowId]);

describe('declaring the read that tells whether a write happened', () => {
  const problem = (operations: unknown[]) => { try { parseNamedOperations({ operations }); return null; } catch (error) { return (error as Error).message; } };

  it('is accepted when it names a declared read with a success condition and gives each of its parameters a value', () => {
    expect(problem([addNote(), getNote()])).toBeNull();
    const [write] = parseNamedOperations({ operations: [addNote(), getNote()] });
    expect(write!.verify).toEqual({ operation: 'orders.get_note', parameters: { orderId: 'orderId', ref: 'ref' } });
  });

  it('is refused otherwise, with the reason', () => {
    const cases: Array<[unknown[], string]> = [
      [[addNote()], 'orders.add_note: verify names orders.get_note, which is not declared'],
      [[addNote(), getNote({ success: undefined })], 'which declares no success condition'],
      [[addNote({ verify: { operation: 'orders.close', parameters: {} } }), getNote(), plainWrite()], 'verify names orders.close, which is not a read'],
      [[addNote({ verify: { operation: 'orders.get_note', parameters: { orderId: 'orderId' } } }), getNote()], 'verify gives orders.get_note no value for its required parameter ref'],
      [[addNote({ verify: { operation: 'orders.get_note', parameters: { orderId: 'orderId', ref: 'ref', extra: 'ref' } } }), getNote()], 'a parameter extra that it does not declare'],
      [[addNote({ verify: { operation: 'orders.get_note', parameters: { orderId: 'orderId', ref: 'nope' } } }), getNote()], 'verify takes ref from nope, which this operation does not declare'],
      [[addNote({ verify: { operation: 'orders.get_note', parameters: { orderId: 'ref', ref: 'ref' } } }), getNote()], 'verify takes orderId (integer) from ref (string)'],
      [[addNote({ verify: { operation: 'orders.get_note', parameters: { orderId: 'orderId', ref: 'text' } }, parameters: { ...(addNote().parameters as object), text: { type: 'string', in: 'body', required: false } } }), getNote()],
        'verify takes ref from text, which is not a required parameter'],
      [[addNote(), getNote({ verify: { operation: 'orders.get_note', parameters: { orderId: 'orderId', ref: 'ref' } } })], 'orders.get_note: verify is for an operation with effect write'],
      [[addNote({ verify: { operation: 'orders.get_note', parameters: { orderId: 'orderId', ref: 'ref' }, url: 'https://elsewhere.example' } }), getNote()], 'unrecognized key(s) url'],
    ];
    for (const [operations, expected] of cases) expect(problem(operations), expected).toContain(expected);
  });

  it('is part of what a tenant enables: declaring it changes the write\'s digest, and the manifest says what it does', async () => {
    const [withVerify] = parseNamedOperations({ operations: [addNote(), getNote()] });
    const [without] = parseNamedOperations({ operations: [addNote({ verify: undefined })] });
    expect(operationDigest(withVerify!)).not.toBe(operationDigest(without!));
    await harness();
    expect(manifestFor('op:orders.add_note')!.reconciliation).toBe(
      'After a write whose outcome is not known, orders.get_note is asked; only an answer that meets its success condition counts as the write having happened');
    expect(manifestFor('op:orders.close')!.reconciliation).toBe('None: a request that timed out may or may not have been applied');
  });

  it('gives one read, built from the write step and nothing else', async () => {
    const h = await harness();
    const verify = verifyStepFor(h.write)!;
    expect(verify).toMatchObject({
      stepId: `${h.write.stepId}-verify`, action: 'verify', toolAdapter: 'op:orders.get_note', parameters: { orderId: 7, ref: h.ref }, sideEffect: false,
    });
    expect(verifyStepFor(h.plan.steps[1]!)).toBeNull(); // a read has none
    expect(verifyStepFor({ ...h.write, toolAdapter: 'op:orders.close' })).toBeNull(); // nor a write that declares none
    expect(verifyStepFor({ ...h.write, toolAdapter: 'http' })).toBeNull();
    expect(namedOperation('op:orders.get_note')!.effect).toBe('read');
  });
});

describe('a write whose answer is lost', () => {
  it('is confirmed by its declared read: sent once, asked once, and the rest of the plan runs', async () => {
    const h = await harness();
    nextWrite = 'apply_then_drop';
    const done = await h.engine.startWorkflow(h.workflowId, h.plan);
    expect(done.status).toBe('completed');
    expect(done.completedSteps).toEqual(h.plan.steps.map((s) => s.stepId));
    expect(seen).toEqual(['POST /orders/7/notes', `GET /orders/7/notes/${h.ref}`, 'GET /ping']);

    // The write's attempt says how it came to count as done; the read has an attempt of its own.
    expect(attempts(h.workflowId)).toEqual([
      { step_id: h.write.stepId, attempt: 1, state: 'completed', error_code: 'outcome_uncertain', resolution: 'happened', resolved_by: 'verify:op:orders.get_note' },
      { step_id: `${h.write.stepId}-verify`, attempt: 1, state: 'completed', error_code: null, resolution: null, resolved_by: null },
      { step_id: h.plan.steps[1]!.stepId, attempt: 1, state: 'completed', error_code: null, resolution: null, resolved_by: null },
    ]);
    // The read went through the step gate as itself: a read, marked as a verification, of the declared operation.
    const asked = h.pdp.calls.map((c) => c.input as { step: { tool_adapter: string; side_effect: boolean }; verification?: boolean; operation?: { id: string } });
    expect(asked.map((i) => [i.step.tool_adapter, i.step.side_effect, i.verification ?? false, i.operation?.id])).toEqual([
      ['op:orders.add_note', true, false, 'orders.add_note'],
      ['op:orders.get_note', false, true, 'orders.get_note'],
      ['op:status.ping', false, false, 'status.ping'],
    ]);
    // And it is in the audit trail, before the write is recorded as completed.
    const events = queryAll<{ step_id: string; action: string; event_type: string }>(
      'SELECT step_id, action, event_type FROM audit_events WHERE workflow_id = ? AND step_id IS NOT NULL ORDER BY rowid', [h.workflowId]);
    expect(events.slice(0, 3).map((e) => [e.step_id, e.action, e.event_type])).toEqual([
      [h.write.stepId, 'call', 'step_started'], [`${h.write.stepId}-verify`, 'verify', 'step_completed'], [h.write.stepId, 'call', 'step_completed']]);
  });

  it('stays held when the read says the write is not there: a write still on its way would look the same', async () => {
    const h = await harness();
    nextWrite = 'drop';
    const held = await h.engine.startWorkflow(h.workflowId, h.plan);
    expect(held).toMatchObject({ status: 'paused', currentStepId: h.write.stepId, completedSteps: [] });
    expect(held.error).toMatch(/^outcome_uncertain: /);
    expect(held.error).toContain('op:orders.get_note was asked and did not confirm it (it did not confirm the write)');
    expect(seen).toEqual(['POST /orders/7/notes', `GET /orders/7/notes/${h.ref}`]);
    expect(attempts(h.workflowId).map((a) => [a.step_id === h.write.stepId ? 'write' : 'verify', a.state, a.resolution])).toEqual([['write', 'uncertain', null], ['verify', 'failed', null]]);

    // The write arrives late. Resuming asks again, does not send the write again, and now goes on.
    notes.add(`7/${h.ref}`);
    seen.length = 0;
    const resumed = await h.engine.resumeWorkflow(h.workflowId, h.plan);
    expect(seen).toEqual([`GET /orders/7/notes/${h.ref}`, 'GET /ping']);
    expect(resumed.status).toBe('completed');
    expect(attempts(h.workflowId).filter((a) => a.step_id === h.write.stepId)).toEqual([
      { step_id: h.write.stepId, attempt: 1, state: 'completed', error_code: 'outcome_uncertain', resolution: 'happened', resolved_by: 'verify:op:orders.get_note' },
    ]);
  });

  it('stays held when the read itself fails, and a person can still say what happened', async () => {
    const h = await harness();
    nextWrite = 'apply_then_drop';
    readsDown = true;
    const held = await h.engine.startWorkflow(h.workflowId, h.plan);
    expect(held.status).toBe('paused');
    expect(held.error).toContain('op:orders.get_note was asked and did not confirm it');
    readsDown = false;
    const resolved = await h.engine.resolveUncertainStep(h.workflowId, h.plan, { happened: true, resolvedBy: 'bob', note: 'seen in the provider console' });
    expect(resolved.status).toBe('completed');
    expect(attempts(h.workflowId).find((a) => a.step_id === h.write.stepId)).toMatchObject({ state: 'completed', resolution: 'happened', resolved_by: 'bob' });
    expect(seen.filter((r) => r.startsWith('POST'))).toHaveLength(1);
  });

  it('stays held, with nothing asked, when the policy does not allow the read', async () => {
    const pdp = stubPdp((_path, input) => ((input as { verification?: boolean }).verification
      ? { outcome: 'DENY', policyId: 'aegis.step', ruleId: 'step-deny-operation-not-enabled', reason: 'not enabled for this tenant' }
      : { outcome: 'ALLOW', policyId: 'aegis.step', ruleId: 'step-allow' }));
    const h = await harness('op:orders.add_note', pdp);
    nextWrite = 'apply_then_drop';
    const held = await h.engine.startWorkflow(h.workflowId, h.plan);
    expect(held.status).toBe('paused');
    expect(held.error).toContain('op:orders.get_note was asked and did not confirm it (policy_denied)');
    expect(seen).toEqual(['POST /orders/7/notes']);
    expect(attempts(h.workflowId).map((a) => [a.state, a.error_code])).toEqual([['uncertain', 'outcome_uncertain'], ['refused', 'policy_denied']]);
  });

  it('is held as before when its operation declares no such read', async () => {
    const h = await harness('op:orders.close');
    nextWrite = 'apply_then_drop';
    const held = await h.engine.startWorkflow(h.workflowId, h.plan);
    expect(held.status).toBe('paused');
    expect(held.error).not.toContain('was asked');
    expect(seen).toEqual(['POST /orders/7/notes']);
  });

  it('is not asked about while the earlier attempt may still be running somewhere else', async () => {
    const h = await harness();
    execute(
      "INSERT INTO step_attempts (attempt_id, workflow_id, step_id, operation_id, attempt, writes, state, started_at) VALUES (?, ?, ?, 'op', 1, 1, 'running', ?)",
      [randomUUID(), h.workflowId, h.write.stepId, new Date().toISOString()]);
    const held = await h.engine.startWorkflow(h.workflowId, h.plan);
    expect(held.status).toBe('paused');
    expect(seen).toEqual([]);
  });
});

describe('an engine that stopped in the middle of a step', () => {
  // The state a stopped engine leaves behind is written here as the engine writes it: the workflow running at
  // the step, and the step's attempt open. No engine is killed in this test.
  const interrupt = (h: { workflowId: string }, step: PlanStep, state: 'running' | 'completed' = 'running') => {
    execute("UPDATE workflows SET status = 'running', current_step_id = ? WHERE workflow_id = ?", [step.stepId, h.workflowId]);
    execute(
      "INSERT INTO step_attempts (attempt_id, workflow_id, step_id, operation_id, attempt, writes, state, started_at) VALUES (?, ?, ?, 'op', 1, ?, ?, ?)",
      [randomUUID(), h.workflowId, step.stepId, step.sideEffect ? 1 : 0, state, new Date().toISOString()]);
  };
  const restart = async (h: { gate: Awaited<ReturnType<typeof harness>>['gate'] }) => {
    const engine = new WorkflowEngine();
    await engine.initialize();
    engine.setStepExecutor(h.gate);
    return engine;
  };

  it('at a write: the workflow is held, not failed, and after a restart the declared read settles it without a second send', async () => {
    const h = await harness();
    interrupt(h, h.write);
    notes.add(`7/${h.ref}`); // the provider had taken the write
    const engine = await restart(h);

    const held = (await engine.getWorkflow(h.workflowId))!;
    expect(held).toMatchObject({ status: 'paused', currentStepId: h.write.stepId, completedSteps: [] });
    expect(held.error).toBe('outcome_uncertain: the engine stopped while attempt 1 at this step was being sent; the step writes, so it was not sent again');
    expect(listHeldWorkflows().map((w) => w.workflowId)).toContain(h.workflowId);
    expect(attempts(h.workflowId)).toMatchObject([{ step_id: h.write.stepId, state: 'uncertain', error_code: 'outcome_uncertain' }]);
    expect(seen).toEqual([]);

    const resumed = await engine.resumeWorkflow(h.workflowId, h.plan);
    expect(resumed.status).toBe('completed');
    expect(seen).toEqual([`GET /orders/7/notes/${h.ref}`, 'GET /ping']);
    expect(attempts(h.workflowId).find((a) => a.step_id === h.write.stepId)).toMatchObject({ state: 'completed', resolution: 'happened', resolved_by: 'verify:op:orders.get_note' });
  });

  it('at a write the provider never took: held, the read does not confirm it, and a person says it did not happen', async () => {
    const h = await harness();
    interrupt(h, h.write);
    const engine = await restart(h);
    const resumed = await engine.resumeWorkflow(h.workflowId, h.plan);
    expect(resumed.status).toBe('paused');
    expect(seen).toEqual([`GET /orders/7/notes/${h.ref}`]);
    const resolved = await engine.resolveUncertainStep(h.workflowId, h.plan, { happened: false, resolvedBy: 'bob', note: 'not in the order history' });
    expect(resolved).toMatchObject({ status: 'failed', failedSteps: [h.write.stepId] });
    expect(seen.filter((r) => r.startsWith('POST'))).toEqual([]);
  });

  it('at a read: failed as before, and the attempt is closed', async () => {
    const h = await harness();
    interrupt(h, h.plan.steps[1]!);
    const engine = await restart(h);
    expect(await engine.getWorkflow(h.workflowId)).toMatchObject({ status: 'failed', error: 'Interrupted by system restart' });
    expect(attempts(h.workflowId)).toMatchObject([{ state: 'failed', error_code: 'interrupted' }]);
  });

  it('between steps, with nothing in flight: failed as before', async () => {
    const h = await harness();
    execute("UPDATE workflows SET status = 'running', updated_at = ? WHERE workflow_id = ?", [new Date(Date.now() - 120_000).toISOString(), h.workflowId]);
    const engine = await restart(h);
    expect(await engine.getWorkflow(h.workflowId)).toMatchObject({ status: 'failed', error: 'Interrupted by system restart' });
  });

  it('a run claimed a moment ago with no attempt yet may be another engine about to send: left alone, and failed only once it has been silent', async () => {
    // Between the claim of a run and its first attempt there is no attempt to show. Until this change an engine
    // that started in that instant (any `aegis` command starts one) called the run interrupted and failed it,
    // while the engine that had claimed it went on to send its steps.
    const h = await harness();
    execute("UPDATE workflows SET status = 'running', updated_at = ? WHERE workflow_id = ?", [new Date().toISOString(), h.workflowId]);
    const engine = new WorkflowEngine();
    engine.setAttemptTiming({ staleMs: 150 });
    await engine.initialize();
    expect((await engine.getWorkflow(h.workflowId))!.status).toBe('running');
    for (let i = 0; i < 100 && (await engine.getWorkflow(h.workflowId))!.status === 'running'; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await engine.getWorkflow(h.workflowId)).toMatchObject({ status: 'failed', error: 'Interrupted by system restart' });
  });

  it('after a write\'s answer was written down and before the workflow recorded it: held, and "it happened" is the one resolution', async () => {
    const h = await harness();
    interrupt(h, h.write, 'completed');
    const engine = await restart(h);
    const held = (await engine.getWorkflow(h.workflowId))!;
    expect(held).toMatchObject({ status: 'paused', currentStepId: h.write.stepId });
    expect(held.error).toBe('outcome_uncertain: attempt 1 at this step completed and the engine stopped before the workflow recorded it');
    // Resuming sends nothing and asks nothing: what happened is on record, the workflow just has not been told.
    expect((await engine.resumeWorkflow(h.workflowId, h.plan)).status).toBe('paused');
    expect(seen).toEqual([]);
    await expect(engine.resolveUncertainStep(h.workflowId, h.plan, { happened: false, resolvedBy: 'bob', note: 'no' })).rejects.toThrow(NOT_HELD_UNCERTAIN);
    const resolved = await engine.resolveUncertainStep(h.workflowId, h.plan, { happened: true, resolvedBy: 'bob', note: 'the attempt says so' });
    expect(resolved.status).toBe('completed');
    expect(seen).toEqual(['GET /ping']);
  });
});

describe('the step gate and a verification', () => {
  it('lets through only the read the write\'s declaration gives for a step of the stored plan', async () => {
    const h = await harness();
    const verify = verifyStepFor(h.write)!;
    const ran = await h.gate(verify, h.context);
    expect(ran.status).toBe('failed'); // it ran: the note is not there
    expect(ran.errorCode).toBeUndefined();
    expect(seen).toEqual([`GET /orders/7/notes/${h.ref}`]);
    seen.length = 0;

    const cases: Array<[string, PlanStep]> = [
      ['another order', { ...verify, parameters: { ...verify.parameters, orderId: 8 } }],
      ['another operation', { ...verify, toolAdapter: 'op:status.ping', parameters: {} }],
      ['a write', { ...verify, toolAdapter: 'op:orders.close', parameters: { orderId: 7, ref: h.ref } }],
      ['the bare http adapter', { ...verify, toolAdapter: 'http', parameters: { url: `${origin()}/orders/7/notes/${h.ref}`, method: 'GET' } }],
      ['another action', { ...verify, action: 'call' }],
      ['a step that is not in the plan', { ...verify, stepId: `${generateStepId()}-verify` }],
      ['a read, which declares none', { ...verify, stepId: `${h.plan.steps[1]!.stepId}-verify` }],
    ];
    for (const [name, step] of cases) {
      const refused = await h.gate(step, h.context);
      expect(refused, name).toMatchObject({ status: 'failed', errorCode: 'plan_mismatch' });
    }
    expect(seen).toEqual([]);
  });

  it('holds it for the approval the plan calls for', async () => {
    const h = await harness();
    execute('UPDATE plans SET approval_required = 1 WHERE plan_id = ?', [h.plan.planId]);
    const refused = await h.gate(verifyStepFor(h.write)!, h.context);
    expect(refused).toMatchObject({ status: 'failed', errorCode: 'approval_required' });
    expect(seen).toEqual([]);
  });
});
