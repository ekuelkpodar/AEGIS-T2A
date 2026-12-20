/**
 * F12: the admin cloud and channel connection tests answer 403 offline.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { createServer } from '../../src/api/server.js';
import { issueDevToken, resolveAuthSettings } from '../../src/api/auth.js';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, runMigrations } from '../../src/core/database.js';

const SECRET = 'offline-routes-secret-at-least-32-characters';
const dbPath = join(tmpdir(), `aegis-offline-${randomUUID()}.db`);
const KEYS = ['DATABASE_PATH', 'AEGIS_OFFLINE', 'LLM_PROVIDER', 'RATE_LIMIT_MAX_REQUESTS'];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
let app: Server;
let base: string;
let admin: string;

beforeAll(async () => {
  Object.assign(process.env, {
    DATABASE_PATH: dbPath,
    AEGIS_OFFLINE: 'true',
    LLM_PROVIDER: 'ollama',
    RATE_LIMIT_MAX_REQUESTS: '100000',
  });
  resetConfig();
  runMigrations();
  const auth = resolveAuthSettings({
    nodeEnv: 'test', jwtSecret: SECRET, jwtAlgorithm: 'HS256',
    jwtPublicKeyFile: undefined, jwtIssuer: undefined, jwtAudience: undefined,
  });
  admin = issueDevToken(auth, 'test', { sub: 'root', roles: ['admin'] });
  app = createServer(auth).listen(0, '127.0.0.1');
  await new Promise<void>((r) => app.once('listening', () => r()));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => app.close(() => r()));
  closeDatabase();
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetConfig();
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
});

describe('offline admin routes', () => {
  it.each([
    ['/cloud/test', { provider: 'azure', config: { tenantId: 't', clientId: 'c', clientSecret: 's' } }],
    ['/channels/test', { channel: 'slack', config: { botToken: 'xoxb' } }],
  ])('POST %s answers 403 offline_mode', async (path, body) => {
    const res = await fetch(`${base}/api/v1${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'offline_mode' });
  });

  it('still requires admin first', async () => {
    const res = await fetch(`${base}/api/v1/cloud/test`, { method: 'POST' });
    expect(res.status).toBe(401);
  });
});
