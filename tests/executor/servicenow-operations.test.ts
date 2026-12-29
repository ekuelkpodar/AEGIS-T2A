/**
 * Enterprise M4: "Add a ticket connector for Jira or ServiceNow next."
 * ServiceNow's incident table as two declared operations, against a local
 * fixture that answers in the Table API's shape. Nothing here contacts a
 * ServiceNow instance.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, runMigrations } from '../../src/core/database.js';
import type { PlanStep } from '../../src/core/types.js';
import { Executor } from '../../src/executor/index.js';
import { parseNamedOperations, setNamedOperations } from '../../src/executor/named-operations.js';
import { checkOperationConformance, conformanceLines } from '../helpers/operation-conformance.js';

const dbPath = join(tmpdir(), `aegis-servicenow-ops-${randomUUID()}.db`);
const scratch = mkdtempSync(join(tmpdir(), 'aegis-servicenow-ops-'));
const TOKEN = `synthetic-${randomUUID()}`;
const SYS_ID = '9d385017c611228701d22104cc95c371';
const sample = () => JSON.parse(readFileSync(join(__dirname, '../../docs/enterprise/samples/servicenow-operations.example.json'), 'utf8')) as { operations: Array<Record<string, unknown>> };
let server: Server;
let origin = '';
const seen: Array<{ method: string; url: string; accept: string | undefined; body: unknown }> = [];
const saved: Record<string, string | undefined> = {};
const set = (env: Record<string, string>) => { for (const [k, v] of Object.entries(env)) { if (!(k in saved)) saved[k] = process.env[k]; process.env[k] = v; } };

beforeAll(async () => {
  // The Table API wraps its answer in "result"; a created record comes back with 201.
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => { raw += chunk.toString(); });
    req.on('end', () => {
      const body: unknown = raw ? JSON.parse(raw) : undefined;
      seen.push({ method: req.method ?? '', url: req.url ?? '', accept: req.headers['accept'], body });
      const json = (status: number, answer: unknown) => { res.writeHead(status, { 'content-type': 'application/json;charset=UTF-8' }); res.end(JSON.stringify(answer)); };
      if (req.headers['authorization'] !== `Bearer ${TOKEN}`) return json(401, { error: { message: 'User Not Authenticated' }, status: 'failure' });
      if (req.method === 'POST' && req.url === '/api/now/table/incident') {
        return json(201, { result: { sys_id: SYS_ID, number: 'INC0010001', state: '1', ...(body as Record<string, unknown>) } });
      }
      if (req.method === 'GET' && req.url === '/api/now/table/incident?correlation_id=aegis-0001-synthetic') return json(200, { result: [{ sys_id: SYS_ID, number: 'INC0010001' }] });
      if (req.method === 'GET' && req.url?.startsWith('/api/now/table/incident?correlation_id=')) return json(200, { result: [] });
      if (req.method === 'GET' && req.url === `/api/now/table/incident/${SYS_ID}`) return json(200, { result: { sys_id: SYS_ID, number: 'INC0010001', state: '1', short_description: 'Disk almost full' } });
      return json(404, { error: { message: 'No Record found' }, status: 'failure' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  set({ DATABASE_PATH: dbPath });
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

const stepOf = (toolAdapter: string, parameters: Record<string, unknown>, writes: boolean): PlanStep => ({
  stepId: `stp_${randomUUID()}`, planId: 'pln_x', sequenceNumber: 0, action: 'ticket', description: 'ticket', toolAdapter, parameters, sideEffect: writes, dependencies: [],
  requiredCapabilities: [], idempotencyKey: `k-${randomUUID()}`, estimatedCost: 0, estimatedDuration: 1, riskLevel: 'low', approvalRequired: false, timeout: 5000,
});
const context = { workflowId: 'wfl_x', planId: 'pln_x', intentId: 'int_x', variables: new Map(), stepOutputs: new Map() };

describe('the sample declaration of ServiceNow incident operations', () => {
  it('declares one write with a receipt and a verify read, and two reads', () => {
    const operations = parseNamedOperations(sample());
    expect(operations.map((o) => [o.id, o.effect, o.method, o.receipt?.field ?? null, o.verify?.operation ?? null])).toEqual([
      ['servicenow.create_incident', 'write', 'POST', 'result.sys_id', 'servicenow.find_incident'], ['servicenow.get_incident', 'read', 'GET', null, null],
      ['servicenow.find_incident', 'read', 'GET', null, null],
    ]);
    expect(operations[2]!.success).toEqual({ field: 'result', notEmpty: true });
  });

  it('passes the conformance check', async () => {
    const lines = conformanceLines(await checkOperationConformance(sample()));
    expect(lines.filter((l) => l.startsWith('FAIL'))).toEqual([]);
    // Both operations are checked: none is passed over for want of an example value.
    expect(lines.filter((l) => l.includes('every check'))).toEqual([]);
    expect(lines).toContain('PASS servicenow.get_incident: a path value cannot leave its segment');
    expect([lines.filter((l) => l.startsWith('PASS')).length, lines.filter((l) => l.startsWith('SKIP')).length]).toEqual([23, 4]);
    expect(lines).toContain('PASS servicenow.create_incident: the declared receipt is kept with the attempt, and nothing else of the answer is');
    expect(lines).toContain('PASS servicenow.create_incident: the declared fixed headers are sent as declared');
    // A create whose answer is lost is settled by looking the incident up by the correlation id the plan chose.
    expect(lines).toContain('PASS servicenow.create_incident: the declared verify read can confirm a write whose answer was lost');
    expect(lines).toContain('PASS servicenow.find_incident: a 2xx answer that does not meet the success condition fails the step');
  });

  it('against the fixture: opens an incident with the declared fields only, and reads it back by its sys_id', async () => {
    const file = join(scratch, 'operations.json');
    writeFileSync(file, JSON.stringify({ operations: sample().operations.map((o) => ({ ...o, origin })) }));
    writeFileSync(join(scratch, 'servicenow_token'), `${TOKEN}\n`, { mode: 0o600 });
    set({ AEGIS_CONNECTOR_OPERATIONS_FILE: file, AEGIS_CONNECTOR_SECRETS_DIR: scratch, SANDBOX_ALLOW_LOCALHOST: 'true' });
    resetConfig();
    const executor = new Executor({ dlpEnabled: false });
    await executor.initialize();
    seen.length = 0;

    const fields = { short_description: 'Disk almost full', urgency: '2', correlation_id: 'aegis-0001-synthetic' };
    const created = await executor.executeStep(stepOf('op:servicenow.create_incident', fields, true), context);
    expect(created.status, created.error).toBe('completed');
    expect((created.outputs['body'] as { result: { sys_id: string; number: string } }).result).toMatchObject({ sys_id: SYS_ID, number: 'INC0010001' });
    expect(seen[0]).toEqual({ method: 'POST', url: '/api/now/table/incident', accept: 'application/json', body: fields });

    const read = await executor.executeStep(stepOf('op:servicenow.get_incident', { sysId: SYS_ID }, false), context);
    expect(read.status, read.error).toBe('completed');
    expect((read.outputs['body'] as { result: { number: string } }).result.number).toBe('INC0010001');
    expect(JSON.stringify([created, read])).not.toContain(TOKEN);

    // The lookup: a list with the incident counts as found; an empty list is a 200 that does not.
    const found = await executor.executeStep(stepOf('op:servicenow.find_incident', { correlation_id: 'aegis-0001-synthetic' }, false), context);
    expect(found.status, found.error).toBe('completed');
    const none = await executor.executeStep(stepOf('op:servicenow.find_incident', { correlation_id: 'aegis-9999-synthetic' }, false), context);
    expect(none).toMatchObject({ status: 'failed', error: expect.stringMatching(/^application_error: .*result in its answer is not a list with at least one item/) });

    // A field the declaration does not name, a value outside its list, or a sys_id of another shape is not sent.
    const before = seen.length;
    for (const bad of [{ ...fields, assigned_to: 'admin' }, { ...fields, urgency: '9' }, { ...fields, sys_class_name: 'change_request' }, { urgency: '2', correlation_id: 'aegis-0001-synthetic' }]) {
      expect((await executor.executeStep(stepOf('op:servicenow.create_incident', bad, true), context)).errorCode, JSON.stringify(bad)).toBe('invalid_parameters');
    }
    for (const sysId of ['../incident', SYS_ID.toUpperCase(), `${SYS_ID}?sysparm_display_value=all`]) {
      expect((await executor.executeStep(stepOf('op:servicenow.get_incident', { sysId }, false), context)).errorCode, sysId).toBe('invalid_parameters');
    }
    expect(seen.length).toBe(before);
  });
});
