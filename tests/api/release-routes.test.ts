/**
 * Enterprise M1: the governed release API through the real router and auth
 * guards, against the release-service fixture. Policy answers come from a
 * stub here; tests/e2e/governed-release.test.ts uses real OPA.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../../src/api/server.js';
import { issueDevToken, resolveAuthSettings, type AuthSettings, type Role } from '../../src/api/auth.js';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, runMigrations } from '../../src/core/database.js';
import { resetPolicyDecisionPoint, setPolicyDecisionPoint } from '../../src/core/pdp.js';
import { resetReleaseService } from '../../src/release/runtime.js';
import { ARTIFACTS, startFixture, type RunningFixture } from '../helpers/release-fixture.js';
import { releasePolicy, seedRegistry } from '../helpers/release-harness.js';
import { stubPdp } from '../helpers/stub-pdp.js';

const SECRET = 'release-route-test-secret-at-least-32-chars!';
const saved: Record<string, string | undefined> = {};
let server: Server;
let base: string;
let auth: AuthSettings;
let running: RunningFixture;
let dbPath: string;

function setEnv(name: string, value: string | undefined): void {
  if (!(name in saved)) saved[name] = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

async function call(sub: string, roles: Role[], method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${issueDevToken(auth, 'test', { sub, roles })}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : null) as any };
}

const release = (overrides: Record<string, unknown> = {}) => ({
  service: 'billing-api', environment: 'staging', artifact: ARTIFACTS.next, agentId: 'release-agent',
  idempotencyKey: `route-test-${randomUUID()}`, ...overrides,
});

async function start(enabled: boolean): Promise<void> {
  running = await startFixture('healthy');
  dbPath = join(tmpdir(), `aegis-release-routes-${randomUUID()}.db`);
  setEnv('DATABASE_PATH', dbPath);
  setEnv('JWT_SECRET', SECRET);
  setEnv('RATE_LIMIT_MAX_REQUESTS', '100000');
  setEnv('GOVERNED_RELEASE_ENABLED', enabled ? 'true' : undefined);
  setEnv('RELEASE_SERVICE_URL', running.url);
  setEnv('RELEASE_SERVICE_TOKEN', running.token);
  setEnv('RELEASE_VERIFY_WINDOW_MS', '500');
  resetConfig();
  resetReleaseService();
  runMigrations();
  seedRegistry(new Date().toISOString());
  setPolicyDecisionPoint(stubPdp(releasePolicy));
  server = createServer(auth).listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function stop(): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await running.stop();
  closeDatabase();
  if (existsSync(dbPath)) unlinkSync(dbPath);
  resetReleaseService();
  resetPolicyDecisionPoint();
}

beforeAll(() => {
  auth = resolveAuthSettings({
    nodeEnv: 'test', jwtSecret: SECRET, jwtAlgorithm: 'HS256',
    jwtPublicKeyFile: undefined, jwtIssuer: undefined, jwtAudience: undefined,
  });
});
afterAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  resetConfig();
});

describe('governed release API, disabled (the default)', () => {
  beforeEach(() => start(false));
  afterEach(stop);

  it('answers capability_unavailable and writes nothing', async () => {
    for (const [method, path, roles, body] of [
      ['POST', '/operations/releases', ['operator'], release()],
      ['GET', '/operations', ['operator'], undefined],
      ['GET', '/approvals/inbox', ['approver'], undefined],
      ['GET', '/operations/op_x/evidence', ['assessor'], undefined],
    ] as const) {
      const res = await call('alice', [...roles], method, path, body);
      expect([res.status, res.json.code], path).toEqual([503, 'capability_unavailable']);
    }
    expect(running.fixture.stats().writeRequests).toBe(0);
  });
});

describe('governed release API, enabled', () => {
  beforeEach(() => start(true));
  afterEach(stop);

  it('needs a token and the right role', async () => {
    expect((await fetch(`${base}/api/v1/operations`)).status).toBe(401);
    expect((await call('bob', ['approver'], 'POST', '/operations/releases', release())).status).toBe(403);
    expect((await call('alice', ['operator'], 'GET', '/approvals/inbox')).status).toBe(403);
    const op = (await call('alice', ['operator'], 'POST', '/operations/releases', release())).json.operation;
    expect((await call('alice', ['operator'], 'POST', `/operations/${op.operationId}/decision`, { decision: 'approved', planDigest: op.planDigest })).status).toBe(403);
    expect((await call('bob', ['approver'], 'POST', `/operations/${op.operationId}/execute`, {})).status).toBe(403);
  });

  it('runs request -> inbox -> decision -> execute -> evidence, with one provider change', async () => {
    const key = `route-test-${randomUUID()}`;
    const created = await call('alice', ['operator'], 'POST', '/operations/releases', release({ idempotencyKey: key }));
    expect(created.status).toBe(201);
    const op = created.json.operation;
    expect(op).toMatchObject({ state: 'pending_review', tenantId: 'tenant-a', requesterId: 'alice' });
    const replay = await call('alice', ['operator'], 'POST', '/operations/releases', release({ idempotencyKey: key }));
    expect([replay.status, replay.json.created, replay.json.operation.operationId]).toEqual([200, false, op.operationId]);

    const inbox = await call('bob', ['approver'], 'GET', '/approvals/inbox');
    expect(inbox.json.reviewable.map((o: any) => o.operationId)).toEqual([op.operationId]);
    const own = await call('alice', ['operator', 'approver'], 'GET', '/approvals/inbox');
    expect(own.json).toMatchObject({ reviewable: [], ownRequests: [{ operationId: op.operationId }] });

    const decided = await call('bob', ['approver'], 'POST', `/operations/${op.operationId}/decision`, { decision: 'approved', planDigest: op.planDigest });
    expect([decided.status, decided.json.operation.state]).toEqual([200, 'approved']);
    const executed = await call('alice', ['operator'], 'POST', `/operations/${op.operationId}/execute`, {});
    expect([executed.status, executed.json.operation.state]).toEqual([200, 'verified']);
    expect(running.fixture.stats().appliedChanges).toBe(1);
    expect(running.fixture.snapshot('billing-api')).toMatchObject({ version: '1.5.0', health: 'healthy' });

    const listed = await call('carol-not-registered', ['assessor'], 'GET', '/operations');
    expect([listed.status, listed.json.code]).toEqual([403, 'unknown_principal']);
    const byState = await call('bob', ['approver'], 'GET', '/operations?state=verified,failed');
    expect(byState.json.operations.map((o: any) => o.operationId)).toEqual([op.operationId]);
    expect((await call('bob', ['approver'], 'GET', '/operations?state=done')).status).toBe(400);
    expect((await call('bob', ['approver'], 'GET', '/operations/outcomes')).json.outcomes).toMatchObject({ verifiedLiveOutcomes: 1, countedOutcomes: 1 });

    const evidence = await call('bob', ['approver'], 'GET', `/operations/${op.operationId}/evidence`);
    expect(evidence.status).toBe(200);
    expect(evidence.json.evidence).toMatchObject({ schema: 'aegis.release-evidence/v1', summary: { state: 'verified', reviewerId: 'bob' } });
    expect(JSON.stringify(evidence.json)).not.toContain(running.token);
  });

  it('rejects authority or unknown fields in a body', async () => {
    for (const extra of [{ tenantId: 'tenant-b' }, { requesterId: 'bob' }, { approved: true }]) {
      const res = await call('alice', ['operator'], 'POST', '/operations/releases', release(extra));
      expect([res.status, res.json.code], JSON.stringify(extra)).toEqual([400, 'invalid_request']);
    }
    const op = (await call('alice', ['operator'], 'POST', '/operations/releases', release())).json.operation;
    const decision = await call('bob', ['approver'], 'POST', `/operations/${op.operationId}/decision`, { decision: 'approved', planDigest: op.planDigest, reviewerId: 'carol' });
    expect(decision.status).toBe(400);
    const bad = await call('bob', ['approver'], 'POST', `/operations/${op.operationId}/decision`, { decision: 'approved', planDigest: 'latest' });
    expect(bad.status).toBe(400);
    await call('bob', ['approver'], 'POST', `/operations/${op.operationId}/decision`, { decision: 'approved', planDigest: op.planDigest });
    const exec = await call('alice', ['operator'], 'POST', `/operations/${op.operationId}/execute`, { skipChecks: true });
    expect(exec.status).toBe(400);
    expect(running.fixture.stats().writeRequests).toBe(0);
  });

  it('gives another tenant the same 404 for every route', async () => {
    const op = (await call('alice', ['operator'], 'POST', '/operations/releases', release())).json.operation;
    const roles: Role[] = ['operator', 'approver', 'assessor'];
    const missing = 'op_00000000-0000-0000-0000-000000000000';
    for (const id of [op.operationId, missing]) {
      const answers = [
        await call('mallory', roles, 'GET', `/operations/${id}`),
        await call('mallory', roles, 'POST', `/operations/${id}/decision`, { decision: 'approved', planDigest: op.planDigest }),
        await call('mallory', roles, 'POST', `/operations/${id}/execute`, {}),
        await call('mallory', roles, 'POST', `/operations/${id}/reconcile`, {}),
        await call('mallory', roles, 'GET', `/operations/${id}/evidence`),
      ];
      expect(answers.map((a) => [a.status, a.json.code, a.json.error])).toEqual(answers.map(() => [404, 'not_found', 'Operation not found']));
    }
    expect((await call('mallory', roles, 'GET', '/operations')).json.operations).toEqual([]);
    expect((await call('mallory', roles, 'GET', '/approvals/inbox')).json).toEqual({ reviewable: [], ownRequests: [] });
  });

  it('the legacy plan-execute route refuses a governed plan, approved or not', async () => {
    const op = (await call('alice', ['operator'], 'POST', '/operations/releases', release())).json.operation;
    const before = await call('alice', ['operator'], 'POST', `/plans/${op.planId}/execute`, {});
    expect([before.status, before.json.code]).toEqual([409, 'governed_plan']);
    await call('bob', ['approver'], 'POST', `/operations/${op.operationId}/decision`, { decision: 'approved', planDigest: op.planDigest });
    const after = await call('admin-user', ['admin'], 'POST', `/plans/${op.planId}/execute`, {});
    expect([after.status, after.json.code]).toEqual([409, 'governed_plan']);
    expect(running.fixture.stats().writeRequests).toBe(0);
  });
});
