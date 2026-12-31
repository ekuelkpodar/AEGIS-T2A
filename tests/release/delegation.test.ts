/**
 * Enterprise M2: scoped, temporary delegation. A grant is only as good as
 * everything above it: scopes intersect down the chain, and expiry or
 * revocation anywhere above ends everything below.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execute as sql } from '../../src/core/database.js';
import {
  DelegationService, MAX_DELEGATION_TTL_MS, ReleaseError, TenantRegistry, exportReleaseEvidence, listRegistryEvents, registrySnapshot,
  setPrincipalStatus,
} from '../../src/release/index.js';
import { ALICE, BOB, startHarness, type Harness } from '../helpers/release-harness.js';

let h: Harness;
let delegation: DelegationService;
let registry: TenantRegistry;
const ADMIN = { sub: 'bob', roles: ['admin'] };
const DEPLOY = 'release:deploy:billing-api:staging';
const READ = 'release:read:billing-api:staging';
const op = (sub: string) => ({ sub, roles: ['operator'] });
const NOW = '2026-12-22T10:00:00.000Z';

beforeEach(async () => {
  h = await startHarness();
  delegation = new DelegationService(() => h.clock.now);
  registry = new TenantRegistry(() => h.clock.now);
  for (const id of ['carol', 'dan', 'erin']) registry.registerUser(ADMIN, { principalId: id, displayName: id, roles: ['operator'] });
  // The agent holds two scopes; alice is its only delegator. (Narrowing nothing, so it stays active.)
  sql("UPDATE governed_principals SET scopes = ? WHERE principal_id = 'release-agent'", [JSON.stringify([DEPLOY, READ])]);
});
afterEach(async () => { await h.close(); });

const code = async (fn: () => unknown): Promise<string> => {
  try { await fn(); } catch (e) { return e instanceof ReleaseError ? e.code : `not a ReleaseError: ${String(e)}`; }
  return 'no error';
};
const hours = (n: number) => { h.clock.now = new Date(h.clock.now.getTime() + n * 3_600_000); };
const inHours = (n: number) => new Date(h.clock.now.getTime() + n * 3_600_000).toISOString();
const grant = (from: string, to: string, extra: Record<string, unknown> = {}) =>
  delegation.grant(op(from), { agentId: 'release-agent', granteeId: to, scopes: [DEPLOY], reason: 'covering the release this week', ...extra });
const state = async (sub: string) => (await h.request({}, op(sub))).operation;
const provider = () => h.running.fixture.stats();

describe('acting under a grant', () => {
  it('a user who is neither a delegator nor a grantee cannot use the agent; a grantee can, and the request says by what right', async () => {
    expect(await state('carol')).toMatchObject({ state: 'denied', reasonCode: 'delegation_missing' });
    const g = grant('alice', 'carol');
    expect(g).toMatchObject({ grantorId: 'alice', granteeId: 'carol', depth: 1, parentGrantId: null, scopes: [DEPLOY] });
    const operation = await state('carol');
    expect(operation.state).toBe('pending_review');
    const evidence = exportReleaseEvidence('tenant-a', operation.operationId, h.clock.now.toISOString())!;
    expect(evidence.timeline[0]!.payload).toMatchObject({ delegationGrantId: g.grantId });
    expect(evidence.registry!.records.at(-1)).toMatchObject({ type: 'delegation_granted', subject: 'release-agent', payload: { grantId: g.grantId, granteeId: 'carol' } });
    expect((await h.request()).operation.state).toBe('pending_review'); // the delegator herself still can
    expect(registrySnapshot('tenant-a', h.clock.now).principals['release-agent']!.grants).toEqual({ carol: [DEPLOY] });
  });

  it('a grant for reading does not allow a deploy', async () => {
    grant('alice', 'carol', { scopes: [READ] });
    expect(await state('carol')).toMatchObject({ state: 'denied', reasonCode: 'delegation_missing' });
  });

  it('a grant ends when it expires', async () => {
    grant('alice', 'carol', { expiresAt: inHours(2) });
    hours(1);
    expect((await state('carol')).state).toBe('pending_review');
    hours(1);
    expect(await state('carol')).toMatchObject({ state: 'denied', reasonCode: 'delegation_missing' });
    expect(registrySnapshot('tenant-a', h.clock.now).principals['release-agent']!.grants).toBeUndefined();
  });

  it('revoking after approval stops the release before any write', async () => {
    const g = grant('alice', 'carol');
    const operation = await state('carol');
    await h.service.decide(BOB, operation.operationId, { decision: 'approved', planDigest: operation.planDigest });
    delegation.revoke(op('alice'), g.grantId, { reason: 'cover no longer needed' });
    expect(await h.service.execute(op('carol'), operation.operationId)).toMatchObject({ state: 'denied', reasonCode: 'delegation_missing' });
    expect(provider().writeRequests).toBe(0);
    expect(listRegistryEvents('tenant-a').at(-1)).toMatchObject({ type: 'delegation_revoked', actor: { id: 'alice' }, payload: { grantId: g.grantId } });
  });
});

describe('chains', () => {
  it('a grantee can pass on part of a grant; the effect is the intersection all the way up', async () => {
    const first = grant('alice', 'carol', { scopes: [DEPLOY, READ] });
    const second = grant('carol', 'dan', { parentGrantId: first.grantId, scopes: [DEPLOY] });
    expect(second).toMatchObject({ depth: 2, parentGrantId: first.grantId });
    expect((await state('dan')).state).toBe('pending_review');
    // The agent loses the deploy scope: everything below loses it too, with no grant touched.
    sql("UPDATE governed_principals SET scopes = ? WHERE principal_id = 'release-agent'", [JSON.stringify([READ])]);
    expect(delegation.list(ADMIN).map((g) => [g.granteeId, g.effective])).toEqual([['carol', [READ]], ['dan', []]]);
    expect((await state('dan')).state).toBe('denied');
  });

  it.each([
    ['the parent grant is revoked', () => delegation.revoke(op('alice'), first().grantId, { reason: 'ended early' })],
    ['an administrator revokes the parent', () => delegation.revoke(ADMIN, first().grantId, { reason: 'ended by admin' })],
    ['the parent grant expires', () => hours(3)],
    ['the first grantor stops being a delegator', () => sql("UPDATE governed_principals SET delegators = '[\"bob\"]' WHERE principal_id = 'release-agent'")],
    ['the first grantor is suspended', () => setPrincipalStatus('tenant-a', 'alice', 'suspended', NOW)],
    ['the middle holder is suspended', () => setPrincipalStatus('tenant-a', 'carol', 'suspended', NOW)],
  ])('a grant made under another ends when %s', async (_name, change) => {
    const parent = grant('alice', 'carol', { expiresAt: inHours(3) });
    grant('carol', 'dan', { parentGrantId: parent.grantId });
    expect((await state('dan')).state).toBe('pending_review');
    change();
    expect(await state('dan')).toMatchObject({ state: 'denied', reasonCode: 'delegation_missing' });
    expect(registrySnapshot('tenant-a', h.clock.now).principals['release-agent']!.grants?.['dan']).toBeUndefined();
  });
  const first = () => delegation.list(ADMIN)[0]!;

  it('refuses a grant wider or longer than what the grantor holds, a loop, and a chain that is too long', async () => {
    const parent = grant('alice', 'carol', { scopes: [READ], expiresAt: inHours(4) });
    const under = (extra: Record<string, unknown>) => code(() => grant('carol', 'dan', { parentGrantId: parent.grantId, scopes: [READ], ...extra }));
    expect(await under({ scopes: [DEPLOY] })).toBe('invalid_request'); // wider than the parent
    expect(await under({ scopes: ['release:deploy:ledger-api:staging'] })).toBe('invalid_request'); // wider than the agent
    expect(await under({ expiresAt: inHours(5) })).toBe('invalid_request'); // outlives the parent
    expect(await under({})).toBe('no error');
    const child = delegation.list(ADMIN).find((g) => g.granteeId === 'dan')!;
    expect(Date.parse(child.expiresAt)).toBeLessThanOrEqual(Date.parse(parent.expiresAt)); // default expiry is capped by the parent

    expect(await code(() => grant('carol', 'alice', { parentGrantId: parent.grantId, scopes: [READ] }))).toBe('invalid_request'); // back to the top
    expect(await code(() => grant('dan', 'carol', { parentGrantId: child.grantId, scopes: [READ] }))).toBe('invalid_request'); // back up the chain
    expect(await code(() => grant('dan', 'erin', { parentGrantId: child.grantId, scopes: [READ] }))).toBe('invalid_request'); // a third hop
    expect(await code(() => grant('alice', 'alice'))).toBe('invalid_request');
    // Each try to pass a right back up, past the limit, or to oneself is on the registry's record with who tried.
    expect(listRegistryEvents('tenant-a').filter((e) => e.type === 'change_refused').map((e) => [e.actor.id, e.subject, e.payload])).toEqual([
      // The two tries earlier in this test to grant more than was held.
      ['carol', 'release-agent', { action: 'grant_delegation', reasonCode: 'grant_beyond_held' }],
      ['carol', 'release-agent', { action: 'grant_delegation', reasonCode: 'grant_beyond_held' }],
      ['carol', 'release-agent', { action: 'grant_delegation', reasonCode: 'grant_loops_back' }],
      // dan's grant is already at the limit, which is looked at before the loop is.
      ['dan', 'release-agent', { action: 'grant_delegation', reasonCode: 'grant_too_deep' }],
      ['dan', 'release-agent', { action: 'grant_delegation', reasonCode: 'grant_too_deep' }],
      ['alice', 'release-agent', { action: 'grant_delegation', reasonCode: 'grant_to_self' }],
    ]);
  });

  it('refuses a grant from someone who does not hold the right', async () => {
    expect(await code(() => grant('carol', 'dan'))).toBe('forbidden'); // not a delegator, names no grant
    const parent = grant('alice', 'carol');
    expect(await code(() => grant('dan', 'erin', { parentGrantId: parent.grantId }))).toBe('forbidden'); // someone else's grant
    expect(listRegistryEvents('tenant-a').filter((e) => e.type === 'change_refused').map((e) => [e.actor.id, e.subject, e.payload])).toEqual([
      ['carol', 'release-agent', { action: 'grant_delegation', reasonCode: 'not_a_delegator' }],
      ['dan', 'release-agent', { action: 'grant_delegation', reasonCode: 'grant_not_held' }],
    ]);
    expect(await code(() => delegation.grant({ sub: 'carol', roles: ['approver'] }, { agentId: 'release-agent', granteeId: 'dan', scopes: [DEPLOY], parentGrantId: parent.grantId, reason: 'no operator role' }))).toBe('forbidden');
    expect(await code(() => grant('alice', 'mallory'))).toBe('invalid_request'); // another tenant's user
    expect(await code(() => delegation.grant(op('mallory'), { agentId: 'release-agent', granteeId: 'carol', scopes: [DEPLOY], reason: 'other tenant' }))).toBe('not_found');
    expect(await code(() => grant('alice', 'dan', { expiresAt: new Date(h.clock.now.getTime() + MAX_DELEGATION_TTL_MS + 1000).toISOString() }))).toBe('invalid_request');
    expect(await code(() => grant('alice', 'dan', { expiresAt: inHours(-1) }))).toBe('invalid_request');
    expect(() => grant('alice', 'dan', { scopes: [] })).toThrow();
    expect(() => grant('alice', 'dan', { tenantId: 'tenant-b' })).toThrow(/Unrecognized key/);
    registry.setStatus(ADMIN, 'release-agent', 'suspended', { reason: 'paused' });
    expect(await code(() => grant('alice', 'dan'))).toBe('conflict');
  });

  it('only the grantor, someone above them, or an administrator can revoke; others learn nothing', async () => {
    const parent = grant('alice', 'carol');
    const child = grant('carol', 'dan', { parentGrantId: parent.grantId });
    expect(await code(() => delegation.revoke(op('dan'), child.grantId, { reason: 'my own' }))).toBe('not_found'); // the grantee
    expect(await code(() => delegation.revoke(op('erin'), child.grantId, { reason: 'nosy' }))).toBe('not_found');
    expect(await code(() => delegation.revoke({ sub: 'mallory', roles: ['admin'] }, child.grantId, { reason: 'other tenant' }))).toBe('not_found');
    expect(await code(() => delegation.revoke(op('alice'), 'dgr_missing', { reason: 'no such grant' }))).toBe('not_found');
    expect(delegation.revoke(op('alice'), child.grantId, { reason: 'above the grantor' }).revokedBy).toBe('alice');
    const count = listRegistryEvents('tenant-a').length;
    delegation.revoke(op('carol'), child.grantId, { reason: 'again' });
    expect(listRegistryEvents('tenant-a')).toHaveLength(count); // revoking twice records once
    expect(delegation.list(op('erin'))).toEqual([]);
    expect(delegation.list(op('dan')).map((g) => g.grantId)).toEqual([child.grantId]);
    expect(delegation.list(ADMIN)).toHaveLength(2);
    void ALICE;
  });
});
