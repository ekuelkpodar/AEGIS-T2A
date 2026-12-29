/**
 * Enterprise M3: named operations. A step calls `op:<id>` and supplies only the
 * declared parameters; the host, method and path are the installation's.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { resetConfig } from '../../src/core/config.js';
import { computePlanChecksum } from '../../src/core/crypto.js';
import { closeDatabase, execute, runMigrations } from '../../src/core/database.js';
import { generateIntentId, generatePlanId, generateStepId } from '../../src/core/ids.js';
import type { PlanManifest, PlanStep } from '../../src/core/types.js';
import { authorizedStepExecutor } from '../../src/executor/authorized-step.js';
import { Executor } from '../../src/executor/index.js';
import { isGenericWrite, manifestFor, operationFor, parameterProblem, stepWrites } from '../../src/executor/manifests.js';
import { REDACTED_CREDENTIAL, buildNamedRequest, listNamedOperations, namedOperation, operationDigest, parseNamedOperations, readConnectorSecret, setNamedOperations } from '../../src/executor/named-operations.js';
import { WorkflowEngine } from '../../src/workflow/index.js';
import { logger as rootLogger } from '../../src/core/logger.js';
import pino from 'pino';
import { adapterWarning, namedOperationsPrompt } from '../../src/planner/index.js';
import { stubPdp } from '../helpers/stub-pdp.js';
import { closedPort } from '../helpers/fake-opa.js';
import { OpaPdp } from '../../src/core/pdp.js';
import { spawn, spawnSync, type ChildProcess } from 'child_process';

const dbPath = join(tmpdir(), `aegis-named-ops-${randomUUID()}.db`);
const opsPath = join(tmpdir(), `aegis-named-ops-${randomUUID()}.json`);
const secretsDir = mkdtempSync(join(tmpdir(), 'aegis-connector-secrets-'));
// Synthetic values, made up for this run.
const SECRET = `synthetic-${randomUUID()}`;
const API_KEY = `synthetic-key-${randomUUID()}`;
let server: Server;
let port = 0;
const seen: Array<{ method: string; url: string; body: string; contentType: string | undefined }> = [];
const credentials: Array<{ url: string; authorization: string | undefined; apiKey: string | undefined }> = [];

beforeAll(async () => {
  process.env['DATABASE_PATH'] = dbPath;
  process.env['SANDBOX_ALLOW_LOCALHOST'] = 'true';
  resetConfig();
  runMigrations();
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', body, contentType: req.headers['content-type'] });
      const path = (req.url ?? '').split('?')[0]!;
      credentials.push({ url: path, authorization: req.headers['authorization'], apiKey: req.headers['x-api-key'] as string | undefined });
      if (path === '/orders/666/notes') { req.socket.destroy(); return; } // takes the request, then drops the connection
      if (path === '/echo' || path === '/echo-fail') {
        // An endpoint that sends the caller's credential back, in a header and in the body.
        const sent = String(req.headers['authorization'] ?? req.headers['x-api-key'] ?? '');
        res.writeHead(path === '/echo' ? 200 : 401, { 'content-type': 'application/json', 'x-seen-credential': sent });
        res.end(JSON.stringify({ ok: true, youSent: sent, nested: [{ [sent]: `token=${sent};` }] }));
        return;
      }
      res.writeHead(path === '/down' ? 503 : 200, { 'content-type': path === '/text' ? 'text/plain' : 'application/json' });
      if (path === '/text') res.end('fine');
      else if (path === '/refunds') res.end(JSON.stringify({ result: { status: 'rejected', reason: 'card-4111-secret' } }));
      else res.end(JSON.stringify({ result: { status: 'accepted' }, ok: true }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  closeDatabase();
  for (const f of [dbPath, opsPath]) if (existsSync(f)) unlinkSync(f);
  rmSync(secretsDir, { recursive: true, force: true });
  for (const k of ['DATABASE_PATH', 'SANDBOX_ALLOW_LOCALHOST', 'AEGIS_CONNECTOR_OPERATIONS_FILE', 'AEGIS_CONNECTOR_SECRETS_DIR']) delete process.env[k];
  setNamedOperations([]);
  resetConfig();
});
afterEach(() => { seen.length = 0; credentials.length = 0; });

const declaration = () => ({
  operations: [
    {
      id: 'inventory.get_item', description: 'Read one inventory item', owner: 'supply', origin: `http://127.0.0.1:${port}`, method: 'GET', path: '/items/{itemId}', effect: 'read',
      dataClasses: ['inventory'],
      parameters: { itemId: { type: 'string', in: 'path', pattern: '[A-Za-z0-9 ./?#%-]{1,40}' }, fields: { type: 'string', in: 'query', required: false, enum: ['summary', 'full'] } },
    },
    {
      id: 'orders.add_note', description: 'Add a note to an order', owner: 'sales', origin: `http://127.0.0.1:${port}`, method: 'POST', path: '/orders/{orderId}/notes', effect: 'write',
      parameters: { orderId: { type: 'integer', in: 'path', minimum: 1 }, text: { type: 'string', in: 'body', maxLength: 20 }, urgent: { type: 'boolean', in: 'body', required: false } },
      success: { field: 'result.status', equals: 'accepted' },
    },
    {
      id: 'payments.refund', description: 'Refund a payment', owner: 'finance', origin: `http://127.0.0.1:${port}`, method: 'POST', path: '/refunds', effect: 'write',
      parameters: { amount: { type: 'number', in: 'body', minimum: 0.01, maximum: 500 } }, success: { field: 'result.status', equals: 'accepted' },
    },
    { id: 'status.text', description: 'A plain text answer', owner: 'ops', origin: `http://127.0.0.1:${port}`, method: 'GET', path: '/text', effect: 'read', success: { field: 'ok', equals: true } },
    { id: 'status.down', description: 'An endpoint that is down', owner: 'ops', origin: `http://127.0.0.1:${port}`, method: 'GET', path: '/down', effect: 'read' },
  ],
});

const stepOf = (toolAdapter: string, parameters: Record<string, unknown>, over: Partial<PlanStep> = {}): PlanStep => ({
  stepId: generateStepId(), planId: 'pln_t', sequenceNumber: 0, action: 'call', description: 'call', toolAdapter, parameters, sideEffect: false,
  dependencies: [], requiredCapabilities: [], idempotencyKey: 'k', estimatedCost: 1, estimatedDuration: 1, riskLevel: 'low', approvalRequired: false, timeout: 2000, ...over,
});
const context = { workflowId: 'wfl_t', planId: 'pln_t', intentId: 'int_t', variables: new Map(), stepOutputs: new Map() };

function store(step: PlanStep, tenantId: string | null = null): PlanManifest {
  const now = new Date().toISOString();
  const planId = generatePlanId();
  const intentId = generateIntentId();
  const plan: PlanManifest = {
    planId, intentId, version: 1, createdAt: now, updatedAt: now, steps: [{ ...step, planId }], totalEstimatedCost: 1, totalEstimatedDuration: 1,
    riskLevel: 'low', approvalRequired: false, checksum: '',
  };
  plan.checksum = computePlanChecksum(plan);
  execute(
    `INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, policy_status, confidence, created_at, updated_at, tenant_id)
     VALUES (?, 'user-1', 'test', '{}', 'low', 'internal', '{}', 'approved', 0.9, ?, ?, ?)`, [intentId, now, now, tenantId]);
  execute(
    `INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at)
     VALUES (?, ?, 1, ?, 1, 1, 'low', 0, ?, ?, ?)`, [planId, intentId, JSON.stringify(plan.steps), plan.checksum, now, now]);
  return plan;
}

async function executorWithFile(): Promise<Executor> {
  writeFileSync(opsPath, JSON.stringify(declaration()));
  process.env['AEGIS_CONNECTOR_OPERATIONS_FILE'] = opsPath;
  resetConfig();
  const executor = new Executor({ dlpEnabled: false });
  await executor.initialize();
  return executor;
}

describe('a declaration', () => {
  const one = (over: Record<string, unknown>) => ({ operations: [{ id: 'a.b', description: 'd', owner: 'o', origin: 'https://api.example.com', method: 'GET', path: '/x', effect: 'read', ...over }] });

  it('is accepted when well formed, with defaults filled in', () => {
    const [op] = parseNamedOperations(one({}));
    expect(op).toMatchObject({ id: 'a.b', dataClasses: [], providerIdempotency: false, timeoutMs: 30_000, parameters: {} });
    expect(parseNamedOperations({ operations: [] })).toEqual([]);
  });

  it.each([
    ['an origin with a path', { origin: 'https://api.example.com/v1' }, /origin must be scheme and host only/],
    ['an origin with credentials', { origin: 'https://user:pw@api.example.com' }, /origin must be scheme and host only/],
    ['plain http off loopback', { origin: 'http://api.example.com' }, /origin must be https/],
    ['an origin that is not a URL', { origin: 'api.example.com' }, /origin is not a URL/],
    ['a relative path', { path: 'x' }, /path must start with \//],
    ['a query in the path', { path: '/x?y=1' }, /path must not contain/],
    ['a dot-dot segment', { path: '/a/../b' }, /\. or \.\. segments/],
    ['a placeholder inside a segment', { path: '/items/v{n}' }, /whole segment/],
    ['a placeholder with no parameter', { path: '/items/{id}' }, /\{id\} has no parameter declared in: path/],
    ['a path parameter the path does not use', { parameters: { id: { type: 'string', in: 'path' } } }, /the path has no \{id\}/],
    ['an optional path parameter', { path: '/i/{id}', parameters: { id: { type: 'string', in: 'path', required: false } } }, /always required/],
    ['a read that is not GET or HEAD', { method: 'DELETE' }, /effect read must use GET or HEAD/],
    ['a body on a GET', { parameters: { q: { type: 'string', in: 'body' } } }, /GET carries no body/],
    ['a pattern on a number', { parameters: { n: { type: 'number', in: 'query', pattern: '1' } } }, /pattern and enum are for strings/],
    ['a pattern that is not a regular expression', { parameters: { n: { type: 'string', in: 'query', pattern: '(' } } }, /not a regular expression/],
    ['an id that is not dotted', { id: 'single' }, /dotted lower-case identifiers/],
    ['a key that is not known', { followRedirects: true }, /unrecognized key\(s\) followRedirects/],
    // `headers` is a known key since fixed headers were added; a credential in it is refused all the same.
    ['a fixed header that carries a credential', { headers: { authorization: 'x' } }, /headers must not set authorization/],
    ['a method that is not known', { method: 'TRACE' }, /operations\.0\.method/],
    ['a success condition with both tests', { success: { field: 'result', equals: 'ok', notEmpty: true } }, /exactly one of equals and notEmpty/],
    ['a success condition with neither test', { success: { field: 'result' } }, /exactly one of equals and notEmpty/],
    ['a success condition that asks for an empty list', { success: { field: 'result', notEmpty: false } }, /operations\.0\.success/],
  ])('is refused for %s', (_name, over, message) => {
    expect(() => parseNamedOperations(one(over))).toThrow(message);
  });

  it('the documented example is a valid declaration', () => {
    const example = JSON.parse(readFileSync(join(__dirname, '../../docs/enterprise/samples/connector-operations.example.json'), 'utf8')) as unknown;
    expect(parseNamedOperations(example).map((o) => [o.id, o.effect])).toEqual([['inventory.get_item', 'read'], ['orders.add_note', 'write'], ['orders.get_note', 'read']]);
  });

  it('is refused when an id is declared twice, or the file is not the declared shape', () => {
    const op = one({}).operations[0]!;
    expect(() => parseNamedOperations({ operations: [op, op] })).toThrow('Connector operation a.b is declared twice');
    expect(() => parseNamedOperations([op])).toThrow(/not valid at \(root\)/);
  });
});

describe('the request a step makes', () => {
  it('goes to the declared origin, method and path; values fill one path segment, the query or the body and cannot reach anything else', () => {
    const ops = parseNamedOperations(declaration());
    const get = ops[0]!;
    const base = `http://127.0.0.1:${port}`;
    expect(buildNamedRequest(get, { itemId: 'A-17' })).toEqual({ url: `${base}/items/A-17`, method: 'GET', body: undefined });
    expect(buildNamedRequest(get, { itemId: 'A-17', fields: 'full' }).url).toBe(`${base}/items/A-17?fields=full`);
    // Values that try to climb out of the segment, add a query, or name another host stay one encoded segment.
    for (const [value, encoded] of [['../admin', '..%2Fadmin'], ['a/b', 'a%2Fb'], ['x?y=1#z', 'x%3Fy%3D1%23z'], ['%2e%2e', '%252e%252e'], ['a b', 'a%20b']] as const) {
      expect(buildNamedRequest(get, { itemId: value }).url, value).toBe(`${base}/items/${encoded}`);
    }
    const post = ops[1]!;
    expect(buildNamedRequest(post, { orderId: 42, text: 'call back', urgent: true })).toEqual({ url: `${base}/orders/42/notes`, method: 'POST', body: '{"text":"call back","urgent":true}' });
  });
});

describe('in the executor, declared in a file', () => {
  it('loads the file, and each operation has a manifest that is not generic', async () => {
    await executorWithFile();
    expect(listNamedOperations().map((o) => o.id)).toEqual(['inventory.get_item', 'orders.add_note', 'payments.refund', 'status.text', 'status.down']);
    const manifest = manifestFor('op:orders.add_note')!;
    expect([manifest.id, manifest.generic, manifest.maturity, manifest.owner, manifest.contractTests]).toEqual(['op:orders.add_note', false, 'planned', 'sales', []]);
    expect(manifest.allowedDestinations).toBe(`POST http://127.0.0.1:${port}/orders/{orderId}/notes, and only if the egress guard also allows that host`);
    expect(operationFor('op:orders.add_note', {})).toMatchObject({ operationId: 'orders.add_note', effect: 'write' });
    expect(operationFor('op:inventory.get_item', {})?.effect).toBe('read');
    expect(isGenericWrite('op:orders.add_note', { orderId: 1, text: 'x' })).toBe(false);
    expect(isGenericWrite('http:request', { url: 'https://example.com', method: 'POST' })).toBe(true); // the bare adapter still is
    // Whole names only: nothing falls back to a shared `op` manifest or handler.
    expect(manifestFor('op:orders')).toBeUndefined();
    expect(manifestFor('op:orders.add_note:extra')).toBeUndefined();
  });

  it('an operation is a write by its declaration, whatever the plan labels the step', async () => {
    await executorWithFile();
    expect(stepWrites(stepOf('op:orders.add_note', { orderId: 1, text: 'x' }, { sideEffect: false }))).toBe(true);
    expect(stepWrites(stepOf('op:inventory.get_item', { itemId: 'A-17' }, { sideEffect: false }))).toBe(false);
    expect(stepWrites(stepOf('op:inventory.get_item', { itemId: 'A-17' }, { sideEffect: true }))).toBe(true); // the plan may only add caution
    expect(stepWrites(stepOf('op:nothing.declared', {}, { sideEffect: false }))).toBe(false);
    // Until this change a lost answer on a write the plan had labelled a read was an ordinary failure:
    // the workflow failed and earlier steps were undone, though the write may have gone through.
    const lost = await (await executorWithFile()).executeStep(stepOf('op:orders.add_note', { orderId: 666, text: 'call back' }, { sideEffect: false }), context);
    expect(lost).toMatchObject({ status: 'failed', errorCode: 'outcome_uncertain' });
  });

  it('runs a read and a write against the declared endpoint and nothing else', async () => {
    const executor = await executorWithFile();
    const read = await executor.executeStep(stepOf('op:inventory.get_item', { itemId: 'A-17', fields: 'summary' }), context);
    expect(read).toMatchObject({ status: 'completed', outputs: { status: 200, operation: 'inventory.get_item', body: { ok: true } } });
    const write = await executor.executeStep(stepOf('op:orders.add_note', { orderId: 42, text: 'call back' }), context);
    expect(write.status).toBe('completed');
    expect(seen).toEqual([
      { method: 'GET', url: '/items/A-17?fields=summary', body: '', contentType: undefined },
      { method: 'POST', url: '/orders/42/notes', body: '{"text":"call back"}', contentType: 'application/json' },
    ]);
    // An attempt to leave the segment arrives as one segment of the declared path.
    const climb = await executor.executeStep(stepOf('op:inventory.get_item', { itemId: '../orders/1/notes?x#y' }), context);
    expect(climb.status).toBe('completed');
    expect(seen[2]).toMatchObject({ method: 'GET', url: '/items/..%2Forders%2F1%2Fnotes%3Fx%23y' });
  });

  it('a write whose answer is lost after the request was taken is an unknown outcome, not a known failure', async () => {
    const executor = await executorWithFile();
    const lost = await executor.executeStep(stepOf('op:orders.add_note', { orderId: 666, text: 'call back' }, { sideEffect: true }), context);
    expect(seen.map((r) => `${r.method} ${r.url}`)).toEqual(['POST /orders/666/notes']);
    expect(lost).toMatchObject({ status: 'failed', errorCode: 'outcome_uncertain' });
    expect(lost.error).toMatch(/^outcome_uncertain: /);
    // An answer that arrived and says no is a known failure.
    const refused = await executor.executeStep(stepOf('op:payments.refund', { amount: 5 }, { sideEffect: true }), context);
    expect(refused.status).toBe('failed');
    expect(refused.errorCode).toBeUndefined();
  });

  it('refuses parameters the operation does not declare, before anything is sent, without repeating values', async () => {
    const executor = await executorWithFile();
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['op:inventory.get_item', { itemId: 'A-17', url: 'https://evil.example/x' }, 'inventory.get_item: unrecognized parameter(s): url'],
      ['op:inventory.get_item', { itemId: 'A-17', method: 'DELETE', headers: { authorization: 'Bearer hunter2' } }, 'inventory.get_item: unrecognized parameter(s): method, headers'],
      ['op:inventory.get_item', {}, 'inventory.get_item: itemId: '],
      ['op:inventory.get_item', { itemId: '..' }, 'inventory.get_item: itemId: is not a usable path segment'],
      ['op:inventory.get_item', { itemId: 'drop;table' }, 'inventory.get_item: itemId: does not match the declared pattern'],
      ['op:inventory.get_item', { itemId: 'A-17', fields: 'everything' }, 'inventory.get_item: fields: is not one of the declared values'],
      ['op:orders.add_note', { orderId: '42', text: 'x' }, 'orders.add_note: orderId: '],
      ['op:orders.add_note', { orderId: 0, text: 'x' }, 'orders.add_note: orderId: '],
      ['op:orders.add_note', { orderId: 1, text: 'x'.repeat(21) }, 'orders.add_note: text: '],
      ['op:payments.refund', { amount: 501 }, 'payments.refund: amount: '],
    ];
    for (const [adapter, parameters, problem] of cases) {
      const result = await executor.executeStep(stepOf(adapter, parameters), context);
      expect(result, problem).toMatchObject({ status: 'failed', errorCode: 'invalid_parameters', outputs: {}, costIncurred: 0 });
      expect(result.error, problem).toContain(problem);
      expect(result.error).not.toMatch(/hunter2|evil\.example|drop;table/);
    }
    expect(seen).toEqual([]);
  });

  it('an operation that is not declared has no handler', async () => {
    const executor = await executorWithFile();
    for (const adapter of ['op:inventory.delete_item', 'op:', 'op:inventory']) {
      const result = await executor.executeStep(stepOf(adapter, { itemId: 'A-17' }), context);
      expect(result, adapter).toMatchObject({ status: 'failed', errorCode: 'capability_unavailable' });
    }
    expect(seen).toEqual([]);
  });

  it('a 2xx answer that does not show the declared success value is a failed step, and what it said is not repeated', async () => {
    const executor = await executorWithFile();
    const refused = await executor.executeStep(stepOf('op:payments.refund', { amount: 20 }), context);
    expect(refused).toMatchObject({ status: 'failed', outputs: {}, costIncurred: 0 });
    expect(refused.error).toContain('application_error: payments.refund was answered with HTTP 200, but result.status in its answer is not the declared success value');
    expect(refused.error).not.toMatch(/rejected|4111/);
    const text = await executor.executeStep(stepOf('op:status.text', {}), context);
    expect(text.error).toContain('application_error: status.text'); // not JSON, so the field is not there
    const down = await executor.executeStep(stepOf('op:status.down', {}), context);
    expect(down.error).toContain('http_status_503: status.down');
    expect(seen.map((r) => r.url)).toEqual(['/refunds', '/text', '/down']); // each was asked once; none was retried
  });

  it('the destination must also pass the egress guard', async () => {
    const executor = await executorWithFile();
    process.env['SANDBOX_ALLOW_LOCALHOST'] = 'false';
    resetConfig();
    try {
      const result = await executor.executeStep(stepOf('op:inventory.get_item', { itemId: 'A-17' }), context);
      expect(result.status).toBe('failed');
      expect(seen).toEqual([]);
    } finally { process.env['SANDBOX_ALLOW_LOCALHOST'] = 'true'; resetConfig(); }
  });

  it('a declaration that cannot be read or is not valid stops the executor from starting; with none configured there are no operations', async () => {
    process.env['AEGIS_CONNECTOR_OPERATIONS_FILE'] = join(tmpdir(), `missing-${randomUUID()}.json`);
    resetConfig();
    await expect(new Executor({ dlpEnabled: false }).initialize()).rejects.toThrow(/Connector operations file cannot be read/);
    writeFileSync(opsPath, '{ not json');
    process.env['AEGIS_CONNECTOR_OPERATIONS_FILE'] = opsPath;
    resetConfig();
    await expect(new Executor({ dlpEnabled: false }).initialize()).rejects.toThrow(/is not JSON/);
    writeFileSync(opsPath, JSON.stringify({ operations: [{ ...declaration().operations[0], origin: 'http://internal.example' }] }));
    await expect(new Executor({ dlpEnabled: false }).initialize()).rejects.toThrow('Connector operation inventory.get_item: origin must be https (http only on loopback)');

    delete process.env['AEGIS_CONNECTOR_OPERATIONS_FILE'];
    resetConfig();
    await new Executor({ dlpEnabled: false }).initialize();
    expect(listNamedOperations()).toEqual([]);
    expect(namedOperationsPrompt()).toBe('');
  });
});

describe('at the step gate and in the planner', () => {
  it('the policy is told a named write is a write, and not a generic one', async () => {
    await executorWithFile();
    const asked = async (toolAdapter: string, parameters: Record<string, unknown>) => {
      const plan = store(stepOf(toolAdapter, parameters)); // the plan labels every one of these a read
      const pdp = stubPdp(() => ({ outcome: 'ALLOW', policyId: 'aegis.step' }));
      await authorizedStepExecutor(async (s) => ({ stepId: s.stepId, status: 'completed', outputs: {}, durationMs: 1, costIncurred: 0 }), pdp)(
        plan.steps[0]!, { ...context, planId: plan.planId, intentId: plan.intentId });
      const { tool_adapter, side_effect, generic_write } = pdp.calls[0]!.input.step;
      return [tool_adapter, side_effect, generic_write];
    };
    expect(await asked('op:orders.add_note', { orderId: 1, text: 'x' })).toEqual(['op:orders.add_note', true, false]);
    expect(await asked('op:inventory.get_item', { itemId: 'A-17' })).toEqual(['op:inventory.get_item', false, false]);
    expect(await asked('http:request', { url: `http://127.0.0.1:${port}/orders/1/notes`, method: 'POST' })).toEqual(['http:request', true, true]);
  });

  it('the planner is told the operations by name and parameters, never their origin, and warns about one that is not declared', async () => {
    await executorWithFile();
    const prompt = namedOperationsPrompt();
    expect(prompt).toContain('- op:inventory.get_item - Read one inventory item [read]. Parameters: itemId (string), fields (string, optional: summary | full). No other parameters.');
    expect(prompt).toContain('- op:orders.add_note - Add a note to an order [write]. Parameters: orderId (integer), text (string), urgent (boolean, optional). No other parameters.');
    expect(prompt).toContain('- op:status.down - An endpoint that is down [read]. Parameters: none. No other parameters.');
    expect(prompt).not.toContain('127.0.0.1');
    // A tenant's planner is told only of what that tenant has enabled.
    expect(namedOperationsPrompt('tenant-prompt')).toBe('');
    execute(`INSERT INTO tenant_policy (tenant_id, version, release_freeze, enabled_operations, updated_at, updated_by) VALUES ('tenant-prompt', 1, 0, '["inventory.get_item"]', ?, 'test')`, [new Date().toISOString()]);
    expect(namedOperationsPrompt('tenant-prompt')).toContain('- op:inventory.get_item - ');
    expect(namedOperationsPrompt('tenant-prompt')).not.toMatch(/orders\.add_note|status\.down/);
    expect(adapterWarning('op:orders.add_note')).toBeNull();
    expect(adapterWarning('op:orders.cancel')).toBe('no operation named op:orders.cancel is declared by this installation; the step will fail with capability_unavailable');
    expect(parameterProblem('op:orders.add_note', { orderId: 1 })).toMatch(/^orders\.add_note: text: /);
  });
});

describe('an operation that authenticates (ADR 0002)', () => {
  const base = () => `http://127.0.0.1:${port}`;
  const credentialed = () => ({
    operations: [
      { id: 'vault.echo', description: 'Echo', owner: 'ops', origin: base(), method: 'GET', path: '/echo', effect: 'read', credential: { secret: 'orders_api_token', scheme: 'Bearer' } },
      { id: 'vault.echo_fail', description: 'Echo, refused', owner: 'ops', origin: base(), method: 'GET', path: '/echo-fail', effect: 'read', credential: { secret: 'orders_api_token', scheme: 'Bearer' } },
      { id: 'vault.note', description: 'Write with a key', owner: 'ops', origin: base(), method: 'POST', path: '/orders/{orderId}/notes', effect: 'write',
        parameters: { orderId: { type: 'integer', in: 'path' }, text: { type: 'string', in: 'body' } }, credential: { secret: 'partner_key', header: 'X-Api-Key' } },
      { id: 'vault.person', description: 'Read a person record', owner: 'hr', origin: base(), method: 'GET', path: '/items/{itemId}', effect: 'read', dataClasses: ['hr', 'pii'],
        parameters: { itemId: { type: 'string', in: 'path' } } },
      { id: 'vault.open', description: 'No credential', owner: 'ops', origin: base(), method: 'GET', path: '/items/{itemId}', effect: 'read', parameters: { itemId: { type: 'string', in: 'path' } } },
    ],
  });
  async function start(): Promise<Executor> {
    writeFileSync(join(secretsDir, 'orders_api_token'), `${SECRET}\n`);
    writeFileSync(join(secretsDir, 'partner_key'), API_KEY);
    writeFileSync(opsPath, JSON.stringify(credentialed()));
    process.env['AEGIS_CONNECTOR_OPERATIONS_FILE'] = opsPath;
    process.env['AEGIS_CONNECTOR_SECRETS_DIR'] = secretsDir;
    resetConfig();
    const executor = new Executor({ dlpEnabled: false });
    await executor.initialize();
    return executor;
  }
  const holds = (value: unknown) => { const text = JSON.stringify(value) ?? ''; return text.includes(SECRET) || text.includes(API_KEY); };

  it('a declaration names a secret and never holds a value', () => {
    const one = (credential: unknown) => ({ operations: [{ id: 'a.b', description: 'd', owner: 'o', origin: 'https://api.example.com', method: 'GET', path: '/x', effect: 'read', credential }] });
    expect(parseNamedOperations(one({ secret: 'orders_api_token' }))[0]!.credential).toEqual({ secret: 'orders_api_token', header: 'Authorization' });
    expect(() => parseNamedOperations(one({ secret: 'orders_api_token', value: 'abc' }))).toThrow(/unrecognized key\(s\) value/);
    expect(() => parseNamedOperations(one({ secret: '../../etc/passwd' }))).toThrow(/lower-case name/);
    expect(() => parseNamedOperations(one({ secret: 'Orders Token' }))).toThrow(/lower-case name/);
    expect(() => parseNamedOperations(one({ secret: 'k', scheme: 'Bearer x' }))).toThrow(/operations\.0\.credential\.scheme/);
    for (const header of ['Host', 'content-length', 'Content-Type', 'Transfer-Encoding']) {
      expect(() => parseNamedOperations(one({ secret: 'k', header })), header).toThrow(/cannot carry a credential/);
    }
  });

  it('sends the secret in the declared header, to the declared endpoint only, and reads the file again on each call', async () => {
    const executor = await start();
    expect((await executor.executeStep(stepOf('op:vault.echo', {}), context)).status).toBe('completed');
    expect((await executor.executeStep(stepOf('op:vault.note', { orderId: 7, text: 'hello' }), context)).status).toBe('completed');
    expect((await executor.executeStep(stepOf('op:vault.open', { itemId: 'A-1' }), context)).status).toBe('completed');
    expect(credentials).toEqual([
      { url: '/echo', authorization: `Bearer ${SECRET}`, apiKey: undefined },
      { url: '/orders/7/notes', authorization: undefined, apiKey: API_KEY },
      { url: '/items/A-1', authorization: undefined, apiKey: undefined }, // an operation with no credential sends none
    ]);

    // Rotation: the next call uses what the file holds now, with no restart.
    const rotated = `synthetic-rotated-${randomUUID()}`;
    writeFileSync(join(secretsDir, 'orders_api_token'), rotated);
    await executor.executeStep(stepOf('op:vault.echo', {}), context);
    expect(credentials[3]!.authorization).toBe(`Bearer ${rotated}`);
  });

  it('the secret is not in the step result, even when the endpoint sends it back or refuses the call', async () => {
    const executor = await start();
    const echoed = await executor.executeStep(stepOf('op:vault.echo', {}), context);
    expect(echoed.status).toBe('completed');
    expect(holds(echoed)).toBe(false);
    expect(echoed.outputs).toMatchObject({
      headers: { 'x-seen-credential': `Bearer ${REDACTED_CREDENTIAL}` },
      body: { ok: true, youSent: `Bearer ${REDACTED_CREDENTIAL}`, nested: [{ [`Bearer ${REDACTED_CREDENTIAL}`]: `token=Bearer ${REDACTED_CREDENTIAL};` }] },
    });
    const refused = await executor.executeStep(stepOf('op:vault.echo_fail', {}), context);
    expect(refused).toMatchObject({ status: 'failed', outputs: {} });
    expect(refused.error).toContain('http_status_401: vault.echo_fail');
    expect(holds(refused)).toBe(false);
  });

  it('a step cannot supply or redirect the credential', async () => {
    const executor = await start();
    for (const parameters of [{ headers: { Authorization: 'Bearer mine' } }, { secret: 'partner_key' }, { credential: 'x' }, { url: 'https://evil.example/' }]) {
      const result = await executor.executeStep(stepOf('op:vault.echo', parameters), context);
      expect(result, JSON.stringify(Object.keys(parameters))).toMatchObject({ status: 'failed', errorCode: 'invalid_parameters' });
    }
    expect(credentials).toEqual([]);
  });

  it('the manifest, the planner prompt and the policy request name the secret at most; none holds its value', async () => {
    await start();
    const manifest = manifestFor('op:vault.note')!;
    expect(manifest.credential).toEqual({ secret: 'partner_key', header: 'X-Api-Key' });
    expect(holds(manifest)).toBe(false);
    expect(namedOperationsPrompt()).not.toMatch(/partner_key|orders_api_token|X-Api-Key|Bearer/);
    expect(holds(namedOperationsPrompt())).toBe(false);

    const plan = store(stepOf('op:vault.note', { orderId: 7, text: 'hello' }));
    const pdp = stubPdp(() => ({ outcome: 'ALLOW', policyId: 'aegis.step' }));
    await authorizedStepExecutor(async (s) => ({ stepId: s.stepId, status: 'completed', outputs: {}, durationMs: 1, costIncurred: 0 }), pdp)(
      plan.steps[0]!, { ...context, planId: plan.planId, intentId: plan.intentId });
    expect(holds(pdp.calls)).toBe(false);
  });

  it('after a whole workflow through the gate, the engine and the audit ledger, the secret is nowhere in the database files', async () => {
    const executor = await start();
    const plan = store(stepOf('op:vault.echo', {}));
    const engine = new WorkflowEngine();
    await engine.initialize();
    engine.setStepExecutor(authorizedStepExecutor((s, c) => executor.executeStep(s, c), stubPdp(() => ({ outcome: 'ALLOW', policyId: 'aegis.step', ruleId: 'step-allow-read' }))));
    const workflow = await engine.createWorkflow(plan);
    const done = await engine.startWorkflow(workflow.workflowId, plan);
    expect(done.status).toBe('completed');
    expect(credentials.map((c) => c.authorization)).toEqual([`Bearer ${SECRET}`]); // it was really sent
    expect(holds(done)).toBe(false);
    expect(holds(await engine.getWorkflow(workflow.workflowId))).toBe(false);

    // Every file of the database (main, write-ahead log, shared memory), byte for byte.
    const files = readdirSync(tmpdir()).filter((f) => f.startsWith(dbPath.slice(tmpdir().length + 1)));
    expect(files.length).toBeGreaterThan(0);
    let redactedAnswerStored = false;
    for (const file of files) {
      const bytes = readFileSync(join(tmpdir(), file));
      redactedAnswerStored ||= bytes.includes(Buffer.from(REDACTED_CREDENTIAL));
      expect(bytes.includes(Buffer.from(SECRET)), file).toBe(false);
    }
    // The answer itself was stored, with the credential taken out: the files searched are the ones that hold it.
    expect(redactedAnswerStored).toBe(true);
  });

  it('no log line written while it runs holds the secret', async () => {
    const executor = await start();
    // Every logger in the application writes its serialized lines to this one stream, before any formatting.
    const stream = (rootLogger as unknown as Record<symbol, { write: (line: string) => unknown }>)[pino.symbols.streamSym]!;
    const lines: string[] = [];
    const spy = vi.spyOn(stream, 'write').mockImplementation((line: string) => { lines.push(String(line)); return true; });
    try {
      await executor.executeStep(stepOf('op:vault.echo', {}), context);
      await executor.executeStep(stepOf('op:vault.echo_fail', {}), context);
      await executor.executeStep(stepOf('op:vault.note', { orderId: 7, text: 'hello' }), context);
    } finally { spy.mockRestore(); }
    expect(lines.length).toBeGreaterThan(0); // the steps did log, so the check looked at real lines
    expect(lines.some((l) => l.includes('vault.echo'))).toBe(true);
    expect(lines.join('').includes(SECRET) || lines.join('').includes(API_KEY)).toBe(false);
  });

  it('a secret that cannot be used stops the executor from starting, or the step from running, and the error names it without its content', async () => {
    await start();
    const startAgain = () => new Executor({ dlpEnabled: false }).initialize();

    writeFileSync(join(secretsDir, 'orders_api_token'), `first-${SECRET}\nsecond`);
    await expect(startAgain()).rejects.toThrow('Connector operation vault.echo: connector secret orders_api_token: the file holds a line break or control character');
    await startAgain().catch((e: Error) => expect(e.message.includes(SECRET)).toBe(false));
    writeFileSync(join(secretsDir, 'orders_api_token'), '  \n');
    await expect(startAgain()).rejects.toThrow('connector secret orders_api_token: the file is empty');
    writeFileSync(join(secretsDir, 'orders_api_token'), 'x'.repeat(9000));
    await expect(startAgain()).rejects.toThrow('connector secret orders_api_token: larger than 8192 bytes');
    unlinkSync(join(secretsDir, 'orders_api_token'));
    await expect(startAgain()).rejects.toThrow('connector secret orders_api_token: no readable file of that name in the secrets directory');
    delete process.env['AEGIS_CONNECTOR_SECRETS_DIR'];
    resetConfig();
    await expect(startAgain()).rejects.toThrow('connector secret orders_api_token: AEGIS_CONNECTOR_SECRETS_DIR is not set');
    expect(() => readConnectorSecret('../x')).toThrow(/AEGIS_CONNECTOR_SECRETS_DIR is not set|not a valid name/);

    // Removed after start-up: the step fails, nothing is sent without the credential.
    const executor = await start();
    unlinkSync(join(secretsDir, 'orders_api_token'));
    const result = await executor.executeStep(stepOf('op:vault.echo', {}), context);
    expect(result.status).toBe('failed');
    expect(result.error).toContain('connector secret orders_api_token: no readable file');
    expect(credentials).toEqual([]);
  });

  describe('what the policy is told, and decides', () => {
    const trust = (tenantId: string, ids: string[]) => execute(
      `INSERT INTO tenant_policy (tenant_id, version, release_freeze, max_cost_ceiling_minor, trusted_operations, updated_at, updated_by) VALUES (?, 1, 0, NULL, ?, ?, 'test')
       ON CONFLICT(tenant_id) DO UPDATE SET trusted_operations = excluded.trusted_operations`, [tenantId, JSON.stringify(ids), new Date().toISOString()]);
    // As an approved change stores it: the ids, and for each the digest of the declaration in force (after the executor has started).
    const digestsOf = (ids: string[]) => Object.fromEntries(ids.map((id) => [id, operationDigest(namedOperation(`op:${id}`)!)]));
    const enable = (tenantId: string, ids: string[], digests: Record<string, string> = digestsOf(ids)) => execute(
      `INSERT INTO tenant_policy (tenant_id, version, release_freeze, max_cost_ceiling_minor, enabled_operations, enabled_operation_digests, updated_at, updated_by) VALUES (?, 1, 0, NULL, ?, ?, ?, 'test')
       ON CONFLICT(tenant_id) DO UPDATE SET enabled_operations = excluded.enabled_operations, enabled_operation_digests = excluded.enabled_operation_digests`,
      [tenantId, JSON.stringify(ids), JSON.stringify(digests), new Date().toISOString()]);
    const NOTE = { orderId: 7, text: 'hello' };

    it('a named operation\'s declared facts and the tenant\'s trusted list go to the policy from stored state; other adapters carry neither', async () => {
      await start();
      trust('tenant-trusting', ['vault.note']);
      const asked = async (toolAdapter: string, parameters: Record<string, unknown>, tenantId: string | null) => {
        const plan = store(stepOf(toolAdapter, parameters), tenantId);
        const pdp = stubPdp(() => ({ outcome: 'ALLOW', policyId: 'aegis.step' }));
        await authorizedStepExecutor(async (s) => ({ stepId: s.stepId, status: 'completed', outputs: {}, durationMs: 1, costIncurred: 0 }), pdp)(
          plan.steps[0]!, { ...context, planId: plan.planId, intentId: plan.intentId });
        const { operation, tenant_policy } = pdp.calls[0]!.input as { operation?: unknown; tenant_policy?: unknown };
        return { operation, tenant_policy };
      };
      expect(await asked('op:vault.note', NOTE, 'tenant-trusting')).toEqual({
        operation: { id: 'vault.note', uses_credential: true, data_classes: [], owner: 'ops', digest: operationDigest(namedOperation('op:vault.note')!) },
        tenant_policy: { scoped: true, enabled_operations: [], enabled_digests: {}, trusted_operations: ['vault.note'] },
      });
      expect((await asked('op:vault.note', NOTE, 'tenant-other')).tenant_policy).toEqual({ scoped: true, enabled_operations: [], enabled_digests: {}, trusted_operations: [] }); // another tenant's trust is not this one's
      expect((await asked('op:vault.note', NOTE, null)).tenant_policy).toEqual({ scoped: false, enabled_operations: [], enabled_digests: {}, trusted_operations: [] });
      expect((await asked('op:vault.open', { itemId: 'A-1' }, 'tenant-trusting')).operation).toMatchObject({ id: 'vault.open', uses_credential: false });
      expect(await asked('http:request', { url: `${base()}/x` }, 'tenant-trusting')).toEqual({ operation: undefined, tenant_policy: undefined });
      // A plan cannot claim trust or facts for itself: parameters are not where either is read from.
      const forged = await asked('op:vault.note', NOTE, 'tenant-other');
      expect(forged.operation).toMatchObject({ uses_credential: true });
    });

    const opaBin = process.env['AEGIS_OPA_BIN'] ?? 'opa';
    const haveOpa = spawnSync(opaBin, ['version'], { encoding: 'utf8' }).status === 0;
    describe.skipIf(!haveOpa)('with a real OPA and the shipped policy', () => {
      let opa: ChildProcess;
      let pdp: OpaPdp;
      beforeAll(async () => {
        const opaPort = await closedPort();
        opa = spawn(opaBin, ['run', '--server', '--addr', `127.0.0.1:${opaPort}`, 'src/governance/policy/opa'], { stdio: 'ignore' });
        pdp = new OpaPdp({ url: `http://127.0.0.1:${opaPort}`, timeoutMs: 2000 });
        const deadline = Date.now() + 10_000;
        while (!(await pdp.checkHealth()).ok) {
          if (Date.now() > deadline) throw new Error('OPA did not become healthy');
          await new Promise((r) => setTimeout(r, 100));
        }
      }, 15_000);
      afterAll(() => { opa?.kill(); });

      it('a credentialed write is held for approval and nothing is sent; once the tenant trusts the operation it runs; another tenant\'s is still held', async () => {
        const executor = await start();
        const run = async (toolAdapter: string, parameters: Record<string, unknown>, tenantId: string) => {
          const plan = store(stepOf(toolAdapter, parameters), tenantId);
          return authorizedStepExecutor((s, c) => executor.executeStep(s, c), pdp)(plan.steps[0]!, { ...context, planId: plan.planId, intentId: plan.intentId });
        };
        for (const tenant of ['tenant-real-a', 'tenant-real-b']) enable(tenant, ['vault.note', 'vault.echo', 'vault.open']);
        const held = await run('op:vault.note', NOTE, 'tenant-real-a');
        expect(held).toMatchObject({ status: 'failed', errorCode: 'approval_required', policyDecision: { policyId: 'aegis.step', ruleId: 'step-approval-credentialed-write', outcome: 'AWAIT_APPROVAL' } });
        expect(credentials).toEqual([]);

        trust('tenant-real-a', ['vault.note']);
        const ran = await run('op:vault.note', NOTE, 'tenant-real-a');
        expect(ran).toMatchObject({ status: 'completed', policyDecision: { ruleId: 'step-allow-low-risk-side-effect', outcome: 'ALLOW' } });
        expect(credentials).toEqual([{ url: '/orders/7/notes', authorization: undefined, apiKey: API_KEY }]);

        expect((await run('op:vault.note', NOTE, 'tenant-real-b')).errorCode).toBe('approval_required');
        // A read with a credential, and an unauthenticated named operation, are not held by this rule.
        expect((await run('op:vault.echo', {}, 'tenant-real-b')).policyDecision).toMatchObject({ ruleId: 'step-allow-read', outcome: 'ALLOW' });
        expect((await run('op:vault.open', { itemId: 'A-1' }, 'tenant-real-b')).status).toBe('completed');
      });

      it('a tenant\'s plan cannot use a named operation the tenant has not enabled: nothing is sent, with or without trust; a plan with no tenant can', async () => {
        const executor = await start();
        const run = async (toolAdapter: string, parameters: Record<string, unknown>, tenantId: string | null) => {
          const plan = store(stepOf(toolAdapter, parameters), tenantId);
          return authorizedStepExecutor((s, c) => executor.executeStep(s, c), pdp)(plan.steps[0]!, { ...context, planId: plan.planId, intentId: plan.intentId });
        };
        const sent = seen.length;
        const refused = await run('op:vault.open', { itemId: 'A-1' }, 'tenant-real-d');
        expect(refused).toMatchObject({ status: 'failed', errorCode: 'policy_denied', policyDecision: { policyId: 'aegis.step', ruleId: 'step-deny-operation-not-enabled', outcome: 'DENY' } });
        trust('tenant-real-d', ['vault.note']);
        expect((await run('op:vault.note', NOTE, 'tenant-real-d')).policyDecision).toMatchObject({ ruleId: 'step-deny-operation-not-enabled' });
        // Another tenant enabling it does not help this one.
        enable('tenant-real-e', ['vault.open']);
        expect((await run('op:vault.open', { itemId: 'A-1' }, 'tenant-real-d')).errorCode).toBe('policy_denied');
        expect(seen).toHaveLength(sent);
        expect(credentials).toEqual([]);

        expect((await run('op:vault.open', { itemId: 'A-1' }, 'tenant-real-e')).status).toBe('completed');
        expect((await run('op:vault.open', { itemId: 'A-1' }, null)).status).toBe('completed'); // single-tenant installation
        expect(seen).toHaveLength(sent + 2);

        // Enabled, but as another declaration than the one now in force: not used until the tenant enables it again.
        enable('tenant-real-e', ['vault.open'], { 'vault.open': 'f'.repeat(64) });
        expect(await run('op:vault.open', { itemId: 'A-1' }, 'tenant-real-e')).toMatchObject({ status: 'failed', errorCode: 'policy_denied', policyDecision: { ruleId: 'step-deny-operation-changed', outcome: 'DENY' } });
        enable('tenant-real-e', ['vault.open'], {});
        expect((await run('op:vault.open', { itemId: 'A-1' }, 'tenant-real-e')).policyDecision).toMatchObject({ ruleId: 'step-deny-operation-changed' });
        expect(seen).toHaveLength(sent + 2);
      });

      it('obligations from the shipped policy: a read keeps a bounded answer, and an operation declared with a sensitive data class keeps only a hash', async () => {
        const executor = await start();
        const run = async (toolAdapter: string, parameters: Record<string, unknown>) => {
          const plan = store(stepOf(toolAdapter, parameters), 'tenant-real-c');
          return authorizedStepExecutor((s, c) => executor.executeStep(s, c), pdp)(plan.steps[0]!, { ...context, planId: plan.planId, intentId: plan.intentId });
        };
        enable('tenant-real-c', ['vault.open', 'vault.person']);
        const ordinary = await run('op:vault.open', { itemId: 'A-1' });
        expect(ordinary).toMatchObject({ status: 'completed', outputs: { status: 200, body: { ok: true } }, policyDecision: { ruleId: 'step-allow-read', obligations: ['max_output_bytes'] } });

        const person = await run('op:vault.person', { itemId: 'P-1' });
        expect(seen.map((r) => r.url)).toEqual(['/items/A-1', '/items/P-1']); // the record was really read
        expect(person.status).toBe('completed');
        expect(person.outputs).toEqual({ withheld: 'hash_outputs', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
        expect(person.policyDecision).toMatchObject({ outcome: 'ALLOW', obligations: ['hash_outputs', 'max_output_bytes'] });
      });
    });
  });
});
