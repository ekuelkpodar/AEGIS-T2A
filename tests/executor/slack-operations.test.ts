/**
 * Enterprise M4: "...and a notification connector after it." Slack's
 * chat.postMessage as one declared operation, against a local fixture that
 * answers in its shape. Nothing here contacts Slack.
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

const dbPath = join(tmpdir(), `aegis-slack-ops-${randomUUID()}.db`);
const scratch = mkdtempSync(join(tmpdir(), 'aegis-slack-ops-'));
const TOKEN = `synthetic-${randomUUID()}`;
const CHANNEL = 'C0123456789';
const sample = () => JSON.parse(readFileSync(join(__dirname, '../../docs/enterprise/samples/slack-operations.example.json'), 'utf8')) as { operations: Array<Record<string, unknown>> };
let server: Server;
let origin = '';
const seen: Array<{ method: string; url: string; body: unknown }> = [];
const saved: Record<string, string | undefined> = {};
const set = (env: Record<string, string>) => { for (const [k, v] of Object.entries(env)) { if (!(k in saved)) saved[k] = process.env[k]; process.env[k] = v; } };

beforeAll(async () => {
  // Slack answers 200 whether or not the message was posted; "ok" says which.
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => { raw += chunk.toString(); });
    req.on('end', () => {
      const body = (raw ? JSON.parse(raw) : {}) as { channel?: string; text?: string };
      seen.push({ method: req.method ?? '', url: req.url ?? '', body });
      const json = (answer: unknown) => { res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(answer)); };
      if (req.headers['authorization'] !== `Bearer ${TOKEN}`) return json({ ok: false, error: 'invalid_auth' });
      if (req.url !== '/api/chat.postMessage') return json({ ok: false, error: 'unknown_method' });
      if (body.channel !== CHANNEL) return json({ ok: false, error: 'channel_not_found' });
      return json({ ok: true, channel: CHANNEL, ts: '1767000000.000100', message: { type: 'message', text: body.text } });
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

const stepOf = (parameters: Record<string, unknown>): PlanStep => ({
  stepId: `stp_${randomUUID()}`, planId: 'pln_x', sequenceNumber: 0, action: 'notify', description: 'notify', toolAdapter: 'op:slack.post_message', parameters, sideEffect: true, dependencies: [],
  requiredCapabilities: [], idempotencyKey: `k-${randomUUID()}`, estimatedCost: 0, estimatedDuration: 1, riskLevel: 'low', approvalRequired: false, timeout: 5000,
});
const context = { workflowId: 'wfl_x', planId: 'pln_x', intentId: 'int_x', variables: new Map(), stepOutputs: new Map() };

describe('the sample declaration of a Slack message', () => {
  it('declares one write, with a success condition and a receipt, and no verify read', () => {
    const [op, ...rest] = parseNamedOperations(sample());
    expect(rest).toEqual([]);
    expect([op!.id, op!.effect, op!.origin, op!.success, op!.receipt, op!.verify ?? null]).toEqual([
      'slack.post_message', 'write', 'https://slack.com', { field: 'ok', equals: true }, { field: 'ts' }, null,
    ]);
  });

  it('passes the conformance check', async () => {
    const lines = conformanceLines(await checkOperationConformance(sample()));
    expect(lines.filter((l) => l.startsWith('FAIL'))).toEqual([]);
    expect(lines.filter((l) => l.includes('every check'))).toEqual([]);
    expect(lines).toContain('PASS slack.post_message: a 2xx answer that does not meet the success condition fails the step');
    expect(lines).toContain('PASS slack.post_message: a write whose answer is lost is sent once and holds the workflow');
    expect([lines.filter((l) => l.startsWith('PASS')).length, lines.filter((l) => l.startsWith('SKIP')).length]).toEqual([8, 3]);
  });

  it('against the fixture: a posted message completes the step; a 200 that says it was not posted fails it', async () => {
    const file = join(scratch, 'operations.json');
    writeFileSync(file, JSON.stringify({ operations: sample().operations.map((o) => ({ ...o, origin })) }));
    writeFileSync(join(scratch, 'slack_bot_token'), `${TOKEN}\n`, { mode: 0o600 });
    set({ AEGIS_CONNECTOR_OPERATIONS_FILE: file, AEGIS_CONNECTOR_SECRETS_DIR: scratch, SANDBOX_ALLOW_LOCALHOST: 'true' });
    resetConfig();
    const executor = new Executor({ dlpEnabled: false });
    await executor.initialize();
    seen.length = 0;

    const posted = await executor.executeStep(stepOf({ channel: CHANNEL, text: 'Release 1.5.0 of billing-api is verified in staging' }), context);
    expect(posted.status, posted.error).toBe('completed');
    expect(posted.outputs['body']).toMatchObject({ ok: true, ts: '1767000000.000100' });
    expect(seen).toEqual([{ method: 'POST', url: '/api/chat.postMessage', body: { channel: CHANNEL, text: 'Release 1.5.0 of billing-api is verified in staging' } }]);
    expect(JSON.stringify(posted)).not.toContain(TOKEN);

    // A channel the bot is not in: Slack answers 200 with ok false. The step fails, and Slack's own words are not repeated in the error.
    const refused = await executor.executeStep(stepOf({ channel: 'C9999999999', text: 'hello' }), context);
    expect(refused).toMatchObject({ status: 'failed', error: expect.stringMatching(/^application_error: slack\.post_message was answered with HTTP 200, but ok in its answer is not the declared success value/) });
    expect(refused.error).not.toContain('channel_not_found');

    // A channel name, a user id, a field the declaration does not name, or a text over the limit is not sent.
    const before = seen.length;
    for (const bad of [{ channel: '#general', text: 'x' }, { channel: 'U0123456789', text: 'x' }, { channel: CHANNEL, text: 'x', thread_ts: '1.2' }, { channel: CHANNEL, text: 'x', blocks: '[]' }, { channel: CHANNEL, text: 'x'.repeat(3001) }, { channel: CHANNEL }]) {
      expect((await executor.executeStep(stepOf(bad), context)).errorCode, JSON.stringify(bad).slice(0, 60)).toBe('invalid_parameters');
    }
    expect(seen.length).toBe(before);
  });
});
