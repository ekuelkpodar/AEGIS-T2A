/**
 * Enterprise M5: evidence as a dimension of its own. A member of a tenant
 * sees, per mapped policy rule, how many decisions their own tenant's
 * ledger records and when; never another tenant's, and nothing is called
 * current, expired or met.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../../src/api/server.js';
import { issueDevToken, resolveAuthSettings, type AuthSettings, type Role } from '../../src/api/auth.js';
import { getAuditLedger } from '../../src/audit/index.js';
import { parsePolicyDecision } from '../../src/compliance/tenant-evidence.js';
import { getCatalog } from '../../src/compliance/catalog.js';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, runMigrations } from '../../src/core/database.js';
import { ActorType, EventType } from '../../src/core/types.js';
import { seedRegistry } from '../helpers/release-harness.js';

const SECRET = 'tenant-evidence-test-secret-at-least-32-chars';
const dbPath = join(tmpdir(), `aegis-tenant-evidence-${randomUUID()}.db`);
const saved: Record<string, string | undefined> = {};
let server: Server;
let base: string;
let auth: AuthSettings;

async function get(sub: string, roles: Role[], path: string) {
  const res = await fetch(`${base}/api/v1${path}`, { headers: { authorization: `Bearer ${issueDevToken(auth, 'test', { sub, roles })}` } });
  return { status: res.status, json: (await res.json()) as any };
}
const decided = (tenantId: string, policyDecision: string) => getAuditLedger().record({
  eventType: EventType.STEP_COMPLETED, tenantId, actorId: 'engine', actorType: ActorType.SYSTEM, action: 'step', inputs: {}, success: true, policyDecision,
});
/** Every mapping of one rule in the view, with the control it sits under. */
const mappingsOf = (json: any, policyId: string, ruleId: string): any[] =>
  json.frameworks.flatMap((f: any) => f.controls.flatMap((c: any) => c.mappings.filter((m: any) => m.policy_id === policyId && m.rule_id === ruleId)));

beforeAll(async () => {
  for (const [name, value] of Object.entries({ DATABASE_PATH: dbPath, JWT_SECRET: SECRET, RATE_LIMIT_MAX_REQUESTS: '100000' })) {
    saved[name] = process.env[name];
    process.env[name] = value;
  }
  resetConfig();
  runMigrations();
  seedRegistry(new Date().toISOString()); // alice and bob in tenant-a, mallory in tenant-b
  auth = resolveAuthSettings({ nodeEnv: 'test', jwtSecret: SECRET, jwtAlgorithm: 'HS256', jwtPublicKeyFile: undefined, jwtIssuer: undefined, jwtAudience: undefined });
  server = createServer(auth).listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  await decided('tenant-a', 'aegis.step@r1/default-deny/DENY');
  await decided('tenant-a', 'aegis.step@r2/default-deny/DENY');
  await decided('tenant-a', 'aegis.model@r1/model-allow-approved/ALLOW+log-prompt');
  await decided('tenant-a', 'none/pdp-failure/UNAVAILABLE');
  await decided('tenant-a', 'not a decision');
  await decided('tenant-b', 'aegis.step@r1/default-deny/DENY');
  // An event with no decision counts for nothing.
  await getAuditLedger().record({ eventType: EventType.STEP_COMPLETED, tenantId: 'tenant-b', actorId: 'engine', actorType: ActorType.SYSTEM, action: 'step', inputs: {}, success: true });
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

describe('reading a recorded decision', () => {
  it('takes policy, revision, rule and outcome apart, and refuses other text', () => {
    expect(parsePolicyDecision('aegis.step@r1/default-deny/DENY')).toEqual({ policyId: 'aegis.step', revision: 'r1', ruleId: 'default-deny', outcome: 'DENY' });
    expect(parsePolicyDecision('none/pdp-failure/UNAVAILABLE')).toEqual({ policyId: 'none', ruleId: 'pdp-failure', outcome: 'UNAVAILABLE' });
    expect(parsePolicyDecision('aegis.model@sha256:ab/cd/model-allow-approved/ALLOW+a,b')).toEqual({ policyId: 'aegis.model', revision: 'sha256:ab/cd', ruleId: 'model-allow-approved', outcome: 'ALLOW' });
    for (const text of ['', 'not a decision', 'a/b', '/rule/ALLOW', 'policy//ALLOW', 'policy/rule/']) expect(parsePolicyDecision(text)).toBeNull();
  });
});

describe('GET /tenant/compliance/evidence', () => {
  it('counts the caller\'s own tenant\'s decisions per mapped rule, across policy revisions, with first and latest time', async () => {
    const { status, json } = await get('bob', ['assessor'], '/tenant/compliance/evidence');
    expect(status).toBe(200);
    expect(json.tenantId).toBe('tenant-a');
    const deny = mappingsOf(json, 'aegis.step', 'default-deny');
    expect(deny.length).toBe(getCatalog().controlsFor('aegis.step', 'default-deny').length);
    expect(deny.length).toBeGreaterThan(0);
    for (const m of deny) {
      expect(m.evidence).toMatchObject({ events: 2, byOutcome: { DENY: 2 } });
      expect(m.evidence.firstAt <= m.evidence.latestAt).toBe(true);
      expect(m.tested).toBe(true);
    }
    expect(mappingsOf(json, 'aegis.model', 'model-allow-approved')[0].evidence).toMatchObject({ events: 1, byOutcome: { ALLOW: 1 } });
    // A mapped rule the tenant has no decision under: zero, with no dates.
    expect(mappingsOf(json, 'aegis.release', 'default-deny')[0].evidence).toEqual({ events: 0, byOutcome: {} });
    // What the catalog does not map is shown apart, and unreadable text is counted, not guessed at.
    expect(json.unmappedDecisions).toEqual([expect.objectContaining({ policy_id: 'none', rule_id: 'pdp-failure', events: 1, byOutcome: { UNAVAILABLE: 1 } })]);
    expect(json.unreadableDecisions).toBe(1);
  });

  it('says nothing is met, current or expired', async () => {
    const { json } = await get('bob', ['assessor'], '/tenant/compliance/evidence');
    expect(json.note).toContain('does not show a control is met');
    const keys = new Set<string>();
    const walk = (v: unknown): void => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { keys.add(k); walk(x); } };
    walk(json.frameworks);
    for (const k of ['met', 'compliant', 'current', 'expired', 'certified', 'status']) expect(keys.has(k)).toBe(false);
  });

  it('another tenant sees only its own decisions', async () => {
    const theirs = (await get('mallory', ['assessor'], '/tenant/compliance/evidence')).json;
    expect(theirs.tenantId).toBe('tenant-b');
    expect(mappingsOf(theirs, 'aegis.step', 'default-deny')[0].evidence).toMatchObject({ events: 1, byOutcome: { DENY: 1 } });
    expect(mappingsOf(theirs, 'aegis.model', 'model-allow-approved')[0].evidence.events).toBe(0);
    expect([theirs.unmappedDecisions, theirs.unreadableDecisions]).toEqual([[], 0]);
  });

  it('takes the tenant from the token only: a tenant named in the request changes nothing', async () => {
    const asked = (await get('mallory', ['assessor'], '/tenant/compliance/evidence?tenantId=tenant-a&tenant=tenant-a')).json;
    expect(asked.tenantId).toBe('tenant-b');
    expect(mappingsOf(asked, 'aegis.step', 'default-deny')[0].evidence.events).toBe(1);
  });

  it('narrows to one framework, and refuses an unknown one, a caller of no tenant, and a role that may not read it', async () => {
    const one = await get('bob', ['admin'], '/tenant/compliance/evidence?framework=nist-800-171-r2');
    expect([one.status, one.json.frameworks.map((f: any) => f.id)]).toEqual([200, ['nist-800-171-r2']]);
    expect(one.json.frameworks[0].controls.every((c: any) => c.mappings.length > 0)).toBe(true);
    expect((await get('bob', ['assessor'], '/tenant/compliance/evidence?framework=nope')).status).toBe(404);
    expect((await get('bob', ['assessor'], '/tenant/compliance/evidence?framework=a&framework=b')).status).toBe(400);
    expect((await get('carol-not-registered', ['assessor'], '/tenant/compliance/evidence')).status).toBe(403);
    expect((await get('bob', ['operator'], '/tenant/compliance/evidence')).status).toBe(403);
  });

  it('says the same words as before for a framework it cannot read or does not know', async () => {
    const all = (await get('bob', ['assessor'], '/tenant/compliance/evidence')).json.frameworks.map((f: any) => f.id);
    expect(all.length).toBeGreaterThan(1);
    for (const query of ['framework=a&framework=b', 'framework[x]=nist-800-171-r2', 'framework=nist-800-171-r2&framework=nist-800-171-r2']) {
      const res = await get('bob', ['assessor'], `/tenant/compliance/evidence?${query}`);
      expect([query, res.status, res.json]).toEqual([query, 400, { error: 'framework must be a single catalog id' }]);
    }
    for (const framework of ['nope', 'NIST-800-171-R2', '%20', '']) { // an empty one is not known either, as before
      const res = await get('bob', ['assessor'], `/tenant/compliance/evidence?framework=${framework}`);
      expect([framework, res.status, Object.keys(res.json).sort(), res.json.frameworks]).toEqual([framework, 404, ['error', 'frameworks'], all]);
    }
  });
});
