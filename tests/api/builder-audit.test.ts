/**
 * Enterprise M3: asking the app builder to generate and run something, or to stop it, leaves an audit event.
 * No model and no Docker are reached: the installation is offline and the model address is a closed loopback port.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { createServer } from '../../src/api/server.js';
import { issueDevToken, resolveAuthSettings } from '../../src/api/auth.js';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, queryAll, runMigrations } from '../../src/core/database.js';
import { getFeatureFlags, initializeFeatureFlags } from '../../src/deployment/feature-flags.js';
import { closedPort } from '../helpers/fake-opa.js';

const KEYS = ['DATABASE_PATH', 'AEGIS_OFFLINE', 'LLM_PROVIDER', 'OLLAMA_BASE_URL', 'RATE_LIMIT_MAX_REQUESTS'];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
let app: Server;
let base: string;
let admin: string;

beforeAll(async () => {
  Object.assign(process.env, {
    DATABASE_PATH: join(tmpdir(), `aegis-builder-${randomUUID()}.db`), AEGIS_OFFLINE: 'true', LLM_PROVIDER: 'ollama',
    OLLAMA_BASE_URL: `http://127.0.0.1:${await closedPort()}`, RATE_LIMIT_MAX_REQUESTS: '100000',
  });
  resetConfig();
  runMigrations();
  initializeFeatureFlags();
  const auth = resolveAuthSettings({ nodeEnv: 'test', jwtSecret: 'builder-audit-secret-at-least-32-characters', jwtAlgorithm: 'HS256', jwtPublicKeyFile: undefined, jwtIssuer: undefined, jwtAudience: undefined });
  admin = issueDevToken(auth, 'test', { sub: 'root', roles: ['admin'] });
  app = createServer(auth).listen(0, '127.0.0.1');
  await new Promise<void>((r) => app.once('listening', () => r()));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}/api/v1`;
});

afterAll(async () => {
  getFeatureFlags().setFlag('builder', false);
  await new Promise<void>((r) => app.close(() => r()));
  closeDatabase();
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetConfig();
});

const call = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(base + path, { method, headers: { Authorization: `Bearer ${admin}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, json: await res.json() as Record<string, any> };
};
const events = () => queryAll<{ event_type: string; actor_id: string; action: string; success: number }>(
  "SELECT event_type, actor_id, action, success FROM audit_events WHERE event_type IN ('build_requested', 'build_stopped') ORDER BY rowid");
const REQUEST = { type: 'landing', name: 'Synthetic Page', description: 'A page for the test' };

describe('the app builder leaves an audit trail', () => {
  it('while the builder is off, a request is refused and nothing is recorded', async () => {
    getFeatureFlags().setFlag('builder', false);
    expect((await call('POST', '/build', REQUEST)).status).toBe(404);
    expect(events()).toEqual([]);
  });

  it('a build request is recorded under the caller before anything is generated; an invalid one is not', async () => {
    getFeatureFlags().setFlag('builder', true);
    expect((await call('POST', '/build', { type: 'rootkit', name: 'x', description: 'y' })).status).toBe(400);
    expect(events()).toEqual([]);

    const started = await call('POST', '/build', REQUEST);
    expect(started).toMatchObject({ status: 202, json: { success: true, message: 'Build started' } });
    expect(events()).toEqual([{ event_type: 'build_requested', actor_id: 'root', action: 'build_request', success: 1 }]);

    // The build itself cannot get anywhere here: there is no model to ask.
    const buildId = started.json['buildId'] as string;
    let status = '';
    for (let i = 0; i < 100 && status !== 'failed'; i += 1) {
      status = (await call('GET', `/build/${buildId}`)).json['build']?.status ?? (await call('GET', `/build/${buildId}`)).json['status'];
      if (status !== 'failed') await new Promise((r) => setTimeout(r, 50));
    }
    expect(status).toBe('failed');

    const stopped = await call('POST', `/build/${buildId}/stop`);
    expect(stopped.status).toBe(200);
    expect(events().map((e) => [e.event_type, e.actor_id, e.action])).toEqual([['build_requested', 'root', 'build_request'], ['build_stopped', 'root', 'build_stop']]);
    // A build that is not there is not a stop.
    expect((await call('POST', '/build/build-0-nope/stop')).status).toBe(404);
    expect(events()).toHaveLength(2);
  });
});
