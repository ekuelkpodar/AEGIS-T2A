/**
 * Enterprise M3: named operations. A step calls `op:<id>` and supplies only the
 * declared parameters; the host, method and path are the installation's.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'fs';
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
import { isGenericWrite, manifestFor, operationFor, parameterProblem } from '../../src/executor/manifests.js';
import { buildNamedRequest, listNamedOperations, parseNamedOperations, setNamedOperations } from '../../src/executor/named-operations.js';
import { adapterWarning, namedOperationsPrompt } from '../../src/planner/index.js';
import { stubPdp } from '../helpers/stub-pdp.js';

const dbPath = join(tmpdir(), `aegis-named-ops-${randomUUID()}.db`);
const opsPath = join(tmpdir(), `aegis-named-ops-${randomUUID()}.json`);
let server: Server;
let port = 0;
const seen: Array<{ method: string; url: string; body: string; contentType: string | undefined }> = [];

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
  for (const k of ['DATABASE_PATH', 'SANDBOX_ALLOW_LOCALHOST', 'AEGIS_CONNECTOR_OPERATIONS_FILE']) delete process.env[k];
  setNamedOperations([]);
  resetConfig();
});
afterEach(() => { seen.length = 0; });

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
    ['a key that is not known', { headers: { authorization: 'x' } }, /unrecognized key\(s\) headers/],
    ['a method that is not known', { method: 'TRACE' }, /operations\.0\.method/],
  ])('is refused for %s', (_name, over, message) => {
    expect(() => parseNamedOperations(one(over))).toThrow(message);
  });

  it('the documented example is a valid declaration', () => {
    const example = JSON.parse(readFileSync(join(__dirname, '../../docs/enterprise/samples/connector-operations.example.json'), 'utf8')) as unknown;
    expect(parseNamedOperations(example).map((o) => [o.id, o.effect])).toEqual([['inventory.get_item', 'read'], ['orders.add_note', 'write']]);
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
  function store(step: PlanStep): PlanManifest {
    const now = new Date().toISOString();
    const planId = generatePlanId();
    const intentId = generateIntentId();
    const plan: PlanManifest = {
      planId, intentId, version: 1, createdAt: now, updatedAt: now, steps: [{ ...step, planId }], totalEstimatedCost: 1, totalEstimatedDuration: 1,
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
    expect(adapterWarning('op:orders.add_note')).toBeNull();
    expect(adapterWarning('op:orders.cancel')).toBe('no operation named op:orders.cancel is declared by this installation; the step will fail with capability_unavailable');
    expect(parameterProblem('op:orders.add_note', { orderId: 1 })).toMatch(/^orders\.add_note: text: /);
  });
});
