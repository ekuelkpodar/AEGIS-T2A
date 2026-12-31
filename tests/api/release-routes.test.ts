/**
 * Enterprise M1: the governed release API through the real router and auth
 * guards, against the release-service fixture. Policy answers come from a
 * stub here; tests/e2e/governed-release.test.ts uses real OPA.
 */
import { recordModelUsage } from '../../src/providers/llm/usage.js';
import { recordRateCard } from '../../src/providers/llm/rate-card.js';
import { recordModelCall } from '../../src/providers/llm/calls.js';
import { parseNamedOperations, setNamedOperations } from '../../src/executor/named-operations.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../../src/api/server.js';
import { createRouter } from '../../src/api/routes.js';
import { routeFacts } from '../../src/api/openapi.js';
import { issueDevToken, resolveAuthSettings, type AuthSettings, type Role } from '../../src/api/auth.js';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, execute, queryAll, runMigrations } from '../../src/core/database.js';
import { generateIntentId, generatePlanId } from '../../src/core/ids.js';
import type { PlanManifest } from '../../src/core/types.js';
import { getWorkflowEngine } from '../../src/workflow/index.js';
import { getAuditLedger } from '../../src/audit/index.js';
import { verifyAuditExport } from '../../src/audit/export-verify.js';
import { ActorType, EventType } from '../../src/core/types.js';
import { resetPolicyDecisionPoint, setPolicyDecisionPoint } from '../../src/core/pdp.js';
import { resetReleaseService } from '../../src/release/runtime.js';
import { ARTIFACTS, startFixture, type RunningFixture } from '../helpers/release-fixture.js';
import { releasePolicy, seedRegistry } from '../helpers/release-harness.js';
import { stubPdp } from '../helpers/stub-pdp.js';
import { Command } from 'commander';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { getKeystore } from '../../src/core/crypto.js';
import { registerReleaseCommands } from '../../src/cli/release.js';
import { bootstrapTenant, checkRegistryChain, setPrincipalRoles } from '../../src/release/index.js';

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
  setEnv('AEGIS_HOST_OPERATORS', 'root.operator');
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
      ['GET', '/operations/op_x/options', ['assessor'], undefined],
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

  it('sets out release, defer and staged rollout from the reading recorded with the release, for its tenant only', async () => {
    const op = (await call('alice', ['operator'], 'POST', '/operations/releases', release())).json.operation;
    const res = await call('bob', ['approver'], 'GET', `/operations/${op.operationId}/options`);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ operationId: op.operationId, planDigest: op.planDigest, comparison: { schema: 'aegis.release-options/v1', needsReview: true } });
    expect(res.json.comparison.basedOn).toEqual({ graphDigest: op.simulation.reach.graphDigest, readAt: op.simulation.reach.readAt });
    expect(res.json.comparison.options.map((o: { option: string }) => o.option)).toEqual(['release', 'defer', 'staged']);
    // Reading it changes nothing: the operation is as it was.
    const after = (await call('bob', ['approver'], 'GET', `/operations/${op.operationId}`)).json.operation;
    expect([after.state, after.planDigest, after.simulation]).toEqual([op.state, op.planDigest, op.simulation]);
    // Another tenant's caller gets the same answer as for an operation that does not exist.
    const other = await call('mallory', ['operator', 'approver'], 'GET', `/operations/${op.operationId}/options`);
    const missing = await call('mallory', ['operator', 'approver'], 'GET', '/operations/op_does_not_exist/options');
    expect([other.status, other.json.code]).toEqual([missing.status, missing.json.code]);
    expect(other.status).toBe(404);
    expect((await fetch(`${base}/api/v1/operations/${op.operationId}/options`)).status).toBe(401);
  });

  it('the schemas the API reference shows for these routes are the ones the routes enforce', async () => {
    const op = (await call('alice', ['operator'], 'POST', '/operations/releases', release())).json.operation;
    const refused = async (sub: string, roles: Role[], method: string, path: string, body?: unknown) => { const r = await call(sub, roles, method, path, body); return [r.status, r.json.code]; };
    // Body of a release: a field the schema does not name, a missing required one, a wrong pattern.
    expect(await refused('alice', ['operator'], 'POST', '/operations/releases', { ...release(), tenantId: 'tenant-b' })).toEqual([400, 'invalid_request']);
    expect(await refused('alice', ['operator'], 'POST', '/operations/releases', { ...release(), agentId: undefined })).toEqual([400, 'invalid_request']);
    expect(await refused('alice', ['operator'], 'POST', '/operations/releases', { ...release(), environment: 'moon' })).toEqual([400, 'invalid_request']);
    // Query of the list: out of range, and a parameter the schema does not name.
    expect(await refused('bob', ['approver'], 'GET', '/operations?limit=0')).toEqual([400, 'invalid_request']);
    expect(await refused('bob', ['approver'], 'GET', '/operations?limit=201')).toEqual([400, 'invalid_request']);
    expect(await refused('bob', ['approver'], 'GET', '/operations?tenantId=tenant-b')).toEqual([400, 'invalid_request']);
    expect((await call('bob', ['approver'], 'GET', '/operations?limit=200')).status).toBe(200);
    // Decision: both required fields, the digest's pattern, nothing else.
    expect(await refused('bob', ['approver'], 'POST', `/operations/${op.operationId}/decision`, { decision: 'approved' })).toEqual([400, 'invalid_request']);
    expect(await refused('bob', ['approver'], 'POST', `/operations/${op.operationId}/decision`, { decision: 'approved', planDigest: 'sha256:short' })).toEqual([400, 'invalid_request']);
    expect(await refused('bob', ['approver'], 'POST', `/operations/${op.operationId}/decision`, { decision: 'approved', planDigest: op.planDigest, reviewerId: 'alice' })).toEqual([400, 'invalid_request']);
    // Execute and reconcile take an empty body and nothing else.
    expect(await refused('alice', ['operator'], 'POST', `/operations/${op.operationId}/execute`, { force: true })).toEqual([400, 'invalid_request']);
    expect(await refused('alice', ['operator'], 'POST', `/operations/${op.operationId}/reconcile`, { happened: true })).toEqual([400, 'invalid_request']);
  });

  it('the period and limit queries are refused with the same words as before they were stated as schemas', async () => {
    const answer = async (path: string) => { const r = await call('bob', ['approver'], 'GET', path); return r.status === 200 ? 200 : [r.status, r.json.code, r.json.error]; };
    const day = (which: string) => [400, 'validation_error', `${which} must be a day written as YYYY-MM-DD`];
    for (const route of ['/operations/outcomes/cost', '/tenant/model-calls']) {
      expect(await answer(`${route}?from=yesterday`), route).toEqual(day('from'));
      expect(await answer(`${route}?to=2026-02-30`), route).toEqual(day('to'));
      expect(await answer(`${route}?to=20261201`), route).toEqual(day('to'));
      // Both wrong: the end of the period is named first.
      expect(await answer(`${route}?from=x&to=y`), route).toEqual(day('to'));
      expect(await answer(`${route}?from=2026-12-01&from=2026-12-02`), route).toEqual(day('from'));
      expect(await answer(`${route}?from=2026-12-31&to=2026-12-01`), route).toEqual([400, 'validation_error', 'from must not be after to']);
      expect(await answer(`${route}?from=2020-01-01&to=2026-12-01`), route).toEqual([400, 'validation_error', 'The period must be at most 366 days']);
      // A parameter that is not one of the route's is not an error and decides nothing.
      expect(await answer(`${route}?tenantId=tenant-b&from=2026-12-01&to=2026-12-02`), route).toBe(200);
    }
    const calls = (q: string) => answer(`/tenant/model-calls?${q}`);
    const max = [400, 'validation_error', 'maxCalls must be a whole number from 1 to 500'];
    for (const q of ['maxCalls=0', 'maxCalls=501', 'maxCalls=x', 'maxCalls=1.5', 'maxCalls=-1', 'maxCalls=99999', 'maxCalls=1&maxCalls=2', 'maxCalls=']) expect(await calls(q), q).toEqual(max);
    for (const q of ["intentId=a'--", 'intentId=a&intentId=b', `intentId=${'a'.repeat(81)}`, 'intentId=']) expect(await calls(q), q).toEqual([400, 'validation_error', 'intentId must be an intent id']);
    // A bad period is named before a bad intent or limit.
    expect(await calls('from=x&intentId=!&maxCalls=0')).toEqual(day('from'));
    expect(await calls('intentId=!&maxCalls=0')).toEqual([400, 'validation_error', 'intentId must be an intent id']);
    expect(await calls('maxCalls=007&intentId=int_1')).toBe(200);
    expect(await calls('from=2026-12-31&to=2026-12-01&maxCalls=0&intentId=!')).toEqual([400, 'validation_error', 'from must not be after to']);
    for (const q of ['maxCalls=1e2', 'maxCalls=0x10', 'maxCalls=%205']) expect(await calls(q), q).toEqual(max);
  });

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
    // One verified live release and no priced usage: no cost per outcome is made up.
    const cost = await call('bob', ['approver'], 'GET', '/operations/outcomes/cost?tenantId=tenant-b');
    expect(cost.json).toMatchObject({ schema: 'aegis.outcome-cost/v1', tenantId: 'tenant-a', period: { days: 30 }, outcomes: { verifiedLive: 1, simulated: 0 }, costPerVerifiedOutcome: { available: false, reasons: ['no_cost_recorded_in_period'] } });
    for (const query of ['from=2026-12-31&to=2026-12-01', 'from=yesterday', 'to=2026-02-30', 'from=2020-01-01&to=2026-12-01', 'from=2026-12-01&from=2026-12-02']) {
      expect((await call('bob', ['approver'], 'GET', `/operations/outcomes/cost?${query}`)).json.code, query).toBe('validation_error');
    }
    expect((await call('carol-not-registered', ['assessor'], 'GET', '/operations/outcomes/cost')).status).toBe(403);
    expect((await fetch(`${base}/api/v1/operations/outcomes/cost`)).status).toBe(401);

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

  it('records of processing are kept per tenant, and the tenant is the caller\'s, not a field', async () => {
    const ropa = (extra: Record<string, unknown> = {}) => ({
      systemName: 'Billing', purpose: 'Invoicing', dataCategories: ['contact'], dataSubjects: ['customers'], recipients: ['finance'], ...extra,
    });
    const mine = await call('alice', ['admin'], 'POST', '/compliance/ropa', ropa());
    expect([mine.status, mine.json.record.tenantId]).toEqual([201, 'tenant-a']);
    const named = await call('alice', ['admin'], 'POST', '/compliance/ropa', ropa({ tenantId: 'tenant-a' }));
    expect(named.status).toBe(201);
    const forged = await call('alice', ['admin'], 'POST', '/compliance/ropa', ropa({ tenantId: 'tenant-b' }));
    expect([forged.status, forged.json.code]).toEqual([403, 'tenant_mismatch']);
    const theirs = await call('mallory', ['admin'], 'POST', '/compliance/ropa', ropa({ systemName: 'Mallory CRM' }));
    expect(theirs.json.record.tenantId).toBe('tenant-b');

    const ids = (r: { json: { records: { ropaId: string }[] } }) => r.json.records.map((x) => x.ropaId).sort();
    expect(ids(await call('bob', ['assessor'], 'GET', '/compliance/ropa'))).toEqual([mine.json.record.ropaId, named.json.record.ropaId].sort());
    expect(ids(await call('mallory', ['assessor'], 'GET', '/compliance/ropa'))).toEqual([theirs.json.record.ropaId]);
    expect((await call('mallory', ['assessor'], 'GET', '/compliance/ropa?tenantId=tenant-a')).status).toBe(403);
    // The query gives no authority: a member may name only their own tenant, and what is not one name is not a name at all.
    const own = (await call('mallory', ['assessor'], 'GET', '/compliance/ropa')).json;
    for (const query of ['tenantId=tenant-b', 'tenantId=tenant-a&tenantId=tenant-a', 'tenantId[x]=tenant-a', 'unknown=1']) {
      const res = await call('mallory', ['assessor'], 'GET', `/compliance/ropa?${query}`);
      expect([query, res.status, res.json]).toEqual([query, 200, own]);
    }
    expect(own.records.every((r: { tenantId: string }) => r.tenantId === 'tenant-b')).toBe(true);
    for (const query of ['tenantId=tenant-a', 'tenantId=', 'tenantId=TENANT-B']) {
      const res = await call('mallory', ['assessor'], 'GET', `/compliance/ropa?${query}`);
      expect([query, res.status === 403 || (res.status === 200 && JSON.stringify(res.json) === JSON.stringify(own))]).toEqual([query, true]);
    }

    const other = await call('mallory', ['assessor'], 'GET', `/compliance/ropa/${mine.json.record.ropaId}`);
    const missing = await call('mallory', ['assessor'], 'GET', '/compliance/ropa/no-such-record');
    expect([other.status, other.json.error]).toEqual([missing.status, missing.json.error]);
    expect(other.status).toBe(404);
    expect((await call('bob', ['assessor'], 'GET', `/compliance/ropa/${mine.json.record.ropaId}`)).status).toBe(200);

    // Once the registry is in use, a caller it does not know gets nothing.
    for (const [method, path, body] of [['GET', '/compliance/ropa', undefined], ['GET', `/compliance/ropa/${mine.json.record.ropaId}`, undefined], ['POST', '/compliance/ropa', ropa({ tenantId: 'tenant-a' })]] as const) {
      const res = await call('carol-not-registered', ['admin'], method, path, body);
      expect([res.status, res.json.code], `${method} ${path}`).toEqual([403, 'unknown_principal']);
    }
  });

  it('intents, plans, simulations and workflows are visible only to the tenant of the user who made the intent', async () => {
    const now = new Date().toISOString();
    const intentId = generateIntentId();
    const plan: PlanManifest = {
      planId: generatePlanId(), intentId, version: 1, createdAt: now, updatedAt: now, steps: [], totalEstimatedCost: 0,
      totalEstimatedDuration: 0, riskLevel: 'high', approvalRequired: true, checksum: 'test-checksum',
    };
    execute(
      `INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, confidence, created_at, updated_at)
       VALUES (?, 'alice', 'test', ?, 'high', 'internal', '{}', 0.9, ?, ?)`,
      [intentId, JSON.stringify({ intentId, userId: 'alice' }), now, now],
    );
    execute(
      `INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at)
       VALUES (?, ?, 1, '[]', 0, 0, 'high', 1, 'test-checksum', ?, ?)`,
      [plan.planId, intentId, now, now],
    );
    const simulationId = `sim_${randomUUID()}`;
    execute(
      `INSERT INTO simulations (simulation_id, plan_id, status, blast_radius, risk_score, estimated_cost, anomalies, step_results, human_review_required, recommendations, created_at)
       VALUES (?, ?, 'completed', '{}', 0.1, 0, '[]', '[]', 0, '[]', ?)`,
      [simulationId, plan.planId, now],
    );
    const workflowId = (await getWorkflowEngine().createWorkflow(plan)).workflowId;
    const all: Role[] = ['operator', 'approver', 'assessor'];
    const routes: [string, string, unknown?][] = [
      ['GET', `/intents/${intentId}`], ['POST', `/intents/${intentId}/plan`, {}],
      ['GET', `/plans/${plan.planId}`], ['POST', `/plans/${plan.planId}/simulate`, {}], ['POST', `/plans/${plan.planId}/execute`, {}],
      ['GET', `/simulations/${simulationId}`],
      ['GET', `/workflows/${workflowId}`], ['POST', `/workflows/${workflowId}/approve`, { decision: 'approved' }], ['POST', `/workflows/${workflowId}/cancel`, {}],
    ];
    // Another tenant: 404 on every one. A caller the registry does not know: 403 on every one. Nothing changes.
    for (const [method, path, body] of routes) {
      expect((await call('mallory', all, method, path, body)).status, `mallory ${method} ${path}`).toBe(404);
      const unknown = await call('carol-not-registered', ['admin'], method, path, body);
      expect([unknown.status, unknown.json.code], `unregistered ${method} ${path}`).toEqual([403, 'unknown_principal']);
    }
    expect((await call('carol-not-registered', ['operator'], 'POST', '/intents', { text: 'list all S3 buckets' })).status).toBe(403);
    // The owner's tenant still sees them, and the workflow was not touched by the refused calls.
    for (const path of [`/intents/${intentId}`, `/plans/${plan.planId}`, `/simulations/${simulationId}`, `/workflows/${workflowId}`]) {
      expect((await call('bob', all, 'GET', path)).status, `bob GET ${path}`).toBe(200);
    }
    // Audit events: each tenant's assessor sees its own tenant's, by actor or by the intent they belong to.
    const events = async (sub: string, query = '') => (await call(sub, ['assessor'], 'GET', `/audit/events?limit=1000${query}`)).json.events as { actorId: string; intentId?: string }[];
    const ledger = getAuditLedger();
    await ledger.record({ eventType: EventType.INTENT_CREATED, intentId, actorId: 'alice', actorType: ActorType.USER, action: 'create_intent', inputs: {}, success: true });
    await ledger.record({ eventType: EventType.PLAN_GENERATED, intentId, actorId: 'system', actorType: ActorType.SYSTEM, action: 'generate_plan', inputs: {}, success: true });
    await ledger.record({ eventType: EventType.INTENT_CREATED, actorId: 'mallory', actorType: ActorType.USER, action: 'create_intent', inputs: {}, success: true });
    await ledger.record({ eventType: EventType.PLAN_GENERATED, actorId: 'system', actorType: ActorType.SYSTEM, action: 'housekeeping', inputs: {}, success: true });
    const mine = await events('bob');
    const theirs = await events('mallory');
    expect(mine).toHaveLength(2); // alice's event and the system event on her intent
    expect(theirs).toHaveLength(1); // the system event tied to nobody is in neither list
    // The tenant is written on each event when it is recorded, and signed with it.
    expect((mine as { tenantId?: string }[]).map((e) => e.tenantId).sort()).toEqual(['tenant-a', undefined]); // the seeded intent predates the column
    expect((theirs as { tenantId?: string }[])[0]!.tenantId).toBe('tenant-b');
    // Below the API: the ledger itself answers for one tenant only.
    expect((await ledger.query({ tenantId: 'tenant-a', limit: 1000 })).every((e) => e.actorId !== 'mallory')).toBe(true);
    expect(await ledger.query({ tenantId: 'no-such-tenant' })).toEqual([]);
    // An intent made now carries its tenant, and a system event on it is that tenant's.
    execute("UPDATE intents SET tenant_id = 'tenant-a' WHERE intent_id = ?", [intentId]);
    const system = await ledger.record({ eventType: EventType.PLAN_GENERATED, intentId, actorId: 'system', actorType: ActorType.SYSTEM, action: 'generate_plan', inputs: {}, success: true });
    expect(system.tenantId).toBe('tenant-a');
    // Checking the chain: each tenant learns whether it holds and how many of its own events are in it.
    const total = (await ledger.verifyChain()).eventsChecked;
    const verifyA = await call('bob', ['assessor'], 'GET', '/audit/verify');
    const verifyB = await call('mallory', ['assessor'], 'GET', '/audit/verify');
    expect(verifyA.json).toEqual({ valid: true, errors: [], eventsChecked: 2 }); // the two events that carry tenant-a
    expect(verifyB.json).toEqual({ valid: true, errors: [], eventsChecked: 1 });
    expect(total).toBeGreaterThan(3);
    // A part of the chain: a tenant may name its own events, and another tenant's event reads as not there.
    const own = `/audit/verify?from=${system.eventId}&to=${system.eventId}`;
    expect((await call('bob', ['assessor'], 'GET', own)).json).toEqual({ valid: true, errors: [], eventsChecked: 1, range: { from: system.eventId, to: system.eventId, entryLinkChecked: false } });
    expect((await call('mallory', ['assessor'], 'GET', own)).json).toEqual({ valid: false, errors: ['Start event not found'], eventsChecked: 0 });
    expect((await call('bob', ['assessor'], 'GET', '/audit/verify?from=a%20b')).status).toBe(400);

    // A checkpoint of the whole ledger counts every tenant's events: the installation's administrators only.
    const taken = await call('root.operator', ['admin'], 'GET', '/audit/checkpoint');
    expect(taken.status).toBe(200);
    expect(taken.json.checkpoint).toMatchObject({ version: 1, eventCount: (await ledger.verifyChain()).eventsChecked });
    const checked = await call('root.operator', ['admin'], 'POST', '/audit/checkpoint/check', { checkpoint: taken.json.checkpoint });
    expect([checked.status, checked.json.holds, checked.json.problems]).toEqual([200, true, []]);
    const changed = await call('root.operator', ['admin'], 'POST', '/audit/checkpoint/check', { checkpoint: { ...taken.json.checkpoint, eventCount: 1 } });
    expect([changed.json.holds, changed.json.problems]).toEqual([false, ['The checkpoint was not signed with a key of this installation, or was changed after it was signed']]);
    expect((await call('root.operator', ['admin'], 'POST', '/audit/checkpoint/check', {})).json).toEqual({ holds: false, problems: ['This is not an audit checkpoint'], eventsSince: 0 });
    // Anything that is not a checkpoint is answered, not refused: 200, and it does not hold.
    for (const body of [[], { checkpoint: null }, { checkpoint: 'text' }, { checkpoint: [] }, { checkpoint: { version: 2 } }, { checkpoint: { ...taken.json.checkpoint, eventCount: '1' } }, { other: taken.json.checkpoint }]) {
      const res = await call('root.operator', ['admin'], 'POST', '/audit/checkpoint/check', body);
      expect([JSON.stringify(body).slice(0, 60), res.status, res.json]).toEqual([JSON.stringify(body).slice(0, 60), 200, { holds: false, problems: ['This is not an audit checkpoint'], eventsSince: 0 }]);
    }
    // A field beside the checkpoint is ignored.
    expect((await call('root.operator', ['admin'], 'POST', '/audit/checkpoint/check', { checkpoint: taken.json.checkpoint, extra: 1 })).json.holds).toBe(true);
    for (const [who, roles] of [['alice', ['admin']], ['bob', ['assessor']], ['root.operator', ['assessor']], ['root', ['admin']]] as Array<[string, Role[]]>) {
      expect((await call(who, roles, 'GET', '/audit/checkpoint')).status, who).toBe(403);
      expect((await call(who, roles, 'POST', '/audit/checkpoint/check', { checkpoint: taken.json.checkpoint })).status, who).toBe(403);
    }
    // An export of the whole ledger: the installation's administrators only; it verifies with nothing but
    // the file; and who took it is on the ledger afterwards, though not in the copy they took.
    const before = (await ledger.verifyChain()).eventsChecked;
    const exported = await call('root.operator', ['admin'], 'GET', '/audit/export');
    expect([exported.status, exported.json.version, exported.json.eventCount, exported.json.events.length]).toEqual([200, 1, before, before]);
    expect(JSON.stringify(exported.json)).not.toMatch(/PRIVATE|private_key|wrapped/);
    const exportFile = join(tmpdir(), `aegis-export-${randomUUID()}.json`);
    writeFileSync(exportFile, JSON.stringify(exported.json));
    try {
      expect(verifyAuditExport(exportFile)).toMatchObject({ ok: true, events: before, chainUnbroken: true, signatures: { failed: 0, unknownKey: 0 } });
    } finally {
      unlinkSync(exportFile);
    }
    const last = (await ledger.query({ limit: 1 }))[0]!;
    expect([last.eventType, last.actorId, last.action]).toEqual(['audit_exported', 'root.operator', 'export_audit_ledger']);
    expect((await ledger.verifyChain()).eventsChecked).toBe(before + 1);
    for (const [who, roles] of [['alice', ['admin']], ['bob', ['assessor']], ['root.operator', ['assessor']], ['root', ['admin']]] as Array<[string, Role[]]>) {
      expect((await call(who, roles, 'GET', '/audit/export')).status, who).toBe(403);
    }
    expect((await ledger.verifyChain()).eventsChecked).toBe(before + 1); // a refused request exports nothing and records no export

    // Legal holds: the installation's administrators place and release them; a tenant's administrator cannot,
    // and naming a tenant in the body gives nobody anything.
    for (const [who, roles] of [['alice', ['admin']], ['mallory', ['admin']], ['nobody.known', ['admin']]] as [string, Role[]][]) {
      expect((await call(who, roles, 'POST', '/audit/holds', { reason: 'mine' })).status, who).toBe(403);
      expect((await call(who, roles, 'GET', '/audit/holds')).status, who).toBe(403);
    }
    expect((await call('root.operator', ['admin'], 'POST', '/audit/holds', {})).status).toBe(400);
    expect((await call('root.operator', ['admin'], 'POST', '/audit/holds', { reason: 'x', placedBy: 'someone.else' })).status).toBe(400);
    const placed = await call('root.operator', ['admin'], 'POST', '/audit/holds', { reason: 'Matter 12' });
    expect([placed.status, placed.json.hold.tenantId, placed.json.hold.placedBy, placed.json.hold.releasedAt]).toEqual([201, null, 'root.operator', null]);
    expect((await call('root.operator', ['admin'], 'GET', '/audit/holds')).json.holds.map((h: { holdId: string }) => h.holdId)).toEqual([placed.json.hold.holdId]);
    expect((await call('alice', ['admin'], 'POST', `/audit/holds/${placed.json.hold.holdId}/release`)).status).toBe(403);
    const released = await call('root.operator', ['admin'], 'POST', `/audit/holds/${placed.json.hold.holdId}/release`);
    expect([released.status, released.json.hold.releasedBy]).toEqual([200, 'root.operator']);
    expect((await call('root.operator', ['admin'], 'POST', `/audit/holds/${placed.json.hold.holdId}/release`)).status).toBe(409);
    expect((await call('root.operator', ['admin'], 'POST', '/audit/holds/hold_nope/release')).status).toBe(404);
    expect((await ledger.query({ limit: 2 })).map((e) => e.eventType).sort()).toEqual(['legal_hold_placed', 'legal_hold_released']);

    // A tenant's own copy: its events only, whoever asks from that tenant; it verifies by itself; and the
    // taking of it is an event of that tenant.
    const tenantCopy = await call('bob', ['assessor'], 'GET', '/tenant/audit/export');
    expect(tenantCopy.status).toBe(200);
    const copied = tenantCopy.json.events as Array<{ tenantId?: string; actorId: string }>;
    expect(copied.length).toBeGreaterThan(0);
    expect(new Set(copied.map((e) => e.tenantId))).toEqual(new Set([tenantCopy.json.tenantId]));
    expect(copied.some((e) => e.actorId === 'mallory')).toBe(false);
    const theirCopy = await call('mallory', ['assessor'], 'GET', '/tenant/audit/export');
    expect(theirCopy.json.tenantId).not.toBe(tenantCopy.json.tenantId);
    expect((theirCopy.json.events as Array<{ tenantId?: string }>).every((e) => e.tenantId === theirCopy.json.tenantId)).toBe(true);
    const tenantFile = join(tmpdir(), `aegis-tenant-export-${randomUUID()}.json`);
    writeFileSync(tenantFile, JSON.stringify(tenantCopy.json));
    try {
      expect(verifyAuditExport(tenantFile)).toMatchObject({ ok: true, events: copied.length, chainUnbroken: null, tenantSequence: { unbroken: true }, signatures: { failed: 0, unknownKey: 0 } });
    } finally {
      unlinkSync(tenantFile);
    }
    const taking = (await ledger.query({ limit: 2 })).map((e) => [e.eventType, e.actorId, e.action]);
    expect(taking).toContainEqual(['audit_exported', 'bob', 'export_tenant_audit_events']);
    // The tenant's own checkpoint: its number only, signed; a copy taken now reaches it, an older copy may not.
    const tenantCp = await call('bob', ['assessor'], 'GET', '/tenant/audit/checkpoint');
    expect([tenantCp.status, tenantCp.json.checkpoint.kind, tenantCp.json.checkpoint.tenantId]).toEqual([200, 'tenant', tenantCopy.json.tenantId]);
    expect(Object.keys(tenantCp.json.checkpoint).sort()).toEqual(['kind', 'lastEventId', 'signature', 'takenAt', 'tenantId', 'tenantSeq', 'version']);
    const cpFile = join(tmpdir(), `aegis-tenant-cp-${randomUUID()}.json`);
    const olderCopy = join(tmpdir(), `aegis-tenant-older-${randomUUID()}.json`);
    const newerCopy = join(tmpdir(), `aegis-tenant-newer-${randomUUID()}.json`);
    writeFileSync(cpFile, JSON.stringify(tenantCp.json.checkpoint));
    writeFileSync(olderCopy, JSON.stringify(tenantCopy.json)); // taken before its own taking was recorded
    writeFileSync(newerCopy, JSON.stringify((await call('bob', ['assessor'], 'GET', '/tenant/audit/export')).json));
    try {
      expect(verifyAuditExport(newerCopy, { checkpointFile: cpFile })).toMatchObject({ ok: true, checkpoint: 'holds' });
      const older = verifyAuditExport(olderCopy, { checkpointFile: cpFile });
      expect([older.ok, older.checkpoint]).toEqual([false, 'does_not_hold']);
      expect(older.problems.join(' ')).toMatch(/events are missing from the end of the copy/);
    } finally {
      for (const f of [cpFile, olderCopy, newerCopy]) unlinkSync(f);
    }
    expect((await call('mallory', ['assessor'], 'GET', '/tenant/audit/checkpoint')).json.checkpoint.tenantId).not.toBe(tenantCopy.json.tenantId);
    expect((await call('bob', ['operator'], 'GET', '/tenant/audit/checkpoint')).status).toBe(403);
    expect((await call('bob', ['operator'], 'GET', '/tenant/audit/export')).status).toBe(403);
    expect((await call('carol-not-registered', ['assessor'], 'GET', '/tenant/audit/export')).status).toBe(403);
    expect((await call('bob', ['assessor'], 'GET', `/audit/verify?from=${system.eventId}&from=x`)).status).toBe(400);
    // What the range may be, word for word: one event id each, of letters, digits, _ and -, up to 128 long.
    const invalid = { error: 'invalid_range', message: 'from and to must each be one event id' };
    for (const query of ['from=', 'to=', 'from=a%20b', 'to=a.b', `from=${'a'.repeat(129)}`, 'from[x]=a', `to=${system.eventId}&to=${system.eventId}`, `from=${system.eventId}&to=`]) {
      const res = await call('bob', ['assessor'], 'GET', `/audit/verify?${query}`);
      expect([query.slice(0, 40), res.status, res.json]).toEqual([query.slice(0, 40), 400, invalid]);
    }
    // An id of the longest length is read (and found or not by the ledger); a parameter the route does not name decides nothing.
    expect((await call('bob', ['assessor'], 'GET', `/audit/verify?from=${'a'.repeat(128)}`)).status).not.toBe(400);
    expect((await call('bob', ['assessor'], 'GET', '/audit/verify?tenantId=tenant-b&unknown=1')).status).toBe(200);
    expect((await call('carol-not-registered', ['assessor'], 'GET', '/audit/verify')).status).toBe(403);
    expect(mine.every((e) => ['alice', 'bob'].includes(e.actorId) || e.intentId === intentId)).toBe(true);
    expect(theirs.every((e) => e.actorId === 'mallory')).toBe(true); // nothing of tenant-a
    expect(theirs.some((e) => e.intentId === intentId)).toBe(false);
    expect(await events('mallory', `&intentId=${intentId}`)).toEqual([]);
    expect((await call('carol-not-registered', ['assessor'], 'GET', '/audit/events')).status).toBe(403);

    const workflow = (await call('bob', all, 'GET', `/workflows/${workflowId}`)).json.workflow;
    expect(workflow.status).not.toBe('cancelled');
    expect((await call('alice', ['operator'], 'POST', `/workflows/${workflowId}/cancel`, {})).status).toBe(200);
  });

  it('installation settings are for the installation\'s operators, not for a tenant\'s administrator', async () => {
    const installation: [string, string, unknown?][] = [
      ['GET', '/settings'], ['GET', '/feature-flags'], ['POST', '/feature-flags', { flag: 'x', enabled: true }], ['GET', '/metrics'],
      ['GET', '/health/identity'], ['GET', '/cloud/status'], ['GET', '/channels/status'], ['GET', '/settings/models'], ['GET', '/builds'],
    ];
    for (const [method, path, body] of installation) {
      const tenantAdmin = await call('alice', ['admin'], method, path, body);
      expect([tenantAdmin.status, tenantAdmin.json.code], `alice ${method} ${path}`).toEqual([403, 'installation_operator_required']);
    }
    // The operator is named in configuration and belongs to no tenant.
    for (const path of ['/settings', '/feature-flags']) {
      expect((await call('root.operator', ['admin'], 'GET', path)).status, `root.operator GET ${path}`).toBe(200);
    }
    // Being named there gives no role the token lacks, and no tenant's data.
    expect((await call('root.operator', ['operator'], 'GET', '/settings')).status).toBe(403);
    expect((await call('root.operator', ['admin'], 'GET', '/compliance/ropa')).status).toBe(403);
    expect((await call('root.operator', ['admin'], 'GET', '/operations')).status).toBe(403);
  });

  it('on the older routes a role must be given by the registry as well as the token', async () => {
    const { getMetricsRegistry } = await import('../../src/observability/metrics.js');
    const turnedAway = () => Number(/^aegis_requests_turned_away_total\{reason="role_missing"\} (\d+)$/m.exec(getMetricsRegistry().renderPrometheus())?.[1] ?? 0);
    const before = turnedAway();
    expect((await call('alice', ['operator'], 'GET', '/registry/adapters')).status).toBe(200);
    expect(turnedAway()).toBe(before);
    setPrincipalRoles('tenant-a', 'alice', ['approver'], 'no longer an operator', new Date().toISOString());
    // The same token, a moment later.
    const rules = await call('alice', ['operator'], 'GET', '/registry/adapters');
    expect([rules.status, rules.json.code]).toEqual([403, 'role_missing']);
    const intent = await call('alice', ['operator'], 'POST', '/intents', { text: 'list all S3 buckets' });
    expect([intent.status, intent.json.code]).toEqual([403, 'role_missing']);
    // Each is counted, by the reason it was turned away for.
    expect(turnedAway()).toBe(before + 2);
    // A token claiming admin does not make up for it; a role she does hold still works.
    expect((await call('alice', ['admin'], 'POST', '/intents', { text: 'list all S3 buckets' })).status).toBe(403);
    expect((await call('alice', ['approver'], 'GET', '/registry/adapters')).status).toBe(200);
    // Someone the registry does not know reaches nothing, shared reference data included.
    for (const path of ['/policy/rules', '/compliance/controls', '/integrations/tools', '/registry/adapters']) {
      const res = await call('carol-not-registered', ['admin'], 'GET', path);
      expect([res.status, res.json.code], path).toEqual([403, 'unknown_principal']);
    }
  });

  it('the legacy plan-execute route refuses a governed plan, approved or not', async () => {
    const op = (await call('alice', ['operator'], 'POST', '/operations/releases', release())).json.operation;
    const before = await call('alice', ['operator'], 'POST', `/plans/${op.planId}/execute`, {});
    expect([before.status, before.json.code]).toEqual([409, 'governed_plan']);
    await call('bob', ['approver'], 'POST', `/operations/${op.operationId}/decision`, { decision: 'approved', planDigest: op.planDigest });
    const after = await call('bob', ['admin'], 'POST', `/plans/${op.planId}/execute`, {});
    expect([after.status, after.json.code]).toEqual([409, 'governed_plan']);
    // Both refusals are on record, each with who asked.
    expect(queryAll<{ actor_id: string; error_code: string }>('SELECT actor_id, error_code FROM audit_events WHERE plan_id = ? AND event_type = ? AND success = 0 ORDER BY rowid', [op.planId, 'workflow_started']))
      .toEqual([{ actor_id: 'alice', error_code: 'governed_plan' }, { actor_id: 'bob', error_code: 'governed_plan' }]);
    expect(running.fixture.stats().writeRequests).toBe(0);
  });
});

describe('tenant registry API (Enterprise M2)', () => {
  beforeEach(async () => {
    await start(true);
    bootstrapTenant({ tenantId: 'northwind', displayName: 'Northwind (synthetic)', adminId: 'ada.admin', adminName: 'Ada Admin' }, new Date().toISOString());
  });
  afterEach(stop);

  it('needs the admin role, a registration, and stays inside the caller\'s tenant', async () => {
    expect((await call('ada.admin', ['operator', 'approver', 'assessor'], 'GET', '/tenant/principals')).status).toBe(403);
    expect((await call('ghost', ['admin'], 'GET', '/tenant/principals')).json.code).toBe('unknown_principal');
    expect((await call('ada.admin', ['admin'], 'GET', '/tenant/principals')).json.principals.map((p: any) => p.principalId)).toEqual(['ada.admin']);
    // alice belongs to tenant-a: invisible and untouchable from northwind, with the same answer as a missing id.
    const theirs = await call('ada.admin', ['admin'], 'POST', '/tenant/principals/alice/suspend', { reason: 'not mine' });
    const missing = await call('ada.admin', ['admin'], 'POST', '/tenant/principals/nobody-here/suspend', { reason: 'not mine' });
    expect([theirs.status, theirs.json.code, theirs.json.error]).toEqual([missing.status, missing.json.code, missing.json.error]);
    expect(theirs.status).toBe(404);
  });

  it('every route that names a body schema for the API reference refuses a body that schema does not allow', async () => {
    const named = routeFacts(createRouter(auth)).filter((f) => f.schemas?.body);
    expect(named.length).toBe(32);
    const everyRole: Role[] = ['admin', 'operator', 'approver', 'assessor', 'policy_author'];
    const answers: Record<string, unknown> = {};
    for (const f of named) {
      // Every one of these schemas is strict, so a field it does not name is refused.
      const r = await call('ada.admin', everyRole, f.method, f.path.replace(/:[A-Za-z0-9_]+/g, 'no-such-id'), { notInTheSchema: true });
      if (r.status !== 400 || r.json.code !== 'invalid_request') answers[`${f.method} ${f.path}`] = [r.status, r.json.code, r.json.error];
    }
    // The older routes refuse it too, with their older answers: another code, or for one route none. Some are for the
    // installation's operators, and refuse a tenant's administrator before they read the body.
    const installationOnly = [403, 'installation_operator_required', "This is an installation setting; only the installation's operators may use it"];
    expect(answers).toEqual({
      'POST /intents': [400, 'validation_error', 'Validation error'],
      'POST /workflows/:workflowId/approve': [400, 'validation_error', 'Validation error'],
      'POST /workflows/:workflowId/resolve-step': [400, 'validation_error', 'Validation error'],
      'POST /compliance/ropa': [400, undefined, 'Invalid payload'],
      'POST /audit/holds': installationOnly,
      'POST /feature-flags': installationOnly,
      'POST /build': installationOnly,
      'POST /cloud/test': installationOnly,
      'POST /channels/test': installationOnly,
      'POST /audit/checkpoint/check': installationOnly,
      'POST /settings/ollama/pull': installationOnly,
      'POST /settings/test-llm': installationOnly,
    });
  });

  it('an administrator reads the inventory of their own tenant\'s agents; nobody reads another tenant\'s', async () => {
    const admin = (method: string, path: string, body?: unknown) => call('ada.admin', ['admin'], method, path, body);
    expect((await admin('GET', '/tenant/agents')).json).toMatchObject({ schema: 'aegis.agent-inventory/v1', tenantId: 'northwind', agents: [], counts: { agents: 0 } });
    await admin('POST', '/tenant/users', { principalId: 'rita.requester', displayName: 'Rita', roles: ['operator'] });
    await admin('PUT', '/tenant/agents', { principalId: 'northwind-bot', displayName: 'Northwind bot', ownerId: 'rita.requester', scopes: [], delegators: ['rita.requester'], purpose: 'Synthetic' });
    const mine = await admin('GET', '/tenant/agents?tenantId=tenant-a');
    expect(mine.status).toBe(200);
    expect(mine.json.tenantId).toBe('northwind');
    expect(mine.json.agents).toEqual([expect.objectContaining({ agentId: 'northwind-bot', ownerId: 'rita.requester', gaps: ['accountable_team_not_stated', 'not_approved'], standingProblem: expect.objectContaining({ code: 'agent_not_active' }) })]);
    // tenant-a's administrator sees tenant-a's agents and not this one.
    const theirs = await call('alice', ['admin'], 'GET', '/tenant/agents');
    expect(theirs.json.tenantId).toBe('tenant-a');
    expect(JSON.stringify(theirs.json)).not.toContain('northwind-bot');
    expect((await call('ada.admin', ['operator', 'approver', 'assessor'], 'GET', '/tenant/agents')).status).toBe(403);
    expect((await call('ghost', ['admin'], 'GET', '/tenant/agents')).json.code).toBe('unknown_principal');
  });

  it('changes a user\'s roles, and a removed role stops the same token at once', async () => {
    const admin = (method: string, path: string, body?: unknown) => call('ada.admin', ['admin'], method, path, body);
    await admin('POST', '/tenant/users', { principalId: 'rita.requester', displayName: 'Rita', roles: ['operator'] });
    await admin('PUT', '/tenant/agents', { principalId: 'deploy-bot', displayName: 'Deploy bot', ownerId: 'rita.requester', scopes: ['release:deploy:billing-api:staging'], delegators: ['rita.requester'] });
    await admin('POST', '/tenant/agents/deploy-bot/approve', { reason: 'reviewed' });
    await admin('POST', '/tenant/agents/deploy-bot/activate', { reason: 'go live' });
    await admin('PUT', '/tenant/targets', { project: 'payments', service: 'billing-api', environment: 'staging', owner: 'payments-team', accountableTeam: 'platform', allowedArtifacts: [ARTIFACTS.current, ARTIFACTS.next] });
    const ask = (key: string) => call('rita.requester', ['operator'], 'POST', '/operations/releases', release({ agentId: 'deploy-bot', idempotencyKey: key }));
    expect((await ask('m2-roles-route-1')).json.operation.state).toBe('pending_review');

    const removed = await admin('PUT', '/tenant/principals/rita.requester/roles', { roles: ['assessor'], reason: 'moved to audit' });
    expect([removed.status, removed.json.principal.roles]).toEqual([200, ['assessor']]);
    expect((await ask('m2-roles-route-2')).status).toBe(403);
    expect((await call('rita.requester', ['operator', 'admin'], 'GET', '/tenant/principals')).status).toBe(403); // a token cannot grant itself admin

    expect((await admin('PUT', '/tenant/principals/rita.requester/roles', { roles: ['root'], reason: 'not a role' })).status).toBe(400);
    expect((await admin('PUT', '/tenant/principals/rita.requester/roles', { roles: ['operator'] })).status).toBe(400);
    expect((await admin('PUT', '/tenant/principals/ada.admin/roles', { roles: [], reason: 'self' })).status).toBe(403);
    expect((await admin('PUT', '/tenant/principals/alice/roles', { roles: ['admin'], reason: 'other tenant' })).status).toBe(404);
    expect((await call('rita.requester', ['operator'], 'PUT', '/tenant/principals/rita.requester/roles', { roles: ['operator'], reason: 'self service' })).status).toBe(403);

    expect((await admin('PUT', '/tenant/principals/rita.requester/roles', { roles: ['operator'], reason: 'back on the team' })).status).toBe(200);
    expect((await ask('m2-roles-route-3')).status).toBe(201);
    const listed = (await admin('GET', '/tenant/principals')).json.principals.find((p: any) => p.principalId === 'rita.requester');
    expect(listed.roles).toEqual(['operator']);
    expect(running.fixture.stats().writeRequests).toBe(0);
  });

  it('an agent that requires its credential: issued once over the API, needed on the request, revocable', async () => {
    const admin = (method: string, path: string, body?: unknown) => call('ada.admin', ['admin'], method, path, body);
    await admin('POST', '/tenant/users', { principalId: 'rita.requester', displayName: 'Rita', roles: ['operator'] });
    const agent = { principalId: 'deploy-bot', displayName: 'Deploy bot', ownerId: 'rita.requester', scopes: ['release:deploy:billing-api:staging'], delegators: ['rita.requester'], credentialRequired: true };
    expect((await admin('PUT', '/tenant/agents', agent)).json.principal.credentialRequired).toBe(true);
    await admin('POST', '/tenant/agents/deploy-bot/approve', { reason: 'reviewed' });
    await admin('POST', '/tenant/agents/deploy-bot/activate', { reason: 'go live' });
    await admin('PUT', '/tenant/targets', { project: 'payments', service: 'billing-api', environment: 'staging', owner: 'payments-team', accountableTeam: 'platform', allowedArtifacts: [ARTIFACTS.current, ARTIFACTS.next] });
    const ask = (key: string, extra: Record<string, unknown> = {}) => call('rita.requester', ['operator'], 'POST', '/operations/releases', release({ agentId: 'deploy-bot', idempotencyKey: key, ...extra }));

    const refused = await ask('m2-agent-cred-1');
    expect([refused.status, refused.json.code]).toEqual([403, 'agent_credential_invalid']);

    expect((await call('rita.requester', ['operator'], 'POST', '/tenant/agents/deploy-bot/credentials', {})).status).toBe(403);
    expect((await admin('POST', '/tenant/agents/deploy-bot/credentials', { ttlMinutes: 100000 })).status).toBe(400);
    expect((await call('alice', ['admin'], 'POST', '/tenant/agents/deploy-bot/credentials', {})).status).toBe(404); // another tenant
    const issued = await admin('POST', '/tenant/agents/deploy-bot/credentials', { ttlMinutes: 30 });
    expect(issued.status).toBe(201);
    const { credential, record } = issued.json;

    const accepted = await ask('m2-agent-cred-2', { agentCredential: credential });
    expect([accepted.status, accepted.json.operation.state]).toEqual([201, 'pending_review']);
    expect(JSON.stringify(accepted.json)).not.toContain(credential);
    const listed = await admin('GET', '/tenant/agents/deploy-bot/credentials');
    expect(listed.json.credentials).toEqual([record]);
    expect(JSON.stringify(listed.json)).not.toContain(credential);

    const revoked = await admin('POST', `/tenant/agents/deploy-bot/credentials/${record.credentialId}/revoke`, { reason: 'rotated' });
    expect([revoked.status, revoked.json.credential.revokedBy]).toEqual([200, 'ada.admin']);
    expect((await ask('m2-agent-cred-3', { agentCredential: credential })).status).toBe(403);
    expect(running.fixture.stats().writeRequests).toBe(0);
  });

  it('a delegator grants a colleague the agent for a while over the API, and revoking ends it', async () => {
    const admin = (method: string, path: string, body?: unknown) => call('ada.admin', ['admin'], method, path, body);
    const rita = (method: string, path: string, body?: unknown) => call('rita.requester', ['operator'], method, path, body);
    const omar = (method: string, path: string, body?: unknown) => call('omar.oncall', ['operator'], method, path, body);
    for (const id of ['rita.requester', 'omar.oncall']) await admin('POST', '/tenant/users', { principalId: id, displayName: id, roles: ['operator'] });
    await admin('PUT', '/tenant/agents', { principalId: 'deploy-bot', displayName: 'Deploy bot', ownerId: 'rita.requester', scopes: ['release:deploy:billing-api:staging'], delegators: ['rita.requester'] });
    await admin('POST', '/tenant/agents/deploy-bot/approve', { reason: 'reviewed' });
    await admin('POST', '/tenant/agents/deploy-bot/activate', { reason: 'go live' });
    await admin('PUT', '/tenant/targets', { project: 'payments', service: 'billing-api', environment: 'staging', owner: 'payments-team', accountableTeam: 'platform', allowedArtifacts: [ARTIFACTS.current, ARTIFACTS.next] });
    const ask = (key: string) => omar('POST', '/operations/releases', release({ agentId: 'deploy-bot', idempotencyKey: key }));

    expect((await ask('m2-delegation-route-0')).json.operation).toMatchObject({ state: 'denied', reasonCode: 'delegation_missing' });
    const body = { agentId: 'deploy-bot', granteeId: 'omar.oncall', scopes: ['release:deploy:billing-api:staging'], reason: 'on call this week' };
    expect((await omar('POST', '/delegations', { ...body, granteeId: 'rita.requester' })).status).toBe(403); // holds nothing to give
    expect((await rita('POST', '/delegations', { ...body, grantorId: 'ada.admin' })).status).toBe(400); // who grants is the caller, never a field
    const granted = await rita('POST', '/delegations', body);
    expect([granted.status, granted.json.grant.grantorId, granted.json.grant.depth]).toEqual([201, 'rita.requester', 1]);
    expect((await ask('m2-delegation-route-1')).json.operation.state).toBe('pending_review');
    expect((await omar('GET', '/delegations')).json.grants.map((g: { effective: string[] }) => g.effective)).toEqual([['release:deploy:billing-api:staging']]);

    const id = granted.json.grant.grantId;
    expect((await omar('POST', `/delegations/${id}/revoke`, { reason: 'not mine to revoke' })).status).toBe(404);
    expect((await call('alice', ['admin'], 'POST', `/delegations/${id}/revoke`, { reason: 'other tenant' })).status).toBe(404);
    expect((await rita('POST', `/delegations/${id}/revoke`, { reason: 'week is over' })).json.grant.revokedBy).toBe('rita.requester');
    expect((await ask('m2-delegation-route-2')).json.operation).toMatchObject({ state: 'denied', reasonCode: 'delegation_missing' });
  });

  it('a policy author proposes a release freeze over the API and a different administrator approves it', async () => {
    const ada = (method: string, path: string, body?: unknown) => call('ada.admin', ['admin'], method, path, body);
    await ada('POST', '/tenant/users', { principalId: 'pat.policy', displayName: 'Pat', roles: ['policy_author'] });
    await ada('POST', '/tenant/users', { principalId: 'rita.requester', displayName: 'Rita', roles: ['operator'] });
    const pat = (method: string, path: string, body?: unknown) => call('pat.policy', ['policy_author'], method, path, body);

    const refused = await call('rita.requester', ['operator'], 'POST', '/tenant/policy/changes', { releaseFreeze: true, reason: 'not my duty' });
    expect(refused.status).toBe(403);
    expect((await pat('POST', '/tenant/policy/changes', { releaseFreeze: true, reason: 'x', approvedBy: 'ada.admin' })).status).toBe(400);
    const proposed = await pat('POST', '/tenant/policy/changes', { releaseFreeze: true, reason: 'year-end freeze' });
    expect([proposed.status, proposed.json.change.status, proposed.json.change.proposedBy]).toEqual([201, 'pending', 'pat.policy']);
    const id = proposed.json.change.changeId;
    expect((await pat('POST', `/tenant/policy/changes/${id}/approve`, {})).status).toBe(403);
    expect((await call('alice', ['admin'], 'POST', `/tenant/policy/changes/${id}/approve`, {})).status).toBe(404); // another tenant
    expect((await pat('GET', '/tenant/policy')).json.policy).toMatchObject({ version: 0, releaseFreeze: false });

    const approved = await ada('POST', `/tenant/policy/changes/${id}/approve`, {});
    expect([approved.status, approved.json.policy.version, approved.json.policy.releaseFreeze]).toEqual([200, 1, true]);
    expect((await call('rita.requester', ['operator'], 'GET', '/tenant/policy')).json.policy.releaseFreeze).toBe(true);
    expect((await pat('GET', '/tenant/policy/changes')).json.changes.map((c: { status: string }) => c.status)).toEqual(['approved']);
    expect((await call('alice', ['admin'], 'GET', '/tenant/policy')).json.policy).toMatchObject({ version: 0, releaseFreeze: false });
  });

  it('a tenant sees what the installation declares, enables an operation by a two-person change, and is told when the declaration has changed', async () => {
    const ada = (method: string, path: string, body?: unknown) => call('ada.admin', ['admin'], method, path, body);
    await ada('POST', '/tenant/users', { principalId: 'pat.policy', displayName: 'Pat', roles: ['policy_author'] });
    const pat = (method: string, path: string, body?: unknown) => call('pat.policy', ['policy_author'], method, path, body);
    const declare = (path: string) => setNamedOperations(parseNamedOperations({ operations: [
      { id: 'orders.add_note', description: 'Add a note to an order', owner: 'ops', origin: 'https://orders.example.com', method: 'POST', path, effect: 'write',
        parameters: { text: { type: 'string', in: 'body' } }, credential: { secret: 'orders_api_token' } },
    ] }));
    try {
      declare('/notes');
      const listed = (await pat('GET', '/tenant/operations')).json.operations;
      expect(listed).toEqual([{
        id: 'orders.add_note', description: 'Add a note to an order', owner: 'ops', effect: 'write', method: 'POST', origin: 'https://orders.example.com', path: '/notes',
        usesCredential: true, dataClasses: [], parameters: ['text'], digest: expect.stringMatching(/^[0-9a-f]{64}$/), verifiedBy: null, fixedHeaders: {}, enabled: false, reviewed: false,
      }]);
      expect(JSON.stringify(listed)).not.toContain('orders_api_token'); // which secret it carries is not shown

      expect((await pat('POST', '/tenant/policy/changes', { enabledOperations: ['orders.cancel'], reason: 'not declared' })).status).toBe(400);
      const proposed = await pat('POST', '/tenant/policy/changes', { enabledOperations: ['orders.add_note'], reason: 'order desk' });
      expect(proposed.json.change.changes.enabledOperationDigests).toEqual({ 'orders.add_note': listed[0].digest });
      expect((await ada('POST', `/tenant/policy/changes/${proposed.json.change.changeId}/approve`, {})).status).toBe(200);
      expect((await pat('GET', '/tenant/operations')).json.operations[0]).toMatchObject({ enabled: true, reviewed: true });
      expect((await call('alice', ['admin'], 'GET', '/tenant/operations')).json.operations[0]).toMatchObject({ enabled: false, reviewed: false }); // another tenant

      declare('/v2/notes'); // the installation changes where the operation sends
      const after = (await pat('GET', '/tenant/operations')).json.operations[0];
      expect(after).toMatchObject({ path: '/v2/notes', enabled: true, reviewed: false });
      expect(after.digest).not.toBe(listed[0].digest);
    } finally {
      setNamedOperations([]);
    }
  });

  it('held workflows are listed for their own tenant only', async () => {
    const now = new Date().toISOString();
    const intentId = generateIntentId();
    const planId = generatePlanId();
    const stepId = `step_${randomUUID()}`;
    const steps = [{
      stepId, planId, sequenceNumber: 0, action: 'charge', description: 'A write', toolAdapter: 'http', parameters: {}, sideEffect: true, dependencies: [],
      requiredCapabilities: [], idempotencyKey: `idem-${planId}`, estimatedCost: 0, estimatedDuration: 1, riskLevel: 'low', approvalRequired: false, timeout: 1000,
    }];
    const plan = { planId, intentId, version: 1, createdAt: now, updatedAt: now, steps, totalEstimatedCost: 0, totalEstimatedDuration: 0, riskLevel: 'low', approvalRequired: false, checksum: 'test-checksum' } as PlanManifest;
    execute(
      `INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, confidence, created_at, updated_at)
       VALUES (?, 'alice', 'test', ?, 'low', 'internal', '{}', 0.9, ?, ?)`, [intentId, JSON.stringify({ intentId, userId: 'alice' }), now, now]);
    execute(
      `INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at)
       VALUES (?, ?, 1, ?, 0, 0, 'low', 0, 'test-checksum', ?, ?)`, [planId, intentId, JSON.stringify(steps), now, now]);
    const workflowId = (await getWorkflowEngine().createWorkflow(plan)).workflowId;
    execute("UPDATE workflows SET status = 'paused', current_step_id = ?, error = 'outcome_uncertain: connection lost' WHERE workflow_id = ?", [stepId, workflowId]);
    execute(
      "INSERT INTO step_attempts (attempt_id, workflow_id, step_id, operation_id, attempt, writes, state, started_at) VALUES (?, ?, ?, 'op', 1, 1, 'uncertain', ?)",
      [randomUUID(), workflowId, stepId, now]);
    const ids = async (sub: string) => {
      const res = await call(sub, ['approver'], 'GET', '/workflows/held');
      return { status: res.status, ids: (res.json?.held ?? []).map((h: { workflowId: string }) => h.workflowId) as string[] };
    };
    expect((await ids('bob')).ids).toContain(workflowId); // alice's tenant

    // The same through the CLI: listed for bob, and bob can say what he found. A choice has to be made.
    const run = async (sub: string, ...args: string[]) => {
      process.env['AEGIS_TOKEN'] = issueDevToken(auth, 'test', { sub, roles: ['approver', 'operator'] });
      process.env['AEGIS_API_URL'] = base;
      const out: string[] = [];
      const program = new Command().exitOverride();
      registerReleaseCommands(program, (line) => out.push(line));
      try { await program.parseAsync(['held', ...args], { from: 'user' }); } finally { delete process.env['AEGIS_TOKEN']; delete process.env['AEGIS_API_URL']; }
      return out.join('\n');
    };
    expect(await run('bob', 'list')).toContain(`${workflowId} at step ${stepId}, sent ${now}: outcome_uncertain: connection lost`);
    expect(await run('ada.admin', 'list')).not.toContain(workflowId);
    // One held for a missing audit record is listed as to be resumed, and `held resume` resumes it.
    const second = (await getWorkflowEngine().createWorkflow(plan)).workflowId;
    execute("UPDATE workflows SET status = 'paused', current_step_id = ?, completed_steps = ?, error = 'evidence_not_recorded: no audit record' WHERE workflow_id = ?", [stepId, JSON.stringify([stepId]), second]);
    execute(
      `INSERT INTO step_executions (execution_id, workflow_id, step_id, status, inputs, outputs, started_at, completed_at, duration_ms, cost_incurred)
       VALUES (?, ?, ?, 'completed', '{"parameters":{},"dlpFindings":[]}', '{}', ?, ?, 1, 0)`, [randomUUID(), second, stepId, now, now]);
    expect(await run('bob', 'list')).toMatch(new RegExp(`${second} at step ${stepId}, held \\S+, to be resumed \\(aegis held resume\\): evidence_not_recorded: no audit record`));
    expect(await run('alice', 'resume', second)).toBe('The workflow is now completed.');
    expect(await run('bob', 'list')).not.toContain(second);
    await expect(run('bob', 'resolve', workflowId, '--note', 'checked')).rejects.toThrow(/exactly one/);
    await expect(run('bob', 'resolve', workflowId, '--happened', '--did-not-happen', '--note', 'checked')).rejects.toThrow(/exactly one/);
    await expect(run('alice', 'resolve', workflowId, '--did-not-happen', '--note', 'my own')).rejects.toThrow(/requester/);
    const other = await ids('ada.admin'); // another tenant
    expect(other.status).toBe(200);
    expect(other.ids).not.toContain(workflowId);
    expect((await ids('carol-not-registered')).status).toBe(403);
    // And the other tenant cannot resolve it: the answer a missing workflow gets.
    expect((await call('ada.admin', ['approver'], 'POST', `/workflows/${workflowId}/resolve-step`, { happened: true, note: 'not mine' })).status).toBe(404);
    expect(await run('bob', 'resolve', workflowId, '--did-not-happen', '--note', 'nothing on the provider side')).toMatch(/^Recorded\. The workflow is now failed: Step .* did not happen, as found by bob\.$/);
    expect(await run('bob', 'list')).not.toContain(workflowId);
  });

  it('a tenant reads its own measured model usage and nobody else\'s', async () => {
    const day = new Date().toISOString().slice(0, 10);
    const adas = (await call('ada.admin', ['admin'], 'GET', '/tenant/policy')).json.policy.tenantId as string;
    const alices = (await call('alice', ['admin'], 'GET', '/tenant/policy')).json.policy.tenantId as string;
    expect(adas).not.toBe(alices);
    recordModelUsage({ tenantId: adas, provider: 'ollama', model: 'llama3', purpose: 'plan', usage: { inputTokens: 11, outputTokens: 5 } });
    recordModelUsage({ tenantId: adas, provider: 'ollama', model: 'llama3', purpose: 'plan', usage: null });
    recordModelUsage({ tenantId: alices, provider: 'anthropic', model: 'x', purpose: 'intent', usage: { inputTokens: 900, outputTokens: 90 } });
    recordModelUsage({ tenantId: null, provider: 'ollama', model: 'ops', purpose: 'build', usage: { inputTokens: 1, outputTokens: 1 } });
    const mine = await call('ada.admin', ['admin'], 'GET', '/tenant/model-usage');
    expect(mine.status).toBe(200);
    expect(mine.json.usage).toEqual([{ day, provider: 'ollama', model: 'llama3', purpose: 'plan', calls: 2, unreportedCalls: 1, inputTokens: 11, outputTokens: 5 }]);
    expect((await call('alice', ['admin'], 'GET', '/tenant/model-usage')).json.usage).toEqual([{ day, provider: 'anthropic', model: 'x', purpose: 'intent', calls: 1, unreportedCalls: 0, inputTokens: 900, outputTokens: 90 }]);
    expect((await call('nobody.known', ['admin'], 'GET', '/tenant/model-usage')).status).toBe(403);
  });

  it('a tenant reads its own model calls, one row per request sent, and nobody else\'s', async () => {
    const adas = (await call('ada.admin', ['admin'], 'GET', '/tenant/policy')).json.policy.tenantId as string;
    const alices = (await call('alice', ['admin'], 'GET', '/tenant/policy')).json.policy.tenantId as string;
    execute('DELETE FROM model_calls');
    const entry = { provider: 'synthetic', model: 'synthetic-small', purpose: 'plan', actorId: 'someone', outcome: 'answered' as const, messages: [], policyDecision: 'aegis.model/x/ALLOW' };
    const mine = recordModelCall({ ...entry, tenantId: adas, usage: { inputTokens: 10, outputTokens: 2 }, intentId: 'int_route_calls' });
    const unreported = recordModelCall({ ...entry, tenantId: adas, usage: null });
    const theirs = recordModelCall({ ...entry, tenantId: alices, usage: { inputTokens: 5, outputTokens: 5 } });
    recordModelCall({ ...entry, tenantId: null, usage: { inputTokens: 1, outputTokens: 1 } });

    const page = await call('ada.admin', ['assessor'], 'GET', `/tenant/model-calls?tenantId=${alices}`);
    expect(page.status).toBe(200);
    expect(page.json.calls.map((c: { callId: string }) => c.callId).sort()).toEqual([mine, unreported].sort());
    expect(page.json.calls.find((c: { callId: string }) => c.callId === unreported)).toMatchObject({ inputTokens: null, cost: { status: 'unknown', reason: 'tokens_not_reported' } });
    expect(page.json).toMatchObject({ schema: 'aegis.model-calls/v1', limits: { maxCalls: 100, callsRead: 2, stoppedAtLimit: false } });
    expect((await call('ada.admin', ['operator'], 'GET', '/tenant/model-calls?intentId=int_route_calls')).json.calls.map((c: { callId: string }) => c.callId)).toEqual([mine]);
    expect((await call('ada.admin', ['operator'], 'GET', '/tenant/model-calls?maxCalls=1')).json.limits).toEqual({ maxCalls: 1, callsRead: 1, stoppedAtLimit: true });
    expect((await call('alice', ['approver'], 'GET', '/tenant/model-calls')).json.calls.map((c: { callId: string }) => c.callId)).toEqual([theirs]);
    expect((await call('ada.admin', ['operator'], 'GET', '/tenant/model-calls?from=2020-01-01&to=2020-01-31')).json.calls).toEqual([]);
    for (const query of ['maxCalls=0', 'maxCalls=501', 'maxCalls=x', 'from=2026-12-31&to=2026-12-01', "intentId=a'--", 'intentId=a&intentId=b']) {
      expect((await call('ada.admin', ['operator'], 'GET', `/tenant/model-calls?${query}`)).json.code, query).toBe('validation_error');
    }
    expect((await call('nobody.known', ['admin'], 'GET', '/tenant/model-calls')).status).toBe(403);
    expect((await call('ada.admin', ['viewer' as never], 'GET', '/tenant/model-calls')).status).toBe(403);
  });

  it('a tenant reads what its own usage costs under the recorded rate cards; with no price the cost is unknown, never zero', async () => {
    const day = new Date().toISOString().slice(0, 10);
    const adas = (await call('ada.admin', ['admin'], 'GET', '/tenant/policy')).json.policy.tenantId as string;
    const alices = (await call('alice', ['admin'], 'GET', '/tenant/policy')).json.policy.tenantId as string;
    execute('DELETE FROM model_usage');
    execute('DELETE FROM rate_cards');
    recordModelUsage({ tenantId: adas, provider: 'synthetic', model: 'synthetic-small', purpose: 'plan', usage: { inputTokens: 2_000_000, outputTokens: 1_000_000 } });
    recordModelUsage({ tenantId: adas, provider: 'synthetic', model: 'not-on-the-card', purpose: 'plan', usage: { inputTokens: 7, outputTokens: 7 } });
    recordModelUsage({ tenantId: alices, provider: 'synthetic', model: 'synthetic-large', purpose: 'intent', usage: { inputTokens: 1_000_000, outputTokens: 0 } });

    // No card yet: nothing is priced and nothing reads as zero.
    const before = await call('ada.admin', ['operator'], 'GET', '/tenant/model-usage/cost');
    expect(before.status).toBe(200);
    expect(before.json).toMatchObject({ schema: 'aegis.model-usage-cost/v1', totals: [], complete: false, unknown: { rows: 2 } });
    expect(JSON.stringify(before.json)).not.toMatch(/"amount":"0(\.0+)?"/);

    const card = JSON.parse(readFileSync('tests/fixtures/rates/rate-card-synthetic.json', 'utf8')) as Record<string, unknown>;
    await recordRateCard({ ...card, effectiveFrom: '2026-01-01' }, 'local:test');
    const mine = await call('ada.admin', ['assessor'], 'GET', '/tenant/model-usage/cost?tenantId=' + alices);
    expect(mine.json.totals).toEqual([{ currency: 'XTS', amount: '0.45', rows: 1 }]);
    expect(mine.json.rows.map((r: { model: string; day: string; cost: { status: string } }) => [r.model, r.day, r.cost.status])).toEqual([['not-on-the-card', day, 'unknown'], ['synthetic-small', day, 'priced']]);
    expect(mine.json).toMatchObject({ complete: false, unknown: { rows: 1, calls: 1, inputTokens: 7, outputTokens: 7 } });
    expect(mine.json.note).toContain('not an invoice');
    const theirs = await call('alice', ['approver'], 'GET', '/tenant/model-usage/cost');
    expect(theirs.json).toMatchObject({ totals: [{ currency: 'XTS', amount: '3.00', rows: 1 }], complete: true });
    expect(JSON.stringify(theirs.json)).not.toContain('not-on-the-card');
    expect((await call('nobody.known', ['admin'], 'GET', '/tenant/model-usage/cost')).status).toBe(403);
    expect((await call('ada.admin', ['viewer' as never], 'GET', '/tenant/model-usage/cost')).status).toBe(403);
    execute('DELETE FROM rate_cards');
  });

  it('removing the admin role and retiring a user wait for a second administrator', async () => {
    const ada = (method: string, path: string, body?: unknown) => call('ada.admin', ['admin'], method, path, body);
    const cy = (method: string, path: string, body?: unknown) => call('cy.admin', ['admin'], method, path, body);
    for (const id of ['bea.admin', 'cy.admin']) await ada('POST', '/tenant/users', { principalId: id, displayName: id, roles: ['admin'] });
    await ada('POST', '/tenant/users', { principalId: 'rita.requester', displayName: 'Rita', roles: ['operator'] });

    const proposed = await ada('PUT', '/tenant/principals/bea.admin/roles', { roles: ['operator'], reason: 'leaving the admin group' });
    expect([proposed.status, proposed.json.proposal.status, proposed.json.principal.roles]).toEqual([202, 'pending', ['admin']]);
    const id = proposed.json.proposal.proposalId;
    expect((await ada('POST', `/tenant/proposals/${id}/confirm`, {})).status).toBe(403); // the proposer
    expect((await call('bea.admin', ['admin'], 'POST', `/tenant/proposals/${id}/confirm`, {})).status).toBe(403); // the subject
    expect((await call('rita.requester', ['operator'], 'POST', `/tenant/proposals/${id}/confirm`, {})).status).toBe(403);
    expect((await call('alice', ['admin'], 'POST', `/tenant/proposals/${id}/confirm`, {})).status).toBe(404); // another tenant
    expect((await call('bea.admin', ['admin'], 'GET', '/tenant/principals')).status).toBe(200); // still an administrator
    const confirmed = await cy('POST', `/tenant/proposals/${id}/confirm`, {});
    expect([confirmed.status, confirmed.json.principal.roles, confirmed.json.proposal.status]).toEqual([200, ['operator'], 'confirmed']);
    expect((await call('bea.admin', ['admin'], 'GET', '/tenant/principals')).status).toBe(403);
    expect((await cy('POST', `/tenant/proposals/${id}/confirm`, {})).status).toBe(409);

    const retire = await ada('POST', '/tenant/principals/rita.requester/retire', { reason: 'left the company' });
    expect([retire.status, retire.json.proposal.type, retire.json.principal.retiredAt]).toEqual([202, 'retire_user', null]);
    const rejected = await cy('POST', `/tenant/proposals/${retire.json.proposal.proposalId}/reject`, { reason: 'still here until Friday' });
    expect([rejected.status, rejected.json.proposal.status]).toEqual([200, 'rejected']);
    const again = await ada('POST', '/tenant/principals/rita.requester/retire', { reason: 'left the company' });
    expect((await cy('POST', `/tenant/proposals/${again.json.proposal.proposalId}/confirm`, {})).json.principal.status).toBe('suspended');
    expect((await ada('POST', '/tenant/principals/rita.requester/reactivate', { reason: 'rehired' })).status).toBe(409);
    expect((await ada('POST', '/tenant/users', { principalId: 'rita.requester', displayName: 'Another Rita' })).status).toBe(409);
    expect((await ada('POST', '/tenant/principals/ada.admin/retire', { reason: 'self' })).status).toBe(403);
    expect((await ada('GET', '/tenant/proposals')).json.proposals.map((p: any) => p.status)).toEqual(['confirmed', 'rejected', 'confirmed']);
  });

  it('a target takes a source repository and a commit on an allowlisted artifact, and gives them back', async () => {
    const admin = (method: string, path: string, body?: unknown) => call('ada.admin', ['admin'], method, path, body);
    const commit = 'a84d88e7554fc1fa21bcbc4efae3c782a70d2b9d';
    const sourceRepository = { provider: 'github', owner: 'acme', repo: 'billing-api' };
    const body = (over: Record<string, unknown> = {}) => ({
      project: 'payments', service: 'source-demo', environment: 'staging', owner: 'payments-team', accountableTeam: 'platform',
      allowedArtifacts: [ARTIFACTS.current, { ...ARTIFACTS.next, commit }], sourceRepository, ...over,
    });
    const put = await admin('PUT', '/tenant/targets', body());
    expect(put.status).toBe(200);
    expect(put.json.target).toMatchObject({ sourceRepository, allowedArtifacts: [ARTIFACTS.current, { ...ARTIFACTS.next, commit }] });
    const listed = (await admin('GET', '/tenant/targets')).json.targets.find((t: { service: string }) => t.service === 'source-demo');
    expect(listed).toMatchObject({ sourceRepository, allowedArtifacts: [ARTIFACTS.current, { ...ARTIFACTS.next, commit }] });

    // A short commit, a branch name, or a repository that is not a plain owner and name is refused.
    for (const bad of [
      { allowedArtifacts: [{ ...ARTIFACTS.next, commit: 'a84d88e' }] }, { allowedArtifacts: [{ ...ARTIFACTS.next, commit: 'main' }] },
      { sourceRepository: { ...sourceRepository, repo: '../other' } }, { sourceRepository: { ...sourceRepository, provider: 'elsewhere' } },
      { sourceRepository: { ...sourceRepository, url: 'https://example.invalid/x' } },
    ]) {
      expect((await admin('PUT', '/tenant/targets', body(bad))).status, JSON.stringify(bad)).toBe(400);
    }
    // And only an administrator of the tenant sets them.
    expect((await call('rita.requester', ['operator'], 'PUT', '/tenant/targets', body())).status).toBe(403);
  });

  it('registers a user, an agent and a target, then releases with them, and suspension stops the next one', async () => {
    const admin = (method: string, path: string, body?: unknown) => call('ada.admin', ['admin'], method, path, body);
    expect((await admin('POST', '/tenant/users', { principalId: 'rita.requester', displayName: 'Rita', roles: ['operator'] })).status).toBe(201);
    expect((await admin('POST', '/tenant/users', { principalId: 'rex.reviewer', displayName: 'Rex', roles: ['approver'] })).status).toBe(201);
    expect((await admin('POST', '/tenant/users', { principalId: 'rita.requester', displayName: 'Again' })).status).toBe(409);
    expect((await admin('POST', '/tenant/users', { principalId: 'x', displayName: 'Too short', tenantId: 'tenant-a' })).status).toBe(400);
    const target = await admin('PUT', '/tenant/targets', { project: 'payments', service: 'billing-api', environment: 'staging', owner: 'payments-team', accountableTeam: 'platform', allowedArtifacts: [ARTIFACTS.current, ARTIFACTS.next] });
    expect([target.status, target.json.target.tenantId, target.json.target.adapterId]).toEqual([200, 'northwind', 'release-service']);
    const run = async (key: string) => {
      const op = (await call('rita.requester', ['operator'], 'POST', '/operations/releases', release({ agentId: 'deploy-bot', idempotencyKey: key }))).json.operation;
      if (op.state !== 'pending_review') return op;
      await call('rex.reviewer', ['approver'], 'POST', `/operations/${op.operationId}/decision`, { decision: 'approved', planDigest: op.planDigest });
      return op;
    };
    const agentBody = { principalId: 'deploy-bot', displayName: 'Deploy bot', ownerId: 'rita.requester', scopes: ['release:deploy:billing-api:staging'], delegators: ['rita.requester'] };
    expect((await admin('PUT', '/tenant/agents', agentBody)).status).toBe(201);
    expect((await admin('PUT', '/tenant/agents', agentBody)).status).toBe(200);
    // Registered is not enough: the agent cannot act until it is approved and activated.
    expect(await run('m2-route-release-0')).toMatchObject({ state: 'denied', reasonCode: 'agent_not_active' });
    expect((await call('rita.requester', ['admin'], 'POST', '/tenant/agents/deploy-bot/approve', { reason: 'my own agent' })).status).toBe(403);
    expect((await admin('POST', '/tenant/agents/deploy-bot/activate', { reason: 'too early' })).status).toBe(409);
    expect((await admin('POST', '/tenant/agents/deploy-bot/approve', { reason: 'reviewed scopes and owner' })).json.record.lifecycle).toBe('approved');
    expect((await admin('POST', '/tenant/agents/deploy-bot/activate', { reason: 'go live' })).json.record.lifecycle).toBe('active');

    const first = await run('m2-route-release-1');
    expect(first.tenantId).toBe('northwind');
    const done = await call('rita.requester', ['operator'], 'POST', `/operations/${first.operationId}/execute`, {});
    expect(done.json.operation.state).toBe('verified');
    expect(running.fixture.stats().appliedChanges).toBe(1);

    const suspended = await admin('POST', '/tenant/principals/deploy-bot/suspend', { reason: 'unexpected activity' });
    expect([suspended.status, suspended.json.principal.status]).toEqual([200, 'suspended']);
    expect(await run('m2-route-release-2')).toMatchObject({ state: 'denied', reasonCode: 'principal_inactive' });
    expect((await admin('POST', '/tenant/principals/ada.admin/suspend', { reason: 'self' })).status).toBe(403);
    expect(running.fixture.stats().appliedChanges).toBe(1);

    const events = (await admin('GET', '/tenant/registry-events')).json.events;
    expect(events.map((e: any) => e.type)).toEqual([
      'tenant_created', 'user_registered', 'user_registered', 'user_registered', 'target_registered', 'agent_registered', 'agent_updated',
      'agent_approved', 'agent_activated', 'principal_suspended',
      // The administrator's try to suspend herself, refused above.
      'change_refused',
    ]);
    expect(events[events.length - 1]).toMatchObject({ actor: { id: 'ada.admin', type: 'user' }, subject: 'ada.admin', payload: { action: 'set_status', reasonCode: 'self_status_change' } });
    expect(checkRegistryChain(events)).toEqual([]);
  });
});

describe('aegis release CLI, as a client of the API', () => {
  beforeEach(() => start(true));
  afterEach(async () => {
    delete process.env['AEGIS_TOKEN'];
    delete process.env['AEGIS_API_URL'];
    await stop();
  });

  async function cli(sub: string, roles: Role[], ...args: string[]): Promise<string> {
    const token = issueDevToken(auth, 'test', { sub, roles });
    process.env['AEGIS_TOKEN'] = token;
    process.env['AEGIS_API_URL'] = base;
    const out: string[] = [];
    const program = new Command().exitOverride();
    registerReleaseCommands(program, (s) => out.push(s));
    await program.parseAsync(['release', ...args], { from: 'user' });
    const text = out.join('\n');
    expect(text).not.toContain(token);
    return text;
  }

  it('requests, reviews, executes, exports and verifies; the CLI cannot skip review', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aegis-release-cli-'));
    try {
      const requested = await cli('alice', ['operator'], 'request', '--service', 'billing-api', '--environment', 'staging',
        '--artifact-version', ARTIFACTS.next.version, '--artifact-digest', ARTIFACTS.next.digest,
        '--agent', 'release-agent', '--idempotency-key', 'cli-test-release-1');
      expect(requested).toMatch(/Created\.\n(op_\S+)\s+pending_review/);
      expect(requested).toContain('Change version: 1.4.2 -> 1.5.0');
      const id = /op_\S+/.exec(requested)![0];
      const digest = /plan digest\s+(sha256:[0-9a-f]{64})/.exec(requested)![1]!;

      await expect(cli('alice', ['operator'], 'execute', id)).rejects.toThrow(/not been approved.*approval_required/);
      await expect(cli('alice', ['operator', 'approver'], 'approve', id, '--digest', digest)).rejects.toThrow(/must not be the requester.*self_review/);
      await expect(cli('bob', ['approver'], 'approve', id, '--digest', `sha256:${'0'.repeat(64)}`)).rejects.toThrow(/digest_mismatch/);

      expect(await cli('bob', ['approver'], 'inbox')).toContain(id);
      expect(await cli('bob', ['approver'], 'approve', id, '--digest', digest, '--reason', 'looks right')).toMatch(/decision\s+approved by bob/);
      const executed = await cli('alice', ['operator'], 'execute', id);
      expect(executed).toMatch(/verified/);
      expect(executed).toMatch(/verification verified: version 1\.5\.0, health healthy/);
      expect(running.fixture.stats().appliedChanges).toBe(1);
      expect(await cli('alice', ['operator'], 'list', '--state', 'verified')).toContain(id);
      expect(JSON.parse(await cli('alice', ['operator'], 'show', id, '--json')).operation.state).toBe('verified');

      const file = join(dir, 'evidence.json');
      const keys = join(dir, 'keys.json');
      // 10 records for the release itself, plus the execution refused before approval and the two refused approval attempts above.
      expect(await cli('bob', ['approver'], 'evidence', id, '--out', file)).toMatch(/Wrote 13 record\(s\)/);
      writeFileSync(keys, JSON.stringify({ keys: getKeystore().verificationKeys() }));
      const verified = await cli('bob', ['approver'], 'verify-evidence', file, '--keys', keys);
      expect(verified).toMatch(/Integrity:\s+ok/);
      expect(verified).toMatch(/Signatures:\s+verified_with_trusted_keys \(14 verified/);
      expect(verified).toMatch(/Completeness: not established/);
      expect(verified).toMatch(/Result: verified\./);

      await expect(cli('bob', ['approver'], 'verify-evidence', file)).rejects.toThrow(/did not verify/);
      const tampered = JSON.parse(readFileSync(file, 'utf8'));
      tampered.timeline[5].payload.reason = 'changed';
      writeFileSync(file, JSON.stringify(tampered));
      await expect(cli('bob', ['approver'], 'verify-evidence', file, '--keys', keys)).rejects.toThrow(/did not verify/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a tenant fetches its copy and its checkpoint from the command line, and checks one against the other offline', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aegis-tenant-audit-cli-'));
    const policy = async (...args: string[]): Promise<string> => {
      const token = issueDevToken(auth, 'test', { sub: 'alice', roles: ['admin'] });
      process.env['AEGIS_TOKEN'] = token;
      process.env['AEGIS_API_URL'] = base;
      const out: string[] = [];
      const program = new Command().exitOverride();
      registerReleaseCommands(program, (line) => out.push(line));
      try { await program.parseAsync(['policy', ...args], { from: 'user' }); } finally { delete process.env['AEGIS_TOKEN']; delete process.env['AEGIS_API_URL']; }
      expect(out.join('\n')).not.toContain(token);
      return out.join('\n');
    };
    try {
      const [first, checkpoint, second] = [join(dir, 'first.json'), join(dir, 'checkpoint.json'), join(dir, 'second.json')];
      expect(await policy('audit-export', '--out', first)).toMatch(/^Wrote \d+ event\(s\) of tenant \S+ to /);
      expect(await policy('audit-checkpoint', '--out', checkpoint)).toMatch(/Wrote the checkpoint of tenant \S+ at event number \d+/);
      expect(await policy('audit-export', '--out', second)).toMatch(/^Wrote/);
      // A file that is there is not written over, and says so.
      const kept = readFileSync(first, 'utf8');
      await expect(policy('audit-export', '--out', first)).rejects.toThrow(/exists already; nothing was written/);
      expect(readFileSync(first, 'utf8')).toBe(kept);
      expect(kept).not.toMatch(/PRIVATE|private_key|wrapped/);

      // The copy taken after the checkpoint reaches it. The one taken before does not: its own taking was
      // recorded after it was made, so it is one event short of what the checkpoint names.
      expect(verifyAuditExport(second, { checkpointFile: checkpoint })).toMatchObject({ ok: true, checkpoint: 'holds', chainUnbroken: null, tenantSequence: { unbroken: true } });
      const early = verifyAuditExport(first, { checkpointFile: checkpoint });
      expect([early.ok, early.checkpoint]).toEqual([false, 'does_not_hold']);
      expect(early.problems.join(' ')).toMatch(/events are missing from the end of the copy/);
      // By itself the early copy is whole as far as it goes.
      expect(verifyAuditExport(first).ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('legal holds from the command line: an installation administrator places, lists and releases; a tenant\'s administrator is refused', async () => {
    const hold = async (sub: string, ...args: string[]): Promise<string> => {
      const token = issueDevToken(auth, 'test', { sub, roles: ['admin'] });
      process.env['AEGIS_TOKEN'] = token;
      process.env['AEGIS_API_URL'] = base;
      const out: string[] = [];
      const program = new Command().exitOverride();
      registerReleaseCommands(program, (line) => out.push(line));
      try { await program.parseAsync(['legal-hold', ...args], { from: 'user' }); } finally { delete process.env['AEGIS_TOKEN']; delete process.env['AEGIS_API_URL']; }
      expect(out.join('\n')).not.toContain(token);
      return out.join('\n');
    };
    const placed = await hold('root.operator', 'place', '--reason', 'Matter 21', '--tenant', 'tenant-x');
    const holdId = /^Placed (hold_\S+) on tenant tenant-x\./.exec(placed)?.[1] ?? '';
    expect(holdId).not.toBe('');
    expect((await hold('root.operator', 'list')).split('\n').find((l) => l.startsWith(holdId))).toMatch(/on tenant tenant-x, placed \S+ by root\.operator: Matter 21 \(IN FORCE\)$/);
    for (const who of ['alice', 'mallory']) {
      await expect(hold(who, 'list'), who).rejects.toThrow();
      await expect(hold(who, 'place', '--reason', 'mine'), who).rejects.toThrow();
      await expect(hold(who, 'release', holdId), who).rejects.toThrow();
    }
    expect(await hold('root.operator', 'release', holdId)).toMatch(new RegExp(`^Released ${holdId} on tenant tenant-x at `));
    await expect(hold('root.operator', 'release', holdId)).rejects.toThrow(/released already \[already_released\]/);
    expect((await hold('root.operator', 'list')).split('\n').find((l) => l.startsWith(holdId))).toMatch(/\(released \S+ by root\.operator\)$/);
    const whole = await hold('root.operator', 'place', '--reason', 'Everything');
    expect(whole).toMatch(/on the whole installation\./);
    await hold('root.operator', 'release', /^Placed (hold_\S+) /.exec(whole)![1]!);
  });

  it('says what to do when there is no token or no server', async () => {
    const program = new Command().exitOverride();
    registerReleaseCommands(program, () => undefined);
    await expect(program.parseAsync(['release', 'list'], { from: 'user' })).rejects.toThrow(/Set AEGIS_TOKEN/);
    process.env['AEGIS_TOKEN'] = 'not-a-real-token';
    process.env['AEGIS_API_URL'] = 'http://127.0.0.1:9';
    const again = new Command().exitOverride();
    registerReleaseCommands(again, () => undefined);
    await expect(again.parseAsync(['release', 'list'], { from: 'user' })).rejects.toThrow(/Could not reach the AEGIS API/);
  });
});
