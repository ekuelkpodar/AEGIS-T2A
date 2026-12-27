/**
 * Enterprise M2, third slice: roles are held in the tenant registry. A role
 * counts only when the verified token and the registry both grant it, so
 * taking a role away in the registry ends it at once, whatever a token issued
 * earlier still says.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ReleaseError, TenantRegistry, checkRegistryChain, exportReleaseEvidence, getPrincipal, listRegistryEvents, registrySnapshot, setPrincipalRoles,
} from '../../src/release/index.js';
import { ALICE, BOB, startHarness, type Harness } from '../helpers/release-harness.js';

let h: Harness;
let registry: TenantRegistry;
beforeEach(async () => {
  h = await startHarness();
  registry = new TenantRegistry(() => h.clock.now);
  // Alice starts without admin, so one administrator (bob) can change her roles; taking admin away needs two
  // (tests/release/registry-two-person.test.ts).
  setPrincipalRoles('tenant-a', 'alice', ['operator', 'approver', 'assessor'], 'test setup', '2026-12-22T10:00:00.000Z');
});
afterEach(async () => { await h.close(); });

const NOW = '2026-12-22T10:00:00.000Z';
const ADMIN = { sub: 'bob', roles: ['admin'] }; // bob is seeded with every registry role
const provider = () => h.running.fixture.stats();
const code = async (fn: () => unknown): Promise<string> => {
  try { await fn(); } catch (e) { return e instanceof ReleaseError ? e.code : `not a ReleaseError: ${String(e)}`; }
  return 'no error';
};
const host = (id: string, roles: string[]) => setPrincipalRoles('tenant-a', id, roles, 'test setup', NOW);
async function approved() {
  const { operation } = await h.request();
  await h.service.decide(BOB, operation.operationId, { decision: 'approved', planDigest: operation.planDigest });
  return operation;
}

describe('a role needs both the token and the registry', () => {
  it('a token role the registry does not grant is refused', async () => {
    host('alice', ['approver']);
    expect(await code(() => h.request())).toBe('forbidden');
    host('bob', ['operator']);
    const { operation } = await h.request({}, { sub: 'bob', roles: ['operator'] });
    expect(await code(() => h.service.decide(BOB, operation.operationId, { decision: 'approved', planDigest: operation.planDigest }))).toBe('forbidden');
    expect(provider().writeRequests).toBe(0);
  });

  it('a registry role the token does not carry is refused', async () => {
    expect(await code(() => h.request({}, { sub: 'alice', roles: ['approver'] }))).toBe('forbidden');
    expect(await code(() => h.request({}, { sub: 'alice', roles: [] }))).toBe('forbidden');
  });

  it('admin stands for every role, but only where both sides say admin', async () => {
    host('alice', ['admin']);
    expect((await h.request({}, { sub: 'alice', roles: ['admin'] })).operation.state).toBe('pending_review');
    expect((await h.request({}, ALICE)).operation.state).toBe('pending_review'); // token operator, registry admin
    host('alice', ['operator']);
    expect((await h.request({}, { sub: 'alice', roles: ['admin'] })).operation.state).toBe('pending_review'); // token admin, registry operator
    host('alice', []);
    expect(await code(() => h.request({}, { sub: 'alice', roles: ['admin'] }))).toBe('forbidden');
  });

  it('a user with no roles can still read their tenant\'s operations', async () => {
    const { operation } = await h.request();
    host('alice', []);
    expect(h.service.get(ALICE, operation.operationId).operationId).toBe(operation.operationId);
  });

  it('tenant administration needs the admin role in the registry too', async () => {
    host('alice', ['operator']);
    const tokenOnlyAdmin = { sub: 'alice', roles: ['admin'] };
    expect(await code(() => registry.listPrincipals(tokenOnlyAdmin))).toBe('forbidden');
    expect(await code(() => registry.setRoles(tokenOnlyAdmin, 'bob', { roles: [], reason: 'takeover attempt' }))).toBe('forbidden');
    expect(await code(() => registry.listPrincipals({ sub: 'bob', roles: ['operator'] }))).toBe('forbidden'); // registry admin, token not
    expect(registry.listPrincipals(ADMIN).length).toBeGreaterThan(0);
  });
});

describe('removing a role stops work already under way', () => {
  it('operator role removed after approval: the requester can no longer dispatch, and gets it back with the role', async () => {
    const op = await approved();
    registry.setRoles(ADMIN, 'alice', { roles: ['assessor'], reason: 'moved to audit' });
    expect(await code(() => h.service.execute(ALICE, op.operationId))).toBe('forbidden'); // the same token as before
    expect(provider().writeRequests).toBe(0);
    expect(h.service.get(ALICE, op.operationId).state).toBe('approved'); // refused, not consumed
    expect(await code(() => h.request())).toBe('forbidden');
    registry.setRoles(ADMIN, 'alice', { roles: ['operator'], reason: 'back on the team' });
    expect((await h.service.execute(ALICE, op.operationId)).state).toBe('verified');
  });

  it('approver role removed before the decision: the approval is refused', async () => {
    const { operation } = await h.request();
    host('bob', ['operator']);
    expect(await code(() => h.service.decide(BOB, operation.operationId, { decision: 'approved', planDigest: operation.planDigest }))).toBe('forbidden');
    expect(h.service.get(ALICE, operation.operationId).state).toBe('pending_review');
  });

  it('approver role removed after the approval: the approved release is stopped before any write', async () => {
    const op = await approved();
    host('bob', ['operator']);
    expect(await h.service.execute(ALICE, op.operationId)).toMatchObject({ state: 'denied', reasonCode: 'role_missing' });
    expect(provider().writeRequests).toBe(0);
    expect(exportReleaseEvidence('tenant-a', op.operationId, h.clock.now.toISOString())!.timeline.slice(-1)[0])
      .toMatchObject({ type: 'dispatch_blocked', payload: { reasonCode: 'role_missing', providerWrites: 0 } });
    // Giving the role back does not revive it; a new request and a new approval are needed.
    host('bob', ['approver']);
    expect((await h.service.execute(ALICE, op.operationId)).state).toBe('denied');
    const again = await approved();
    expect((await h.service.execute(ALICE, again.operationId)).state).toBe('verified');
  });
});

describe('changing roles', () => {
  it('is recorded with before, after, who and why, in a chain that verifies', () => {
    registry.setRoles(ADMIN, 'alice', { roles: ['operator', 'operator', 'assessor'], reason: 'narrowing access' });
    expect(getPrincipal('alice')!.roles).toEqual(['assessor', 'operator']);
    const events = listRegistryEvents('tenant-a');
    expect(events.at(-1)).toMatchObject({
      type: 'roles_changed', subject: 'alice', actor: { id: 'bob', type: 'user' },
      payload: { roles: ['assessor', 'operator'], before: ['approver', 'assessor', 'operator'], reason: 'narrowing access' },
    });
    expect(checkRegistryChain(events)).toEqual([]);
    const count = events.length;
    registry.setRoles(ADMIN, 'alice', { roles: ['assessor', 'operator'], reason: 'same again' });
    expect(listRegistryEvents('tenant-a')).toHaveLength(count); // no change, no event
    expect(listRegistryEvents('tenant-a').at(-1)).toMatchObject({ actor: { type: 'user' } });
    setPrincipalRoles('tenant-a', 'alice', ['admin'], 'restore an administrator', NOW);
    expect(listRegistryEvents('tenant-a').at(-1)).toMatchObject({ type: 'roles_changed', actor: { type: 'host' }, payload: { roles: ['admin'] } });
  });

  it('is published to the policy engine with the rest of the registry', () => {
    const before = registrySnapshot('tenant-a');
    registry.setRoles(ADMIN, 'alice', { roles: ['assessor'], reason: 'narrowing access' });
    const after = registrySnapshot('tenant-a');
    expect(after.principals['alice']!.roles).toEqual(['assessor']);
    expect(after.digest).not.toBe(before.digest);
  });

  it('refuses what an administrator may not do', async () => {
    expect(await code(() => registry.setRoles(ADMIN, 'bob', { roles: [], reason: 'stepping down' }))).toBe('forbidden'); // own roles
    expect(await code(() => registry.setRoles(ADMIN, 'mallory', { roles: ['admin'], reason: 'other tenant' }))).toBe('not_found');
    expect(await code(() => registry.setRoles({ sub: 'mallory', roles: ['admin'] }, 'alice', { roles: [], reason: 'other tenant' }))).toBe('not_found');
    expect(await code(() => registry.setRoles(ADMIN, 'release-agent', { roles: ['operator'], reason: 'agents have scopes' }))).toBe('invalid_request');
    expect(() => registry.setRoles(ADMIN, 'alice', { roles: ['superuser'], reason: 'not a role' })).toThrow();
    expect(() => registry.setRoles(ADMIN, 'alice', { roles: ['operator'] })).toThrow(); // a reason is required
    expect(() => registry.setRoles(ADMIN, 'alice', { roles: ['operator'], reason: 'ok then', tenantId: 'tenant-b' })).toThrow(/Unrecognized key/);
    expect(await code(() => setPrincipalRoles('tenant-b', 'alice', ['admin'], 'wrong tenant', NOW))).toBe('not_found');
    expect(getPrincipal('alice')!.roles).toEqual(['approver', 'assessor', 'operator']);
    expect(getPrincipal('mallory')!.roles).toContain('admin');
  });

  it('a new user holds only the roles given at registration, and the first administrator holds admin', () => {
    expect(registry.registerUser(ADMIN, { principalId: 'nia.new', displayName: 'Nia' }).roles).toEqual([]);
    expect(registry.registerUser(ADMIN, { principalId: 'omar.ops', displayName: 'Omar', roles: ['operator'] }).roles).toEqual(['operator']);
    expect(listRegistryEvents('tenant-a').at(-1)).toMatchObject({ type: 'user_registered', payload: { roles: ['operator'] } });
  });
});
