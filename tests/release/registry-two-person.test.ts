/**
 * Enterprise M2, fourth slice: retirement is final, and two changes need a
 * second administrator before they take effect: taking the admin role away
 * from a user, and retiring a user.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  PROPOSAL_TTL_MS, ReleaseError, TenantRegistry, checkRegistryChain, getPrincipal, listRegistryEvents, registrySnapshot,
  setPrincipalRoles, setPrincipalStatus,
} from '../../src/release/index.js';
import { ALICE, BOB, startHarness, type Harness } from '../helpers/release-harness.js';

let h: Harness;
let registry: TenantRegistry;
const NOW = '2026-12-22T10:00:00.000Z';
// Seeded users hold every registry role. Carol is a third administrator.
const A = { sub: 'alice', roles: ['admin'] };
const B = { sub: 'bob', roles: ['admin'] };
const C = { sub: 'carol', roles: ['admin'] };

beforeEach(async () => {
  h = await startHarness();
  registry = new TenantRegistry(() => h.clock.now);
  registry.registerUser(A, { principalId: 'carol', displayName: 'Carol', roles: ['admin'] });
  registry.registerUser(A, { principalId: 'dan', displayName: 'Dan', roles: ['operator'] });
});
afterEach(async () => { await h.close(); });

const code = async (fn: () => unknown): Promise<string> => {
  try { await fn(); } catch (e) { return e instanceof ReleaseError ? e.code : `not a ReleaseError: ${String(e)}`; }
  return 'no error';
};
const types = () => listRegistryEvents('tenant-a').map((e) => e.type);
const provider = () => h.running.fixture.stats();

describe('a change an administrator tries to make to themselves', () => {
  it('is refused, changes nothing, and is on the registry\'s record with who tried', async () => {
    const before = getPrincipal('alice');
    expect(await code(() => registry.setRoles(A, 'alice', { roles: ['admin', 'operator'], reason: 'CANARY-reason-77aa' }))).toBe('forbidden');
    expect(await code(() => registry.setStatus(A, 'alice', 'suspended', { reason: 'CANARY-reason-77aa' }))).toBe('forbidden');
    expect(await code(() => registry.retire(A, 'alice', { reason: 'CANARY-reason-77aa' }))).toBe('forbidden');
    expect(getPrincipal('alice')).toEqual(before);
    const events = listRegistryEvents('tenant-a').slice(-3);
    expect(events.map((e) => [e.type, e.actor.id, e.subject, e.payload])).toEqual([
      ['change_refused', 'alice', 'alice', { action: 'set_roles', reasonCode: 'self_role_change' }],
      ['change_refused', 'alice', 'alice', { action: 'set_status', reasonCode: 'self_status_change' }],
      ['change_refused', 'alice', 'alice', { action: 'retire', reasonCode: 'self_retirement' }],
    ]);
    // The reason the caller typed is not kept for a refusal, and the registry's chain still checks.
    expect(JSON.stringify(events)).not.toContain('CANARY');
    expect(checkRegistryChain(listRegistryEvents('tenant-a'))).toEqual([]);
  });

  it('a refusal for the role, or for another tenant\'s person, leaves nothing', async () => {
    const count = () => listRegistryEvents('tenant-a').length + listRegistryEvents('tenant-b').length;
    const before = count();
    expect(await code(() => registry.setRoles({ sub: 'dan', roles: ['admin'] }, 'bob', { roles: ['operator'], reason: 'not an administrator' }))).toBe('forbidden');
    expect(await code(() => registry.setStatus(A, 'mallory', 'suspended', { reason: 'another tenant' }))).toBe('not_found');
    expect(count()).toBe(before);
  });
});

describe('taking the admin role away needs two administrators', () => {
  it('one administrator alone changes nothing', async () => {
    const { principal, proposal } = registry.setRoles(A, 'bob', { roles: ['operator'], reason: 'leaving the admin group' });
    expect(proposal).toMatchObject({ type: 'remove_admin_role', subject: 'bob', status: 'pending', proposedBy: 'alice', payload: { roles: ['operator'] } });
    expect(principal.roles).toContain('admin');
    expect(getPrincipal('bob')!.roles).toContain('admin');
    expect(registry.listPrincipals(B).length).toBeGreaterThan(0); // bob is still an administrator

    const id = proposal!.proposalId;
    expect(await code(() => registry.confirmProposal(A, id))).toBe('forbidden'); // the proposer
    expect(await code(() => registry.confirmProposal(B, id))).toBe('forbidden'); // the person it is about
    expect(await code(() => registry.rejectProposal(B, id, { reason: 'I disagree' }))).toBe('forbidden');
    expect(await code(() => registry.confirmProposal({ sub: 'dan', roles: ['admin'] }, id))).toBe('forbidden'); // not an administrator in the registry
    expect(await code(() => registry.confirmProposal({ sub: 'mallory', roles: ['admin'] }, id))).toBe('not_found'); // another tenant
    expect(await code(() => registry.setRoles(A, 'bob', { roles: [], reason: 'asking twice' }))).toBe('conflict');
    expect(await code(() => registry.setRoles(C, 'bob', { roles: [], reason: 'asking twice' }))).toBe('conflict');
    expect(getPrincipal('bob')!.roles).toContain('admin');
    // Nothing changed after the proposal. Each of the three tries that would have put one person on both sides
    // is on the registry's record with who tried; the two turned away for the role or the tenant, and the two
    // asked twice, are not.
    expect(listRegistryEvents('tenant-a').slice(-4).map((e) => [e.type, e.actor.id, e.subject, e.payload])).toEqual([
      ['change_proposed', A.sub, 'bob', expect.anything()],
      ['change_refused', A.sub, id, { action: 'confirm_proposal', reasonCode: 'confirmation_by_proposer' }],
      ['change_refused', B.sub, id, { action: 'confirm_proposal', reasonCode: 'confirmation_of_own_change' }],
      ['change_refused', B.sub, id, { action: 'reject_proposal', reasonCode: 'rejection_of_own_change' }],
    ]);
  });

  it('a second administrator confirms and the change is made, recorded with both names', () => {
    const id = registry.setRoles(A, 'bob', { roles: ['operator'], reason: 'leaving the admin group' }).proposal!.proposalId;
    const { principal, proposal } = registry.confirmProposal(C, id);
    expect(principal.roles).toEqual(['operator']);
    expect(proposal).toMatchObject({ status: 'confirmed', decidedBy: 'carol' });
    expect(listRegistryEvents('tenant-a').at(-1)).toMatchObject({
      type: 'roles_changed', subject: 'bob', actor: { id: 'carol' },
      payload: { roles: ['operator'], proposalId: id, proposedBy: 'alice', confirmedBy: 'carol', reason: 'leaving the admin group' },
    });
    expect(checkRegistryChain(listRegistryEvents('tenant-a'))).toEqual([]);
    expect(registrySnapshot('tenant-a').principals['bob']!.roles).toEqual(['operator']);
  });

  it('a confirmed, rejected or expired proposal cannot be confirmed again', async () => {
    const first = registry.setRoles(A, 'bob', { roles: ['operator'], reason: 'leaving the admin group' }).proposal!.proposalId;
    expect(registry.rejectProposal(C, first, { reason: 'not agreed' }).status).toBe('rejected');
    expect(await code(() => registry.confirmProposal(C, first))).toBe('conflict');
    expect(getPrincipal('bob')!.roles).toContain('admin');

    const second = registry.setRoles(A, 'bob', { roles: ['operator'], reason: 'agreed this time' }).proposal!.proposalId;
    h.clock.now = new Date(h.clock.now.getTime() + PROPOSAL_TTL_MS);
    expect(await code(() => registry.confirmProposal(C, second))).toBe('conflict');
    expect(registry.listProposals(C).map((p) => p.status)).toEqual(['rejected', 'expired']);
    expect(types().slice(-1)).toEqual(['change_expired']);

    const third = registry.setRoles(A, 'bob', { roles: ['operator'], reason: 'third time' }).proposal!.proposalId;
    registry.confirmProposal(C, third);
    expect(await code(() => registry.confirmProposal(C, third))).toBe('conflict');
    expect(getPrincipal('bob')!.roles).toEqual(['operator']);
  });

  it('the proposer may withdraw; what is confirmed is exactly what was proposed', async () => {
    const withdrawn = registry.setRoles(A, 'bob', { roles: [], reason: 'second thoughts follow' }).proposal!.proposalId;
    expect(registry.rejectProposal(A, withdrawn, { reason: 'withdrawn' }).status).toBe('rejected');

    const id = registry.setRoles(A, 'bob', { roles: ['operator'], reason: 'leaving the admin group' }).proposal!.proposalId;
    setPrincipalRoles('tenant-a', 'bob', ['admin', 'assessor'], 'changed in between', NOW);
    expect(await code(() => registry.confirmProposal(C, id))).toBe('conflict'); // roles moved since it was proposed
    expect(getPrincipal('bob')!.roles).toEqual(['admin', 'assessor']);
  });

  it('changes that keep or add the admin role still take one administrator', () => {
    expect(registry.setRoles(A, 'bob', { roles: ['admin'], reason: 'admin only' })).toMatchObject({ proposal: null, principal: { roles: ['admin'] } });
    expect(registry.setRoles(A, 'dan', { roles: ['operator', 'admin'], reason: 'promoted' }).proposal).toBeNull();
    expect(registry.setRoles(A, 'dan', { roles: ['operator'], reason: 'demoted' }).proposal).not.toBeNull();
  });
});

describe('retiring a principal', () => {
  it('an agent is retired at once, for good, and its approved release is stopped', async () => {
    const { operation } = await h.request();
    await h.service.decide(BOB, operation.operationId, { decision: 'approved', planDigest: operation.planDigest });
    const { principal, proposal } = registry.retire(B, 'release-agent', { reason: 'replaced by a new agent' });
    expect(proposal).toBeNull();
    expect(principal).toMatchObject({ status: 'suspended', retiredAt: h.clock.now.toISOString() });
    expect(await h.service.execute(ALICE, operation.operationId)).toMatchObject({ state: 'denied', reasonCode: 'principal_inactive' });
    expect(provider().writeRequests).toBe(0);

    expect(await code(() => registry.setStatus(B, 'release-agent', 'active', { reason: 'bring it back' }))).toBe('conflict');
    expect(setPrincipalStatus('tenant-a', 'release-agent', 'active', NOW)).toBe(false); // not by the low-level path either
    expect(await code(() => registry.putAgent(B, { principalId: 'release-agent', displayName: 'Again', ownerId: 'alice', scopes: [], delegators: ['alice'] }))).toBe('conflict');
    expect(getPrincipal('release-agent')).toMatchObject({ status: 'suspended', scopes: ['release:deploy:billing-api:staging'] });
    expect(registry.retire(B, 'release-agent', { reason: 'again' }).principal.retiredAt).toBe(h.clock.now.toISOString()); // no second event
    expect(types().filter((t) => t === 'principal_retired')).toHaveLength(1);
    expect((await h.request()).operation).toMatchObject({ state: 'denied' });
  });

  it('a user needs a second administrator, and then cannot come back or be registered again', async () => {
    const { principal, proposal } = registry.retire(A, 'dan', { reason: 'left the company' });
    expect(proposal).toMatchObject({ type: 'retire_user', subject: 'dan', status: 'pending' });
    expect(principal.retiredAt).toBeNull();
    expect(getPrincipal('dan')).toMatchObject({ status: 'active', retiredAt: null });
    expect(await code(() => registry.confirmProposal(A, proposal!.proposalId))).toBe('forbidden');

    const confirmed = registry.confirmProposal(B, proposal!.proposalId);
    expect(confirmed.principal).toMatchObject({ status: 'suspended' });
    expect(confirmed.principal.retiredAt).not.toBeNull();
    expect(listRegistryEvents('tenant-a').at(-1)).toMatchObject({ type: 'principal_retired', payload: { kind: 'user', proposedBy: 'alice', confirmedBy: 'bob' } });

    expect(await code(() => registry.setStatus(A, 'dan', 'active', { reason: 'rehired' }))).toBe('conflict');
    expect(await code(() => registry.setRoles(A, 'dan', { roles: ['operator'], reason: 'rehired' }))).toBe('conflict');
    expect(await code(() => registry.registerUser(A, { principalId: 'dan', displayName: 'A different Dan' }))).toBe('conflict');
    expect(await code(() => setPrincipalRoles('tenant-a', 'dan', ['admin'], 'host override', NOW))).toBe('conflict');
    expect(await code(() => h.request({}, { sub: 'dan', roles: ['operator'] }))).toBe('forbidden');
    expect(registrySnapshot('tenant-a').principals['dan']!.status).toBe('suspended');
  });

  it('refuses what an administrator may not do', async () => {
    expect(await code(() => registry.retire(A, 'alice', { reason: 'retiring myself' }))).toBe('forbidden');
    expect(await code(() => registry.retire(A, 'mallory', { reason: 'other tenant' }))).toBe('not_found');
    expect(await code(() => registry.retire({ sub: 'dan', roles: ['admin'] }, 'bob', { reason: 'not an admin' }))).toBe('forbidden');
    expect(() => registry.retire(A, 'dan', {})).toThrow(); // a reason is required
    expect(await code(() => registry.listProposals({ sub: 'mallory', roles: ['admin'] }))).toBe('no error');
    expect(registry.listProposals({ sub: 'mallory', roles: ['admin'] })).toEqual([]); // another tenant sees none of these
  });
});
