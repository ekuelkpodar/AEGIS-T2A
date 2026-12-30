/**
 * A request body the server cannot read. It was answered 500 and its raw
 * text was written to the log (measured 2026-12-30). It is refused with a
 * status that says why, and neither the answer nor the log carries any
 * part of what was sent. Verified with a synthetic canary.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Everything any logger was given, as text, errors with all their fields. */
const logged: string[] = [];
vi.mock('../../src/core/logger.js', async (original) => {
  const real = await original<typeof import('../../src/core/logger.js')>();
  const asText = (args: unknown[]): string => JSON.stringify(args, (_key, value: unknown) =>
    (value instanceof Error ? { ...value, name: value.name, message: value.message, stack: value.stack } : value));
  const recorder: Record<string, unknown> = {};
  for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'fatal']) recorder[level] = (...args: unknown[]) => { logged.push(`${level} ${asText(args)}`); };
  recorder['child'] = () => recorder;
  return { ...real, logger: recorder, componentLogger: () => recorder, createLogger: () => recorder, requestLogger: () => recorder };
});

const { createServer } = await import('../../src/api/server.js');
const { issueDevToken, resolveAuthSettings } = await import('../../src/api/auth.js');
const { resetConfig } = await import('../../src/core/config.js');
const { closeDatabase, runMigrations } = await import('../../src/core/database.js');

const SECRET = 'unparseable-body-test-secret-at-least-32-chars';
const CANARY = 'CANARY-body-91d4c7';
const dbPath = join(tmpdir(), `aegis-unparseable-body-${randomUUID()}.db`);
const saved: Record<string, string | undefined> = {};
let server: Server;
let base: string;
let token: string;

async function post(path: string, body: string, options: { bearer?: boolean; type?: string } = {}) {
  const res = await fetch(`${base}/api/v1${path}`, {
    method: 'POST',
    headers: { 'content-type': options.type ?? 'application/json', ...(options.bearer === false ? {} : { authorization: `Bearer ${token}` }) },
    body,
  });
  const text = await res.text();
  return { status: res.status, text, json: JSON.parse(text) as Record<string, unknown> };
}

beforeAll(async () => {
  for (const [name, value] of Object.entries({ DATABASE_PATH: dbPath, JWT_SECRET: SECRET, RATE_LIMIT_MAX_REQUESTS: '100000' })) {
    saved[name] = process.env[name];
    process.env[name] = value;
  }
  resetConfig();
  runMigrations();
  const auth = resolveAuthSettings({ nodeEnv: 'test', jwtSecret: SECRET, jwtAlgorithm: 'HS256', jwtPublicKeyFile: undefined, jwtIssuer: undefined, jwtAudience: undefined });
  token = issueDevToken(auth, 'test', { sub: 'alice', roles: ['operator', 'approver'] });
  server = createServer(auth).listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDatabase();
  for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) if (existsSync(file)) unlinkSync(file);
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  resetConfig();
});

const NOT_JSON = { error: 'The request body could not be read as JSON. Send one JSON object.', code: 'validation_error' };

describe('a request body the server cannot read', () => {
  it.each([
    ['JSON that stops early', `{"note":"${CANARY} plain words"`],
    ['words that are not JSON', `${CANARY} is not json`],
    ['a bare string', `"${CANARY}"`],
    ['a bare number', '7'],
    ['null', 'null'],
  ])('%s is refused with 400 on any route, and says nothing of what was sent', async (_name, body) => {
    for (const path of ['/intents', '/workflows/wf-x/resolve-step', '/no-such-route']) {
      const res = await post(path, body);
      expect([path, res.status, res.json]).toEqual([path, 400, { ...NOT_JSON, requestId: expect.any(String) }]);
      expect(res.text.includes(CANARY)).toBe(false);
    }
  });

  it('is refused the same way with no token: the body is read before the caller is known, as before', async () => {
    const res = await post('/intents', `{"note":"${CANARY}"`, { bearer: false });
    expect([res.status, res.json['code']]).toEqual([400, 'validation_error']);
  });

  it('a body over the size limit is refused with 413, and an encoding the server does not read with 415', async () => {
    const big = await post('/intents', `{"note":"${CANARY}${'x'.repeat(11 * 1024 * 1024)}"}`);
    expect([big.status, big.json]).toEqual([413, { error: 'The request body is larger than this server reads.', code: 'body_too_large', requestId: expect.any(String) }]);
    const charset = await post('/intents', `{"note":"${CANARY}"}`, { type: 'application/json; charset=klingon' });
    expect([charset.status, charset.json]).toEqual([415, { error: 'The request body is in an encoding this server does not read.', code: 'unsupported_body', requestId: expect.any(String) }]);
  });

  it('none of it reached the log, and each refusal was logged with its kind', () => {
    expect(logged.filter((line) => line.includes(CANARY))).toEqual([]);
    const kinds = logged.filter((line) => line.includes('Request body refused')).map((line) => /"kind":"([a-z.]+)"/.exec(line)?.[1]);
    expect(new Set(kinds)).toEqual(new Set(['entity.parse.failed', 'entity.too.large', 'charset.unsupported']));
  });

  it('a body the server can read is passed on as before: an empty one, a list, and a form are for the route to judge', async () => {
    for (const [body, type] of [['', 'application/json'], ['[1]', 'application/json'], ['a=1', 'application/x-www-form-urlencoded']] as const) {
      const res = await post('/workflows/wf-x/resolve-step', body, { type });
      expect([body, res.status, res.json['error']]).toEqual([body, 400, 'Validation error']);
    }
  });
});
