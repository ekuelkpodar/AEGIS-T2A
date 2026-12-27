/**
 * Enterprise M2, fifth slice: an agent can be required to prove it takes
 * part in a release request, with a short-lived signed credential bound to
 * that agent and tenant.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execute as sql, queryAll } from '../../src/core/database.js';
import { sign } from '../../src/core/crypto.js';
import {
  ReleaseError, TenantRegistry, exportReleaseEvidence, listRegistryEvents, verifyAgentCredential,
} from '../../src/release/index.js';
import { ALICE, BOB, startHarness, type Harness } from '../helpers/release-harness.js';

let h: Harness;
let registry: TenantRegistry;
const ADMIN = { sub: 'bob', roles: ['admin'] };
const ADMIN_B = { sub: 'mallory', roles: ['admin'] };
const AGENT = { principalId: 'release-agent', displayName: 'Release agent', ownerId: 'alice', scopes: ['release:deploy:billing-api:staging'], delegators: ['alice'] };

beforeEach(async () => {
  h = await startHarness();
  registry = new TenantRegistry(() => h.clock.now);
  registry.putAgent(ADMIN, { ...AGENT, credentialRequired: true });
});
afterEach(async () => { await h.close(); });

const code = async (fn: () => unknown): Promise<string> => {
  try { await fn(); } catch (e) { return e instanceof ReleaseError ? e.code : `not a ReleaseError: ${String(e)}`; }
  return 'no error';
};
const issue = (agent = 'release-agent', input: unknown = {}, who = ADMIN) => registry.issueAgentCredential(who, agent, input);
const provider = () => h.running.fixture.stats();
const advance = (ms: number) => { h.clock.now = new Date(h.clock.now.getTime() + ms); };

describe('an agent that requires its credential', () => {
  it('refuses a request that only names it', async () => {
    expect(await code(() => h.request())).toBe('agent_credential_invalid');
    expect(h.service.list(ALICE)).toEqual([]);
    expect(h.pdpCalls).toHaveLength(0);
  });

  it('accepts a request that carries its credential, and records which one', async () => {
    const { credential, record } = issue();
    const { operation } = await h.request({ agentCredential: credential });
    expect(operation.state).toBe('pending_review');
    const evidence = exportReleaseEvidence('tenant-a', operation.operationId, h.clock.now.toISOString())!;
    expect(evidence.timeline[0]).toMatchObject({ type: 'release_requested', payload: { agentProofId: record.credentialId } });
    await h.service.decide(BOB, operation.operationId, { decision: 'approved', planDigest: operation.planDigest });
    expect((await h.service.execute(ALICE, operation.operationId)).state).toBe('verified');
  });

  it.each([
    ['another agent\'s credential', () => {
      registry.putAgent(ADMIN, { ...AGENT, principalId: 'other-agent' });
      return issue('other-agent').credential;
    }],
    ['another tenant\'s agent credential', () => issue('release-agent-b', {}, ADMIN_B).credential],
    ['an expired credential', () => { const c = issue('release-agent', { ttlMinutes: 5 }).credential; advance(5 * 60_000); return c; }],
    ['a revoked credential', () => {
      const { credential, record } = issue();
      registry.revokeAgentCredential(ADMIN, 'release-agent', record.credentialId, { reason: 'leaked in a log' });
      return credential;
    }],
    ['a credential with its claims edited', () => {
      const [a, b, body, sig] = issue().credential.split('.');
      const claims = JSON.parse(Buffer.from(body!, 'base64url').toString());
      claims.exp = '2099-01-01T00:00:00.000Z';
      return [a, b, Buffer.from(JSON.stringify(claims)).toString('base64url'), sig].join('.');
    }],
    ['claims signed by this instance for another purpose', () => {
      const real = issue().credential.split('.');
      const body = Buffer.from(real[2]!, 'base64url').toString();
      return [real[0], real[1], real[2], Buffer.from(sign(body)).toString('base64url')].join('.'); // no credential context
    }],
    ['a credential whose record was removed', () => { const c = issue().credential; sql('DELETE FROM agent_credentials'); return c; }],
    ['something that is not a credential', () => 'aegis-agent.v1.e30.e30'],
    ['a bearer token in its place', () => 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.x'],
  ])('refuses %s', async (_name, make) => {
    const agentCredential = make();
    expect(await code(() => h.request({ agentCredential }))).toBe('agent_credential_invalid');
    expect(h.service.list(ALICE)).toEqual([]);
    expect(provider().writeRequests).toBe(0);
  });

  it('checks a credential that is offered even when the agent does not require one', async () => {
    // Dropping the requirement lets the agent do more than was approved, so it needs approval again.
    expect(registry.putAgent(ADMIN, { ...AGENT, credentialRequired: false }).record.lifecycle).toBe('registered');
    expect((await h.request()).operation).toMatchObject({ state: 'denied', reasonCode: 'agent_not_active' });
    registry.approveAgent(ADMIN, 'release-agent', { reason: 'credential no longer needed' });
    registry.activateAgent(ADMIN, 'release-agent', { reason: 'approved' });
    expect((await h.request()).operation.state).toBe('pending_review');
    expect(await code(() => h.request({ agentCredential: 'aegis-agent.v1.e30.e30' }))).toBe('agent_credential_invalid');
    expect((await h.request({ agentCredential: issue().credential })).operation.state).toBe('pending_review');
  });

  it('an update that does not mention the requirement leaves it on', async () => {
    registry.putAgent(ADMIN, { ...AGENT, displayName: 'Renamed' });
    expect(await code(() => h.request())).toBe('agent_credential_invalid');
    expect(listRegistryEvents('tenant-a').at(-1)).toMatchObject({ type: 'agent_updated', payload: { credentialRequired: true } });
  });

  it('a repeat of the same request needs a valid credential again, and a fresh one gives the same operation', async () => {
    const first = issue().credential;
    const overrides = { idempotencyKey: 'agent-credential-repeat-1' };
    const { operation } = await h.request({ ...overrides, agentCredential: first });
    expect(await code(() => h.request(overrides))).toBe('agent_credential_invalid');
    const again = await h.request({ ...overrides, agentCredential: issue().credential });
    expect([again.created, again.operation.operationId]).toEqual([false, operation.operationId]);
  });
});

describe('revoking after the request', () => {
  it('stops an approved release before any write', async () => {
    const { credential, record } = issue();
    const { operation } = await h.request({ agentCredential: credential });
    await h.service.decide(BOB, operation.operationId, { decision: 'approved', planDigest: operation.planDigest });
    expect(registry.revokeAgentCredential(ADMIN, 'release-agent', record.credentialId, { reason: 'leaked in a log' }).revokedBy).toBe('bob');
    expect(await h.service.execute(ALICE, operation.operationId)).toMatchObject({ state: 'denied', reasonCode: 'agent_credential_revoked' });
    expect(provider().writeRequests).toBe(0);
  });

  it('expiry after the request does not: the approval window governs from there', async () => {
    const { operation } = await h.request({ agentCredential: issue('release-agent', { ttlMinutes: 1 }).credential });
    await h.service.decide(BOB, operation.operationId, { decision: 'approved', planDigest: operation.planDigest });
    advance(2 * 60_000);
    expect((await h.service.execute(ALICE, operation.operationId)).state).toBe('verified');
  });
});

describe('issuing and revoking', () => {
  it('the credential is returned once and is nowhere in the database, the events or the evidence', async () => {
    const { credential, record } = issue();
    const { operation } = await h.request({ agentCredential: credential });
    const secretPart = credential.split('.')[3]!;
    const tables = queryAll<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map((t) => t.name);
    const everything = tables.map((t) => JSON.stringify(queryAll(`SELECT * FROM "${t}"`))).join('\n')
      + JSON.stringify(exportReleaseEvidence('tenant-a', operation.operationId, h.clock.now.toISOString()))
      + JSON.stringify(h.service.get(ALICE, operation.operationId));
    expect(everything).toContain(record.credentialId); // the id is recorded
    expect(everything).not.toContain(secretPart);
    expect(everything).not.toContain(credential);
    expect(listRegistryEvents('tenant-a').at(-1)).toMatchObject({
      type: 'agent_credential_issued', subject: 'release-agent', actor: { id: 'bob' }, payload: { proofId: record.credentialId, expiresAt: record.expiresAt },
    });
    expect(registry.listAgentCredentials(ADMIN, 'release-agent')).toEqual([record]);
  });

  it('refuses what it should', async () => {
    expect(await code(() => issue('release-agent', {}, { sub: 'alice', roles: ['operator'] }))).toBe('forbidden');
    expect(await code(() => issue('release-agent-b'))).toBe('not_found'); // another tenant's agent
    expect(await code(() => issue('alice'))).toBe('not_found'); // not an agent
    expect(() => issue('release-agent', { ttlMinutes: 24 * 60 + 1 })).toThrow();
    expect(() => issue('release-agent', { ttlMinutes: 0 })).toThrow();
    const { record } = issue();
    expect(await code(() => registry.revokeAgentCredential(ADMIN_B, 'release-agent-b', record.credentialId, { reason: 'not theirs' }))).toBe('not_found');
    expect(await code(() => registry.revokeAgentCredential(ADMIN, 'release-agent', 'acred_missing', { reason: 'no such id' }))).toBe('not_found');
    registry.setStatus(ADMIN, 'release-agent', 'suspended', { reason: 'under investigation' });
    expect(await code(() => issue())).toBe('conflict');
    const count = listRegistryEvents('tenant-a').length;
    registry.revokeAgentCredential(ADMIN, 'release-agent', record.credentialId, { reason: 'first' });
    registry.revokeAgentCredential(ADMIN, 'release-agent', record.credentialId, { reason: 'second' });
    expect(listRegistryEvents('tenant-a')).toHaveLength(count + 1); // revoking twice records once
  });

  it('verification is bound to tenant, agent and time', () => {
    const { credential, record } = issue('release-agent', { ttlMinutes: 10 });
    const now = h.clock.now;
    expect(verifyAgentCredential(credential, 'tenant-a', 'release-agent', now)).toBe(record.credentialId);
    expect(verifyAgentCredential(credential, 'tenant-b', 'release-agent', now)).toBeNull();
    expect(verifyAgentCredential(credential, 'tenant-a', 'release-agent-b', now)).toBeNull();
    expect(verifyAgentCredential(credential, 'tenant-a', 'release-agent', new Date(now.getTime() + 10 * 60_000))).toBeNull();
    expect(verifyAgentCredential(credential, 'tenant-a', 'release-agent', new Date(now.getTime() - 1000))).toBeNull();
    for (const bad of [undefined, null, 42, '', 'a.b.c.d', credential + 'x', credential.slice(0, -2), 'x'.repeat(5000)]) {
      expect(verifyAgentCredential(bad, 'tenant-a', 'release-agent', now)).toBeNull();
    }
  });
});
