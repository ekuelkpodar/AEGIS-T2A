/**
 * Enterprise M3: what the `zapier` adapter sends and how it reads the answer, against a stand-in on
 * loopback. This pins this code's side of the exchange. It is not evidence about Zapier's own service:
 * the adapter stays at `planned` maturity until it has been run against that.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { resetConfig } from '../../src/core/config.js';
import type { PlanStep } from '../../src/core/types.js';
import { generateStepId } from '../../src/core/ids.js';
import { Executor } from '../../src/executor/index.js';
import { manifestFor } from '../../src/executor/manifests.js';
import { closedPort } from '../helpers/fake-opa.js';

const KEY = 'synthetic-zapier-key-5b21';
const KEYS = ['ZAPIER_MCP_ENDPOINT', 'ZAPIER_MCP_API_KEY', 'ZAPIER_MCP_TIMEOUT_MS', 'AEGIS_OFFLINE'];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
let standIn: Server;
let elsewhere: Server;
let port: number;
let requests: { method?: string; url?: string; authorization?: string; contentType?: string; body: unknown }[] = [];
let elsewhereHits = 0;
let answer: { status: number; body: string; headers?: Record<string, string> } = { status: 200, body: '{}' };

beforeAll(async () => {
  standIn = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization, contentType: req.headers['content-type'], body: JSON.parse(raw || 'null') });
      res.writeHead(answer.status, { 'Content-Type': 'application/json', ...answer.headers }).end(answer.body);
    });
  }).listen(0, '127.0.0.1');
  await new Promise<void>((r) => standIn.once('listening', () => r()));
  port = (standIn.address() as AddressInfo).port;
  elsewhere = createServer((_req, res) => { elsewhereHits += 1; res.end('{"success":true}'); }).listen(0, '127.0.0.1');
  await new Promise<void>((r) => elsewhere.once('listening', () => r()));
});
afterAll(async () => {
  await new Promise<void>((r) => standIn.close(() => r()));
  await new Promise<void>((r) => elsewhere.close(() => r()));
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetConfig();
});
beforeEach(() => { requests = []; elsewhereHits = 0; answer = { status: 200, body: JSON.stringify({ success: true, id: 'run-1' }) }; });

async function executor(endpoint: string | undefined): Promise<Executor> {
  for (const k of KEYS) delete process.env[k];
  if (endpoint) Object.assign(process.env, { ZAPIER_MCP_ENDPOINT: endpoint, ZAPIER_MCP_API_KEY: KEY, ZAPIER_MCP_TIMEOUT_MS: '1500' });
  resetConfig();
  const e = new Executor({ dlpEnabled: false });
  await e.initialize();
  return e;
}
const step = (parameters: Record<string, unknown>): PlanStep => ({
  stepId: generateStepId(), planId: 'pln_t', sequenceNumber: 0, action: 'call', description: 'call', toolAdapter: 'zapier', parameters, sideEffect: true,
  dependencies: [], requiredCapabilities: [], idempotencyKey: 'k', estimatedCost: 1, estimatedDuration: 1, riskLevel: 'low', approvalRequired: false, timeout: 3000,
});
const context = { workflowId: 'wfl_t', planId: 'pln_t', intentId: 'int_t', variables: new Map(), stepOutputs: new Map() };
const run = async (e: Executor, parameters: Record<string, unknown> = { actionId: 'sheet.add_row', input: { row: [1, 2] } }) => e.executeStep(step(parameters), context);

describe('zapier adapter: this code\'s side of the exchange', () => {
  it('is still listed as planned, a generic write', () => {
    expect(manifestFor('zapier')).toMatchObject({ maturity: 'planned', generic: true });
  });

  it('sends one POST with the action, its input and the key, and a success answer completes the step without the key in it', async () => {
    const e = await executor(`http://127.0.0.1:${port}`);
    const result = await run(e);
    expect(requests).toEqual([{ method: 'POST', url: '/v1/mcp/actions/execute', authorization: `Bearer ${KEY}`, contentType: 'application/json', body: { actionId: 'sheet.add_row', input: { row: [1, 2] } } }]);
    expect(result).toMatchObject({ status: 'completed', outputs: { success: true, status: 200, id: 'run-1' } });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it('an answer cannot make a failed request a success, and a 200 that reports an error is a failure', async () => {
    const e = await executor(`http://127.0.0.1:${port}`);
    answer = { status: 500, body: JSON.stringify({ success: true, status: 200 }) };
    expect(await run(e)).toMatchObject({ status: 'failed', error: expect.stringContaining('Zapier action failed: status 500') });
    answer = { status: 200, body: JSON.stringify({ success: true, id: 'run-2' }) }; // keeps the shared circuit closed
    expect((await run(e)).status).toBe('completed');
    answer = { status: 200, body: JSON.stringify({ success: false, error: 'quota exceeded' }) };
    expect(await run(e)).toMatchObject({ status: 'failed', error: expect.stringContaining('Zapier action failed: quota exceeded') });
    answer = { status: 200, body: JSON.stringify({ error: 'no such action' }) };
    expect(await run(e)).toMatchObject({ status: 'failed', error: expect.stringContaining('no such action') });
  });

  it('an answer that is not a JSON object is a failure, and a redirect is not followed', async () => {
    const e = await executor(`http://127.0.0.1:${port}`);
    for (const body of ['<html>sign in</html>', '[]', '"ok"', 'null']) {
      answer = { status: 200, body };
      expect(await run(e), body).toMatchObject({ status: 'failed', error: expect.stringContaining('The answer is not a JSON object') });
      answer = { status: 200, body: '{"success":true}' };
      expect((await run(e)).status).toBe('completed');
    }
    answer = { status: 302, body: '{}', headers: { Location: `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}/v1/mcp/actions/execute` } };
    expect((await run(e)).status).toBe('failed');
    expect(elsewhereHits).toBe(0);
  });

  it('with no endpoint configured nothing is sent and the step says the capability is unavailable; an action must be named', async () => {
    const none = await executor(undefined);
    expect(await run(none)).toMatchObject({ status: 'failed', errorCode: 'capability_unavailable' });
    const e = await executor(`http://127.0.0.1:${port}`);
    expect((await run(e, { input: { row: [1] } })).status).toBe('failed');
    expect(requests).toEqual([]);
  });

  it('an endpoint that does not answer is a failed step', async () => {
    const e = await executor(`http://127.0.0.1:${await closedPort()}`);
    expect((await run(e)).status).toBe('failed');
  });
});
