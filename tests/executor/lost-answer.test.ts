/**
 * Enterprise M4: what the executor reports when an HTTP write was sent and its answer never arrived.
 *
 * A stand-in on loopback takes the request and then says nothing, or drops the connection. Another
 * address has nothing listening, so nothing can have been sent. No other host is contacted.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'http';
import type { AddressInfo, Socket } from 'net';
import { resetConfig } from '../../src/core/config.js';
import type { PlanStep } from '../../src/core/types.js';
import { generateStepId } from '../../src/core/ids.js';
import { Executor } from '../../src/executor/index.js';
import { AnswerLostError, EgressBlockedError, egressFetch } from '../../src/executor/egress.js';
import { closedPort } from '../helpers/fake-opa.js';

const KEYS = ['SANDBOX_ALLOW_LOCALHOST', 'AEGIS_OFFLINE'];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
let standIn: Server;
let port: number;
let received: string[] = [];
const sockets = new Set<Socket>();
let executor: Executor;

beforeAll(async () => {
  standIn = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      received.push(`${req.method} ${req.url} ${raw}`);
      if (req.url === '/silent') return; // accepted; no answer is ever sent
      if (req.url === '/drop') { req.socket.destroy(); return; } // accepted; the connection is dropped
      if (req.url === '/refuse') { res.writeHead(422).end('{"error":"no"}'); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
    });
  }).listen(0, '127.0.0.1');
  standIn.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise<void>((r) => standIn.once('listening', () => r()));
  port = (standIn.address() as AddressInfo).port;
  process.env['SANDBOX_ALLOW_LOCALHOST'] = 'true';
  delete process.env['AEGIS_OFFLINE'];
  resetConfig();
  executor = new Executor({ dlpEnabled: false });
  await executor.initialize();
});

afterAll(async () => {
  for (const s of sockets) s.destroy();
  await new Promise<void>((r) => standIn.close(() => r()));
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetConfig();
});

const step = (url: string, over: Partial<PlanStep> = {}): PlanStep => ({
  stepId: generateStepId(), planId: 'pln_t', sequenceNumber: 0, action: 'post', description: 'post', toolAdapter: 'webhook',
  parameters: { url, body: { n: 1 } }, sideEffect: true, dependencies: [], requiredCapabilities: [], idempotencyKey: 'k', estimatedCost: 0,
  estimatedDuration: 1, riskLevel: 'low', approvalRequired: false, timeout: 300, ...over,
});
const context = { workflowId: 'wfl_t', planId: 'pln_t', intentId: 'int_t', variables: new Map(), stepOutputs: new Map() };
const run = (path: string, over: Partial<PlanStep> = {}) => { received = []; return executor.executeStep(step(`http://127.0.0.1:${port}${path}`, over), context); };

describe('a write that was answered', () => {
  it('completes on a 2xx, and fails as a known failure on a refusal', async () => {
    expect(await run('/ok')).toMatchObject({ status: 'completed' });
    const refused = await run('/refuse');
    expect(refused.status).toBe('failed');
    expect(refused.error).toMatch(/^http_status_422/);
    expect(refused.errorCode).toBeUndefined();
  });
});

describe('a write that cannot have been sent', () => {
  it('fails as a known failure when nothing is listening', async () => {
    const result = await executor.executeStep(step(`http://127.0.0.1:${await closedPort()}/x`), context);
    expect(result.status).toBe('failed');
    expect(result.errorCode).toBeUndefined();
    expect(result.error).not.toMatch(/outcome_uncertain/);
  });
});

describe('a write that was sent and never answered', () => {
  it('the step outlasting its timeout is an unknown outcome, not a known failure', async () => {
    const result = await run('/silent');
    expect(received).toEqual(['POST /silent {"n":1}']);
    expect(result).toMatchObject({ status: 'failed', errorCode: 'outcome_uncertain', outputs: {}, costIncurred: 0 });
    expect(result.error).toMatch(/^outcome_uncertain: Execution timed out after 300ms; the request may have been acted on$/);
  });

  it('a dropped connection after the request was taken is an unknown outcome', async () => {
    const result = await run('/drop', { timeout: 3000 });
    expect(received).toEqual(['POST /drop {"n":1}']);
    expect(result).toMatchObject({ status: 'failed', errorCode: 'outcome_uncertain' });
    expect(result.error).toMatch(/^outcome_uncertain: /);
  });

  it('for a step that only reads, both stay ordinary failures, which the engine may try again', async () => {
    const read = { toolAdapter: 'http', sideEffect: false, parameters: { url: `http://127.0.0.1:${port}/silent` } };
    expect((await run('/silent', read)).errorCode).toBeUndefined();
    const dropped = await run('/drop', { ...read, parameters: { url: `http://127.0.0.1:${port}/drop` }, timeout: 3000 });
    expect(dropped.status).toBe('failed');
    expect(dropped.errorCode).toBeUndefined();
  });
});

describe('the request function itself', () => {
  it('says the answer was lost only once the request has left', async () => {
    const policy = { enforceAllowlist: false, allowLocalhost: true, allowedDomains: [] };
    await expect(egressFetch(`http://127.0.0.1:${port}/drop`, { method: 'POST', body: '{}' }, policy)).rejects.toBeInstanceOf(AnswerLostError);
    await expect(egressFetch(`http://127.0.0.1:${port}/silent`, { method: 'POST', body: '{}', timeoutMs: 100 }, policy)).rejects.toBeInstanceOf(AnswerLostError);
    const unsent = await egressFetch(`http://127.0.0.1:${await closedPort()}/x`, { method: 'POST', body: '{}' }, policy).catch((e: unknown) => e);
    expect(unsent).toBeInstanceOf(Error);
    expect(unsent).not.toBeInstanceOf(AnswerLostError);
    // Refused by the egress rules before anything is sent.
    expect(() => egressFetch('http://127.0.0.1:1/x', { method: 'POST' }, { ...policy, allowLocalhost: false })).toThrow(EgressBlockedError);
  });
});
