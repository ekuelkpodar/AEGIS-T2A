import { readFileSync } from 'node:fs';
/**
 * Enterprise M6: a service's reach in the caller's own tenant, through the
 * real router. The tenant comes from the token; another tenant's service is
 * not found; a short answer says what it could not see.
 */
import { recordModelCall } from '../../src/providers/llm/calls.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../../src/api/server.js';
import { issueDevToken, resolveAuthSettings, type AuthSettings, type Role } from '../../src/api/auth.js';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, execute, runMigrations } from '../../src/core/database.js';
import { importObservations } from '../../src/graph/observations.js';
import { upsertTarget } from '../../src/release/store.js';
import { seedRegistry } from '../helpers/release-harness.js';

const SECRET = 'tenant-graph-route-test-secret-at-least-32-chars';
const dbPath = join(tmpdir(), `aegis-graph-route-${randomUUID()}.db`);
const saved: Record<string, string | undefined> = {};
let server: Server;
let base: string;
let auth: AuthSettings;

async function get(sub: string, roles: Role[], path: string) {
  const res = await fetch(`${base}/api/v1${path}`, { headers: { authorization: `Bearer ${issueDevToken(auth, 'test', { sub, roles })}` } });
  return { status: res.status, json: (await res.json()) as any };
}
const reach = (sub: string, service: string, query = 'environment=staging', roles: Role[] = ['operator']) => get(sub, roles, `/tenant/graph/services/${service}/reach?${query}`);

beforeAll(async () => {
  for (const [name, value] of Object.entries({ DATABASE_PATH: dbPath, JWT_SECRET: SECRET, RATE_LIMIT_MAX_REQUESTS: '100000' })) {
    saved[name] = process.env[name];
    process.env[name] = value;
  }
  resetConfig();
  runMigrations();
  const at = new Date().toISOString();
  // alice and bob in tenant-a, mallory in tenant-b; each tenant has billing-api in staging, which calls ledger-api
  // (observed 2026-12-22), is called by invoice-worker (observed 2026-12-01) and reads from tax-rates (never observed).
  seedRegistry(at);
  const add = (tenantId: string, service: string, dependencies: Array<{ service: string; relation: string }>) => upsertTarget({
    tenantId, project: 'payments', service, environment: 'staging', owner: `${service}-owner`, accountableTeam: 'platform', adapterId: 'synthetic', adapterVersion: '1',
    allowedArtifacts: [], dependencies: dependencies.map((d) => ({ ...d, owner: `${d.service}-team`, observedAt: at })), synthetic: true,
  }, at);
  add('tenant-a', 'checkout', [{ service: 'billing-api', relation: 'calls' }]);
  add('tenant-a', 'storefront', [{ service: 'checkout', relation: 'calls' }]);
  add('tenant-b', 'only-in-b', [{ service: 'billing-api', relation: 'calls' }]);
  auth = resolveAuthSettings({ nodeEnv: 'test', jwtSecret: SECRET, jwtAlgorithm: 'HS256', jwtPublicKeyFile: undefined, jwtIssuer: undefined, jwtAudience: undefined });
  server = createServer(auth).listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDatabase();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  resetConfig();
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
});

describe('GET /tenant/graph/services/:service/reach', () => {
  it('lists what relies on a service in the caller\'s tenant, nearest first, and says it may not be all', async () => {
    const { status, json } = await reach('alice', 'billing-api');
    expect(status).toBe(200);
    expect([json.tenantId, json.environment, json.service, json.direction, json.freshHours]).toEqual(['tenant-a', 'staging', 'billing-api', 'dependents', 24]);
    expect(json.visited.map((v: any) => `${v.service}@${v.depth}`)).toEqual(['checkout@1', 'invoice-worker@1', 'storefront@2']);
    expect(json.visited.find((v: any) => v.service === 'invoice-worker')).toMatchObject({ registered: false, via: { relation: 'is called by', freshness: 'stale' } });
    expect(json.complete).toBe(false);
    expect(json.unknowns.length).toBeGreaterThan(0);
  });

  it('lists what a service relies on, with links never observed and services not registered among the unknowns', async () => {
    const { json } = await reach('bob', 'storefront', 'environment=staging&direction=dependencies', ['assessor']);
    expect(json.visited.map((v: any) => `${v.service}@${v.depth}`)).toEqual(['checkout@1', 'billing-api@2', 'ledger-api@3', 'tax-rates@3']);
    expect(json.unknowns.join('\n')).toMatch(/billing-api and tax-rates \("reads from"\) has never been observed/);
    expect(json.unknowns.join('\n')).toMatch(/ledger-api is named as a dependency but is not registered/);
  });

  it('keeps tenants apart: each sees its own services, and the other\'s is not found', async () => {
    const mine = await reach('mallory', 'billing-api');
    expect(mine.json.tenantId).toBe('tenant-b');
    expect(mine.json.visited.map((v: any) => v.service)).toEqual(['invoice-worker', 'only-in-b']);
    expect(JSON.stringify(mine.json)).not.toMatch(/checkout|storefront|tenant-a/);
    expect((await reach('mallory', 'checkout')).status).toBe(404);
    expect((await reach('alice', 'only-in-b')).status).toBe(404);
    // A tenant named in the request changes nothing.
    const asked = await reach('mallory', 'billing-api', 'environment=staging&tenantId=tenant-a&tenant=tenant-a');
    expect([asked.json.tenantId, asked.json.visited.map((v: any) => v.service)]).toEqual(['tenant-b', ['invoice-worker', 'only-in-b']]);
  });

  it('honours the limits and says where it stopped', async () => {
    const { json } = await reach('alice', 'billing-api', 'environment=staging&maxDepth=1');
    expect(json.visited.map((v: any) => v.service)).toEqual(['checkout', 'invoice-worker']);
    expect(json.limits).toMatchObject({ maxDepth: 1, stoppedAtDepth: ['service:staging/checkout'] });
    const few = await reach('alice', 'billing-api', 'environment=staging&maxNodes=1');
    expect([few.json.visited.length, few.json.limits.stoppedAtNodeLimit]).toEqual([1, true]);
  });

  it('refuses what it cannot read: no or a doubled environment, a strange direction, limits out of range, a service that is not there', async () => {
    for (const query of ['', 'environment=staging&environment=production', 'environment=Not%20A%20Name', 'environment=staging&direction=sideways',
      'environment=staging&maxDepth=0', 'environment=staging&maxDepth=21', 'environment=staging&maxDepth=two', 'environment=staging&maxNodes=-1',
      'environment=staging&maxNodes=1001', 'environment=staging&maxDepth=1&maxDepth=2']) {
      const res = await reach('alice', 'billing-api', query);
      expect([query, res.status, res.json.code]).toEqual([query, 400, 'validation_error']);
    }
    expect((await reach('alice', 'no-such-service')).status).toBe(404);
    expect((await reach('alice', 'billing-api', 'environment=production')).status).toBe(404);
    expect((await reach('alice', 'Bad%20Name')).status).toBe(404);
  });

  it('says why, word for word and in a fixed order: environment, then direction, then limits that are not numbers, then limits out of range', async () => {
    const ENV = 'environment is required: one environment name, such as staging';
    const DIRECTION = 'direction must be dependents or dependencies';
    const NUMBERS = 'maxDepth and maxNodes must each be one whole number';
    const DEPTH = 'maxDepth must be a whole number from 1 to 20';
    const NODES = 'maxNodes must be a whole number from 1 to 1000';
    const refused: Array<[string, string]> = [
      ['', ENV], ['environment=staging&environment=production', ENV], ['environment=Not%20A%20Name', ENV], ['direction=sideways', ENV], ['maxDepth=two', ENV],
      ['environment=staging&direction=sideways', DIRECTION], ['environment=staging&direction=', DIRECTION], ['environment=staging&direction=sideways&maxDepth=two', DIRECTION],
      ['environment=staging&maxDepth=two', NUMBERS], ['environment=staging&maxNodes=-1', NUMBERS], ['environment=staging&maxDepth=1&maxDepth=2', NUMBERS],
      ['environment=staging&maxDepth=1234567', NUMBERS], ['environment=staging&maxDepth=%201', NUMBERS], ['environment=staging&maxDepth=', NUMBERS],
      ['environment=staging&maxDepth=0&maxNodes=two', NUMBERS], // not a number is said before out of range, whichever limit it is
      ['environment=staging&maxDepth=0', DEPTH], ['environment=staging&maxDepth=21', DEPTH], ['environment=staging&maxDepth=0&maxNodes=0', DEPTH],
      ['environment=staging&maxNodes=0', NODES], ['environment=staging&maxNodes=1001', NODES],
    ];
    for (const [query, error] of refused) {
      const res = await reach('alice', 'billing-api', query);
      expect([query, res.status, res.json.code, res.json.error]).toEqual([query, 400, 'validation_error', error]);
    }
    // Accepted as before: the limits at their most, a leading zero, parameters the route does not name (a tenant
    // among them, which decides nothing), and a doubled direction, which is read as the default.
    for (const query of ['environment=staging&maxDepth=20&maxNodes=1000', 'environment=staging&maxDepth=01', 'environment=staging&unknown=1&tenantId=tenant-b']) {
      const res = await reach('alice', 'billing-api', query);
      expect([query, res.status, res.json.tenantId]).toEqual([query, 200, 'tenant-a']);
    }
    const doubled = await reach('alice', 'billing-api', 'environment=staging&direction=dependencies&direction=dependencies');
    expect(doubled.status).toBe(200);
    expect(doubled.json.visited.map((v: { service: string }) => v.service)).toEqual((await reach('alice', 'billing-api', 'environment=staging')).json.visited.map((v: { service: string }) => v.service));
  });

  it('is for a member of a tenant', async () => {
    expect((await reach('carol-not-registered', 'billing-api')).status).toBe(403);
    for (const role of ['operator', 'approver', 'assessor', 'admin'] as Role[]) expect((await reach('alice', 'billing-api', 'environment=staging', [role])).status).toBe(200);
  });
});

describe('GET /tenant/graph/ownership', () => {
  it('shows the caller\'s own tenant: teams, agents and who may act through them, and nothing of another tenant', async () => {
    const a = await get('alice', ['operator'], '/tenant/graph/ownership?environment=staging');
    expect(a.status).toBe(200);
    expect(a.json.tenantId).toBe('tenant-a');
    expect(a.json.edges).toContainEqual(expect.objectContaining({ kind: 'OWNS', from: 'team:payments-team', to: 'service:staging/billing-api', role: 'owner', source: 'registry:release_target' }));
    expect(a.json.edges).toContainEqual(expect.objectContaining({ kind: 'DELEGATES_TO', from: 'user:alice', to: 'agent:release-agent', role: 'standing', source: 'registry:principal' }));
    expect(a.json.unknowns).toContain('No owner is recorded for agent release-agent');
    expect(JSON.stringify(a.json)).not.toMatch(/mallory|release-agent-b|tenant-b/);
    const b = await get('mallory', ['assessor'], '/tenant/graph/ownership');
    expect(b.json.tenantId).toBe('tenant-b');
    expect(JSON.stringify(b.json)).not.toMatch(/alice|"agent:release-agent"|tenant-a/);
    // The tenant is the caller's: a tenant named in the request is not read.
    const named = await get('mallory', ['assessor'], '/tenant/graph/ownership?tenantId=tenant-a');
    expect(named.json.tenantId).toBe('tenant-b');
  });

  it('the three graph reads take an environment the same way and say the same words when they cannot', async () => {
    const ENV = 'environment must be development, staging or production';
    const RELEASES = 'maxReleases must be a whole number from 1 to 200';
    for (const path of ['/tenant/graph/ownership', '/tenant/graph/governance', '/tenant/graph/observations']) {
      for (const query of ['environment=moon', 'environment=', 'environment=Staging', 'environment=staging&environment=production', 'environment=staging&environment=staging', 'environment[a]=staging']) {
        const res = await get('alice', ['assessor'], `${path}?${query}`);
        expect([path, query, res.status, res.json.code, res.json.error]).toEqual([path, query, 400, 'validation_error', ENV]);
      }
      // No environment is every environment and is not echoed; a named one is echoed; a parameter the route does not name decides nothing.
      const all = await get('alice', ['assessor'], path);
      expect([path, all.status, all.json.tenantId, 'environment' in all.json]).toEqual([path, 200, 'tenant-a', false]);
      for (const environment of ['development', 'staging', 'production']) {
        const one = await get('alice', ['assessor'], `${path}?environment=${environment}&tenantId=tenant-b&unknown=1`);
        expect([path, one.status, one.json.tenantId, one.json.environment]).toEqual([path, 200, 'tenant-a', environment]);
      }
    }
    // The governance read also takes a limit: the environment is judged first, then the limit.
    for (const [query, error] of [['maxReleases=0', RELEASES], ['maxReleases=201', RELEASES], ['maxReleases=two', RELEASES], ['maxReleases=', RELEASES], ['maxReleases=1&maxReleases=2', RELEASES],
      ['maxReleases=12345', RELEASES], ['maxReleases=-1', RELEASES], ['environment=moon&maxReleases=0', ENV]] as const) {
      const res = await get('alice', ['assessor'], `/tenant/graph/governance?${query}`);
      expect([query, res.status, res.json.code, res.json.error]).toEqual([query, 400, 'validation_error', error]);
    }
    for (const [query, limit] of [['maxReleases=1', 1], ['maxReleases=200', 200], ['maxReleases=007', 7], ['environment=staging&maxReleases=3', 3]] as const) {
      const res = await get('alice', ['assessor'], `/tenant/graph/governance?${query}`);
      expect([query, res.status, res.json.limits.maxReleases]).toEqual([query, 200, limit]);
    }
    // A limit means nothing to the other two, which ignore it.
    for (const path of ['/tenant/graph/ownership', '/tenant/graph/observations']) expect((await get('alice', ['assessor'], `${path}?maxReleases=0`)).status).toBe(200);
  });

  it('refuses a caller with no tenant, a role outside the three, and an environment that is not one', async () => {
    // A caller who is registered in no tenant is refused before the route is reached.
    const nobody = await get('nobody', ['operator'], '/tenant/graph/ownership');
    expect([nobody.status, nobody.json.code, nobody.json.nodes]).toEqual([403, 'unknown_principal', undefined]);
    expect((await get('alice', ['admin'], '/tenant/graph/ownership')).status).toBe(200); // admin is implied everywhere
    expect((await get('alice', ['viewer' as Role], '/tenant/graph/ownership')).status).toBe(403);
    expect((await get('alice', ['operator'], '/tenant/graph/ownership?environment=moon')).json.code).toBe('validation_error');
    expect((await fetch(`${base}/api/v1/tenant/graph/ownership`)).status).toBe(401);
  });
});

describe('GET /tenant/graph/governance', () => {
  it('answers for the caller\'s own tenant and refuses what is out of range', async () => {
    const a = await get('alice', ['assessor'], '/tenant/graph/governance?tenantId=tenant-b');
    expect([a.status, a.json.tenantId, a.json.limits]).toEqual([200, 'tenant-a', { maxReleases: 50, releasesRead: 0, stoppedAtLimit: false }]);
    expect((await get('mallory', ['operator'], '/tenant/graph/governance?environment=staging&maxReleases=5')).json).toMatchObject({ tenantId: 'tenant-b', environment: 'staging', limits: { maxReleases: 5 } });
    for (const query of ['maxReleases=0', 'maxReleases=201', 'maxReleases=abc', 'maxReleases=1.5', 'environment=moon']) {
      expect((await get('alice', ['operator'], `/tenant/graph/governance?${query}`)).json.code, query).toBe('validation_error');
    }
    expect((await get('alice', ['viewer' as Role], '/tenant/graph/governance')).status).toBe(403);
    expect((await fetch(`${base}/api/v1/tenant/graph/governance`)).status).toBe(401);
  });
});

describe('GET /tenant/graph/observations', () => {
  it('lists what was imported into the caller\'s own tenant, without who on the host imported it', async () => {
    expect((await get('alice', ['operator'], '/tenant/graph/observations')).json).toMatchObject({ tenantId: 'tenant-a', observations: [] });
    const observation = { externalId: 'dep/reports:billing-api', environment: 'staging', from: 'reports', to: 'billing-api', relation: 'reads from', observedAt: new Date().toISOString(), confidence: 'declared' };
    await importObservations({ tenantId: 'tenant-a', source: 'synthetic-catalogue', by: 'local:someone', observations: [observation] });
    const a = await get('alice', ['assessor'], '/tenant/graph/observations?environment=staging&tenantId=tenant-b');
    expect(a.status).toBe(200);
    expect(a.json.observations).toEqual([expect.objectContaining({ source: 'synthetic-catalogue', externalId: 'dep/reports:billing-api', from: 'reports', to: 'billing-api', validity: 'no_window', confidence: 'declared' })]);
    expect(JSON.stringify(a.json)).not.toMatch(/local:someone|importedBy/);
    expect((await get('alice', ['operator'], '/tenant/graph/observations?environment=production')).json.observations).toEqual([]);
    expect((await get('mallory', ['operator'], '/tenant/graph/observations')).json).toMatchObject({ tenantId: 'tenant-b', observations: [] });
    // And the reach of the tenant's own service now includes it, marked with its source.
    const reached = await reach('alice', 'billing-api', 'environment=staging&direction=dependents');
    expect(reached.json.visited.find((v: { service: string }) => v.service === 'reports').via.source).toBe('import:synthetic-catalogue');
    expect((await reach('mallory', 'billing-api', 'environment=staging&direction=dependents')).json.visited.map((v: { service: string }) => v.service)).not.toContain('reports');
  });

  it('refuses a role outside the three, an environment that is not one, and no token', async () => {
    expect((await get('alice', ['viewer' as Role], '/tenant/graph/observations')).status).toBe(403);
    expect((await get('alice', ['operator'], '/tenant/graph/observations?environment=moon')).json.code).toBe('validation_error');
    expect((await fetch(`${base}/api/v1/tenant/graph/observations`)).status).toBe(401);
  });
});

describe('GET /tenant/graph/workflows', () => {
  it('shows the caller\'s own tenant\'s workflows and their tools, and refuses what is out of range', async () => {
    const at = new Date().toISOString();
    const steps = JSON.stringify([{ toolAdapter: 'http', parameters: { method: 'POST', url: 'http://127.0.0.1:9/x' } }]);
    execute(`INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, policy_status, confidence, created_at, updated_at, tenant_id)
             VALUES ('int_route_graph', 'alice', 'test', '{}', 'low', 'internal', '{}', 'approved', 0.9, ?, ?, 'tenant-a')`, [at, at]);
    execute(`INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at, tenant_id)
             VALUES ('pln_route_graph', 'int_route_graph', 1, ?, 0, 1, 'low', 0, 'x', ?, ?, 'tenant-a')`, [steps, at, at]);
    execute("INSERT INTO workflows (workflow_id, intent_id, plan_id, plan_version, status, updated_at, tenant_id) VALUES ('wf_route_graph', 'int_route_graph', 'pln_route_graph', 1, 'completed', ?, 'tenant-a')", [at]);

    const a = await get('alice', ['assessor'], '/tenant/graph/workflows?tenantId=tenant-b');
    expect([a.status, a.json.tenantId]).toEqual([200, 'tenant-a']);
    expect(a.json.edges).toEqual([expect.objectContaining({ kind: 'USES', from: 'workflow:wf_route_graph', to: 'tool:http', steps: { read: 0, write: 1, unknown: 0 } })]);
    const b = await get('mallory', ['operator'], '/tenant/graph/workflows?maxWorkflows=5');
    expect(b.json).toMatchObject({ tenantId: 'tenant-b', nodes: [], edges: [], limits: { maxWorkflows: 5, workflowsRead: 0 } });
    // Pinned before the limit was stated as a schema: the same answer, word for word.
    const limit = [400, 'validation_error', 'maxWorkflows must be a whole number from 1 to 200'];
    for (const query of ['maxWorkflows=0', 'maxWorkflows=201', 'maxWorkflows=abc', 'maxWorkflows=1.5', 'maxWorkflows=-1', 'maxWorkflows=99999', 'maxWorkflows=1&maxWorkflows=2', 'maxWorkflows=', 'maxWorkflows=1e2', 'maxWorkflows=%205']) {
      const refused = await get('mallory', ['operator'], `/tenant/graph/workflows?${query}`);
      expect([refused.status, refused.json.code, refused.json.error], query).toEqual(limit);
    }
    expect((await get('mallory', ['operator'], '/tenant/graph/workflows?maxWorkflows=007&tenantId=tenant-a')).json).toMatchObject({ tenantId: 'tenant-b', limits: { maxWorkflows: 7 } });
    for (const query of ['maxWorkflows=0', 'maxWorkflows=201', 'maxWorkflows=abc', 'maxWorkflows=1.5']) {
      expect((await get('alice', ['operator'], `/tenant/graph/workflows?${query}`)).json.code, query).toBe('validation_error');
    }
    expect((await get('alice', ['viewer' as Role], '/tenant/graph/workflows')).status).toBe(403);
    expect((await fetch(`${base}/api/v1/tenant/graph/workflows`)).status).toBe(401);
  });

  it('the model cost of a workflow or an intent is read by its own tenant only; another tenant gets what a missing one gets', async () => {
    recordModelCall({ tenantId: 'tenant-a', provider: 'synthetic', model: 'synthetic-small', purpose: 'plan', actorId: 'alice', intentId: 'int_route_graph', outcome: 'answered',
      usage: { inputTokens: 12, outputTokens: 3 }, messages: [], policyDecision: 'aegis.model/x/ALLOW' });
    const mine = await get('alice', ['assessor'], '/workflows/wf_route_graph/model-cost');
    expect(mine.status).toBe(200);
    // No rate card is recorded here: the calls are counted and their cost is unknown, not zero.
    expect(mine.json).toMatchObject({ workflowId: 'wf_route_graph', intentId: 'int_route_graph', tied: true, calls: { sent: 1, answered: 1 }, tokens: { input: 12, output: 3 }, cost: { totals: [], unknownCalls: 1, complete: false } });
    expect((await get('alice', ['operator'], '/intents/int_route_graph/model-cost')).json).toMatchObject({ intentId: 'int_route_graph', tied: true, calls: { sent: 1 } });
    for (const path of ['/workflows/wf_route_graph/model-cost', '/intents/int_route_graph/model-cost', '/workflows/wf_no_such/model-cost', '/intents/int_no_such/model-cost']) {
      expect((await get('mallory', ['assessor'], path)).status, path).toBe(404);
    }
    expect((await get('alice', ['viewer' as Role], '/workflows/wf_route_graph/model-cost')).status).toBe(403);
    expect((await fetch(`${base}/api/v1/intents/int_route_graph/model-cost`)).status).toBe(401);
  });

  it('serves the API reference of the running server: the same routes as the checked-in document, behind a token', async () => {
    const served = await get('alice', ['assessor'], '/openapi.json');
    expect(served.status).toBe(200);
    const checkedIn = JSON.parse(readFileSync('docs/api/openapi.json', 'utf8')) as { paths: Record<string, unknown>; components: unknown };
    expect(served.json.paths).toEqual(checkedIn.paths);
    expect(served.json.components).toEqual(checkedIn.components);
    expect(served.json.paths['/openapi.json'].get).toMatchObject({ security: [{ bearer: [] }], 'x-required-roles': ['operator', 'approver', 'assessor', 'policy_author'] });
    // The same for any tenant and for a caller of none: it describes the server and holds nothing of anyone's.
    expect((await get('mallory', ['operator'], '/openapi.json')).json.paths).toEqual(served.json.paths);
    expect((await fetch(`${base}/api/v1/openapi.json`)).status).toBe(401);
    expect((await get('alice', ['viewer' as Role], '/openapi.json')).status).toBe(403);
  });
});
