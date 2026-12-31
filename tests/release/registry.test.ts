/**
 * Enterprise M2, first slice: the tenant registry. Who may change it, what a
 * change records, and that a change made after an approval stops the release.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execute as sql } from '../../src/core/database.js';
import { getKeystore, verifySignature } from '../../src/core/crypto.js';
import {
  TenantRegistry, bootstrapTenant, checkRegistryChain, describePlan, planDigest, getPrincipal, getTenant, listRegistryEvents, registrySnapshot, setTenantStatus,
} from '../../src/release/index.js';
import { ARTIFACTS } from '../helpers/release-fixture.js';
import { ALICE, BOB, startHarness, type Harness } from '../helpers/release-harness.js';

const NOW = '2026-12-22T10:00:00.000Z';
const ADA = { sub: 'ada.admin', roles: ['admin'] };
const OTHER = { sub: 'omar.admin', roles: ['admin'] };
const code = (fn: () => unknown): string => { try { fn(); return 'no error'; } catch (e) { return (e as { code?: string }).code ?? `other: ${String(e)}`; } };

let h: Harness;
let registry: TenantRegistry;

beforeEach(async () => {
  h = await startHarness();
  registry = new TenantRegistry(() => h.clock.now);
  bootstrapTenant({ tenantId: 'northwind', displayName: 'Northwind (synthetic)', adminId: 'ada.admin', adminName: 'Ada Admin' }, NOW);
  bootstrapTenant({ tenantId: 'contoso', displayName: 'Contoso (synthetic)', adminId: 'omar.admin', adminName: 'Omar Admin' }, NOW);
});
afterEach(async () => {
  await h.close();
});

const agent = (overrides: Record<string, unknown> = {}) => ({
  principalId: 'deploy-bot', displayName: 'Deploy bot', ownerId: 'ada.admin',
  scopes: ['release:deploy:billing-api:staging'], delegators: ['rita.requester'], ...overrides,
});
const target = (overrides: Record<string, unknown> = {}) => ({
  project: 'payments', service: 'billing-api', environment: 'staging', owner: 'payments-team', accountableTeam: 'platform',
  allowedArtifacts: [ARTIFACTS.current, ARTIFACTS.next], ...overrides,
});

describe('bootstrap (host operation)', () => {
  it('creates a tenant and its first administrator, once', () => {
    expect(getTenant('northwind')).toEqual({ tenantId: 'northwind', displayName: 'Northwind (synthetic)', status: 'active' });
    expect(getPrincipal('ada.admin')).toMatchObject({ tenantId: 'northwind', kind: 'user', status: 'active' });
    expect(listRegistryEvents('northwind').map((e) => [e.type, e.actor.type, e.subject])).toEqual([
      ['tenant_created', 'host', 'northwind'], ['user_registered', 'host', 'ada.admin'],
    ]);
    expect(code(() => bootstrapTenant({ tenantId: 'northwind', displayName: 'x', adminId: 'eve.admin', adminName: 'Eve' }, NOW))).toBe('conflict');
    // Cannot take over a tenant id that already has principals, or reuse someone's principal id.
    expect(code(() => bootstrapTenant({ tenantId: 'tenant-a', displayName: 'x', adminId: 'eve.admin', adminName: 'Eve' }, NOW))).toBe('conflict');
    expect(code(() => bootstrapTenant({ tenantId: 'fabrikam', displayName: 'x', adminId: 'alice', adminName: 'Eve' }, NOW))).toBe('conflict');
    expect(getTenant('fabrikam')).toBeNull();
  });
});

describe('who may administer', () => {
  it('needs the admin role and an active registration in the tenant', () => {
    expect(code(() => registry.listPrincipals({ sub: 'ada.admin', roles: ['operator', 'approver'] }))).toBe('forbidden');
    expect(code(() => registry.listPrincipals({ sub: 'ghost', roles: ['admin'] }))).toBe('unknown_principal');
    expect(registry.listPrincipals(ADA).map((p) => p.principalId)).toEqual(['ada.admin']);
    setTenantStatus('northwind', 'suspended', 'contract ended', NOW);
    expect(code(() => registry.listPrincipals(ADA))).toBe('forbidden');
  });

  it('never reaches another tenant', () => {
    registry.registerUser(ADA, { principalId: 'rita.requester', displayName: 'Rita' });
    registry.putAgent(ADA, agent());
    // The other tenant's administrator sees none of it and cannot touch it.
    expect(registry.listPrincipals(OTHER).map((p) => p.principalId)).toEqual(['omar.admin']);
    expect(code(() => registry.setStatus(OTHER, 'rita.requester', 'suspended', { reason: 'not mine' }))).toBe('not_found');
    expect(code(() => registry.setStatus(OTHER, 'no-such-person', 'suspended', { reason: 'not mine' }))).toBe('not_found');
    expect(code(() => registry.putAgent(OTHER, agent({ ownerId: 'omar.admin', delegators: [] })))).toBe('conflict');
    expect(code(() => registry.registerUser(OTHER, { principalId: 'rita.requester', displayName: 'Copy' }))).toBe('conflict');
    expect(code(() => registry.putAgent(OTHER, agent({ principalId: 'their-bot', ownerId: 'ada.admin', delegators: [] })))).toBe('invalid_request');
    expect(code(() => registry.putAgent(OTHER, agent({ principalId: 'their-bot', ownerId: 'omar.admin', delegators: ['rita.requester'] })))).toBe('invalid_request');
    expect(getPrincipal('rita.requester')).toMatchObject({ tenantId: 'northwind', status: 'active' });
    expect(registry.events(OTHER).every((e) => e.tenantId === 'contoso')).toBe(true);
    expect(registry.listTargets(OTHER)).toEqual([]);
  });

  it('ignores tenant or status fields in a request', () => {
    expect(() => registry.registerUser(ADA, { principalId: 'rita.requester', displayName: 'Rita', tenantId: 'contoso' })).toThrow(/Unrecognized key/);
    expect(() => registry.putAgent(ADA, agent({ status: 'active', tenantId: 'contoso' }))).toThrow(/Unrecognized key/);
    expect(() => registry.putTarget(ADA, target({ adapterId: 'shell', tenantId: 'contoso' }))).toThrow(/Unrecognized key/);
    expect(() => registry.putAgent(ADA, agent({ scopes: ['*'] }))).toThrow(/release:<deploy\|read>/);
    expect(() => registry.putAgent(ADA, agent({ scopes: ['release:deploy:*:production'] }))).toThrow();
  });

  it('an administrator cannot suspend themselves', () => {
    expect(code(() => registry.setStatus(ADA, 'ada.admin', 'suspended', { reason: 'leaving today' }))).toBe('forbidden');
    expect(getPrincipal('ada.admin')!.status).toBe('active');
  });
});

describe('every change is recorded', () => {
  it('writes a hash-linked, signed event with before and after, in the same transaction', () => {
    registry.registerUser(ADA, { principalId: 'rita.requester', displayName: 'Rita' });
    expect(registry.putAgent(ADA, agent())).toMatchObject({ created: true, agent: { ownerId: 'ada.admin', status: 'active' } });
    expect(registry.putAgent(ADA, agent({ scopes: [] }))).toMatchObject({ created: false, agent: { scopes: [] } });
    registry.setStatus(ADA, 'deploy-bot', 'suspended', { reason: 'unexpected activity, password=CANARY-reg-5521' });
    registry.setStatus(ADA, 'deploy-bot', 'suspended', { reason: 'again, no change' }); // no-op: no event
    registry.putTarget(ADA, target());
    registry.putTarget(ADA, target({ allowedArtifacts: [ARTIFACTS.current] }));

    const events = registry.events(ADA);
    expect(events.map((e) => e.type)).toEqual([
      'tenant_created', 'user_registered', 'user_registered', 'agent_registered', 'agent_updated',
      'principal_suspended', 'target_registered', 'target_updated',
    ]);
    expect(events[4]).toMatchObject({ actor: { id: 'ada.admin', type: 'user' }, subject: 'deploy-bot', payload: { scopes: [], before: { scopes: ['release:deploy:billing-api:staging'] } } });
    expect(events[7]!.payload).toMatchObject({ adapter: 'release-service@1.0.0', before: { allowedArtifacts: [ARTIFACTS.current, ARTIFACTS.next] } });
    expect(JSON.stringify(events)).not.toContain('CANARY-reg-5521');
    expect(checkRegistryChain(events)).toEqual([]);
    for (const e of events) expect(verifySignature(e.recordHash, e.signature)).toBe(true);
    expect(getKeystore().verificationKeys().length).toBeGreaterThan(0);

    const edited = events.map((e) => ({ ...e }));
    edited[5] = { ...edited[5]!, subject: 'someone-else' };
    expect(checkRegistryChain(edited)).toEqual(['record 6: content does not match its hash']);
    expect(checkRegistryChain(events.filter((e) => e.seq !== 3)).length).toBeGreaterThan(0);
  });

  it('an allowlisted artifact may carry the commit it was built from; it is recorded, and not published to policy', () => {
    const commit = 'a84d88e7554fc1fa21bcbc4efae3c782a70d2b9d';
    registry.putTarget(ADA, target());
    registry.putTarget(ADA, target({ allowedArtifacts: [ARTIFACTS.current, { ...ARTIFACTS.next, commit }] }));
    const stored = registry.listTargets(ADA).find((t) => t.service === 'billing-api')!;
    expect(stored.allowedArtifacts).toEqual([ARTIFACTS.current, { ...ARTIFACTS.next, commit }]);
    // The change is in the registry's own record, with what was there before.
    const updated = registry.events(ADA).filter((e) => e.type === 'target_updated').pop()!;
    expect(updated.payload).toMatchObject({ allowedArtifacts: [ARTIFACTS.current, { ...ARTIFACTS.next, commit }], before: { allowedArtifacts: [ARTIFACTS.current, ARTIFACTS.next] } });
    expect(checkRegistryChain(registry.events(ADA))).toEqual([]);
    // What policy is given is the version and digest, as before.
    expect(JSON.stringify(registrySnapshot('northwind').targets)).not.toContain(commit);

    // Only a full lower-case commit id, and nothing else beside it.
    for (const bad of ['a84d88e', commit.toUpperCase(), `${commit}0`, 'main', '']) {
      expect(() => registry.putTarget(ADA, target({ allowedArtifacts: [{ ...ARTIFACTS.next, commit: bad }] })), bad).toThrow();
    }
    expect(() => registry.putTarget(ADA, target({ allowedArtifacts: [{ ...ARTIFACTS.next, branch: 'main' }] }))).toThrow();
  });

  it('a target may name its source repository; the change is recorded, and leaving it out removes it', () => {
    const sourceRepository = { provider: 'github', owner: 'acme', repo: 'billing-api' };
    registry.putTarget(ADA, target());
    expect(registry.listTargets(ADA)[0]).not.toHaveProperty('sourceRepository');
    registry.putTarget(ADA, target({ sourceRepository }));
    expect(registry.listTargets(ADA)[0]!.sourceRepository).toEqual(sourceRepository);
    registry.putTarget(ADA, target());
    expect(registry.listTargets(ADA)[0]).not.toHaveProperty('sourceRepository');

    const updates = registry.events(ADA).filter((e) => e.type === 'target_updated');
    expect(updates[0]!.payload).toMatchObject({ sourceRepository });
    expect(updates[0]!.payload['before']).not.toHaveProperty('sourceRepository');
    expect(updates[1]!.payload).not.toHaveProperty('sourceRepository');
    expect(updates[1]!.payload).toMatchObject({ before: { sourceRepository } });
    expect(checkRegistryChain(registry.events(ADA))).toEqual([]);

    // A name that could change which path is asked of the source host is refused.
    for (const bad of [{ owner: 'acme/x' }, { owner: '-acme' }, { owner: '' }, { repo: '..' }, { repo: 'a/b' }, { repo: 'a b' }, { provider: 'gitlab' }, { url: 'https://example.com' }]) {
      expect(() => registry.putTarget(ADA, target({ sourceRepository: { ...sourceRepository, ...bad } })), JSON.stringify(bad)).toThrow();
    }
  });

  it('events cannot be changed or deleted, and a change that cannot be recorded is not made', () => {
    expect(() => sql("UPDATE registry_events SET subject = 'x' WHERE tenant_id = 'northwind'")).toThrow(/append-only/);
    expect(() => sql("DELETE FROM registry_events WHERE tenant_id = 'northwind'")).toThrow(/append-only/);
    sql(`CREATE TRIGGER block_registry BEFORE INSERT ON registry_events BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    expect(() => registry.registerUser(ADA, { principalId: 'rita.requester', displayName: 'Rita' })).toThrow(/disk full/);
    expect(getPrincipal('rita.requester')).toBeNull();
    sql('DROP TRIGGER block_registry');
  });
});

describe('a registry change after approval stops the release', () => {
  // tenant-a is the harness's seeded tenant; give it an administrator through its own registry row.
  const ADMIN_A = { sub: 'amy.admin', roles: ['admin'] };
  beforeEach(() => {
    sql("INSERT INTO governed_principals (principal_id, tenant_id, kind, status, display_name, roles, created_at, updated_at) VALUES ('amy.admin', 'tenant-a', 'user', 'active', 'Amy', '[\"admin\"]', ?, ?)", [NOW, NOW]);
  });
  const provider = () => ({ ...h.running.fixture.stats(), ...h.running.fixture.snapshot('billing-api') });
  async function approved() {
    const { operation } = await h.request();
    await h.service.decide(BOB, operation.operationId, { decision: 'approved', planDigest: operation.planDigest });
    return operation;
  }

  it('agent suspended by an administrator', async () => {
    const op = await approved();
    registry.setStatus(ADMIN_A, 'release-agent', 'suspended', { reason: 'under investigation' });
    expect(await h.service.execute(ALICE, op.operationId)).toMatchObject({ state: 'denied', reasonCode: 'principal_inactive' });
    expect(provider()).toMatchObject({ appliedChanges: 0, writeRequests: 0, version: '1.4.2' });
    // Reactivating does not revive a denied operation; a new request is needed and works.
    registry.setStatus(ADMIN_A, 'release-agent', 'active', { reason: 'cleared' });
    expect((await h.service.execute(ALICE, op.operationId)).state).toBe('denied');
    const again = await approved();
    expect((await h.service.execute(ALICE, again.operationId)).state).toBe('verified');
  });

  it('delegation removed, scope still present', async () => {
    const op = await approved();
    registry.putAgent(ADMIN_A, { principalId: 'release-agent', displayName: 'Release agent', ownerId: 'amy.admin', scopes: ['release:deploy:billing-api:staging'], delegators: ['bob'] });
    expect(await h.service.execute(ALICE, op.operationId)).toMatchObject({ state: 'denied', reasonCode: 'delegation_missing' });
    expect(provider().writeRequests).toBe(0);
  });

  it('artifact removed from the target allowlist', async () => {
    const op = await approved();
    registry.putTarget(ADMIN_A, { project: 'payments', service: 'billing-api', environment: 'staging', owner: 'payments-team', accountableTeam: 'platform-engineering', allowedArtifacts: [ARTIFACTS.current] });
    expect(await h.service.execute(ALICE, op.operationId)).toMatchObject({ state: 'denied', reasonCode: 'artifact_not_allowed' });
    expect(provider().writeRequests).toBe(0);
  });

  describe('the source commit of the artifact', () => {
    const COMMIT = 'a84d88e7554fc1fa21bcbc4efae3c782a70d2b9d';
    const withCommit = (commit?: string) => registry.putTarget(ADMIN_A, {
      project: 'payments', service: 'billing-api', environment: 'staging', owner: 'payments-team', accountableTeam: 'platform-engineering',
      allowedArtifacts: [ARTIFACTS.current, commit ? { ...ARTIFACTS.next, commit } : ARTIFACTS.next],
    });

    it('is in the plan the reviewer approves when the registry records one, and absent otherwise', async () => {
      const without = (await h.request()).operation;
      expect(without.plan).not.toHaveProperty('sourceCommit');
      expect(describePlan(without.plan).join('\n')).not.toContain('Source commit');

      withCommit(COMMIT);
      const { operation } = await h.request({ idempotencyKey: 'release-with-commit-1' });
      expect(operation.plan.sourceCommit).toBe(COMMIT);
      expect(describePlan(operation.plan)).toContain(`Source commit recorded for the artifact: ${COMMIT}`);
      expect(operation.planDigest).toBe(planDigest(operation.plan));
      // The provider is asked for the version and digest, as before: the commit is not sent to it.
      await h.service.decide(BOB, operation.operationId, { decision: 'approved', planDigest: operation.planDigest });
      expect(await h.service.execute(ALICE, operation.operationId)).toMatchObject({ state: 'verified' });
      expect(provider()).toMatchObject({ appliedChanges: 1, version: ARTIFACTS.next.version });
    });

    it('a request cannot supply it', async () => {
      await expect(h.request({ artifact: { ...ARTIFACTS.next, commit: COMMIT } as never })).rejects.toThrow();
      await expect(h.request({ sourceCommit: COMMIT } as never)).rejects.toThrow();
    });

    it.each([
      ['changed', '0'.repeat(40)],
      ['removed', undefined],
    ])('%s in the registry after approval: the release is stopped and nothing is sent', async (_name, later) => {
      withCommit(COMMIT);
      const op = await approved();
      withCommit(later);
      expect(await h.service.execute(ALICE, op.operationId)).toMatchObject({ state: 'denied', reasonCode: 'target_changed' });
      expect(provider()).toMatchObject({ appliedChanges: 0, writeRequests: 0 });
    });

    it('added in the registry after approval: stopped too, the reviewer did not see it', async () => {
      const op = await approved();
      withCommit(COMMIT);
      expect(await h.service.execute(ALICE, op.operationId)).toMatchObject({ state: 'denied', reasonCode: 'target_changed' });
      expect(provider().writeRequests).toBe(0);
    });
  });

  describe('the source repository of the target', () => {
    const REPO = { provider: 'github', owner: 'acme', repo: 'billing-api' };
    const withRepository = (sourceRepository?: Record<string, string>) => registry.putTarget(ADMIN_A, {
      project: 'payments', service: 'billing-api', environment: 'staging', owner: 'payments-team', accountableTeam: 'platform-engineering',
      allowedArtifacts: [ARTIFACTS.current, ARTIFACTS.next], ...(sourceRepository ? { sourceRepository } : {}),
    });

    it('is in the plan the reviewer approves when the registry records one, and a request cannot supply it', async () => {
      expect((await h.request()).operation.plan).not.toHaveProperty('sourceRepository');
      withRepository(REPO);
      const { operation } = await h.request();
      expect(operation.plan.sourceRepository).toEqual(REPO);
      expect(describePlan(operation.plan)).toContain('Source repository recorded for the target: github acme/billing-api');
      expect(operation.planDigest).toBe(planDigest(operation.plan));
      await expect(h.request({ sourceRepository: REPO } as never)).rejects.toThrow();
      await h.service.decide(BOB, operation.operationId, { decision: 'approved', planDigest: operation.planDigest });
      expect(await h.service.execute(ALICE, operation.operationId)).toMatchObject({ state: 'verified' });
    });

    it.each([
      ['changed', { ...REPO, repo: 'another' }],
      ['removed', undefined],
    ])('%s in the registry after approval: the release is stopped and nothing is sent', async (_name, later) => {
      withRepository(REPO);
      const op = await approved();
      withRepository(later);
      expect(await h.service.execute(ALICE, op.operationId)).toMatchObject({ state: 'denied', reasonCode: 'target_changed' });
      expect(provider()).toMatchObject({ appliedChanges: 0, writeRequests: 0 });
    });

    it('added in the registry after approval: stopped too', async () => {
      const op = await approved();
      withRepository(REPO);
      expect(await h.service.execute(ALICE, op.operationId)).toMatchObject({ state: 'denied', reasonCode: 'target_changed' });
      expect(provider().writeRequests).toBe(0);
    });
  });

  it('tenant suspended: nothing can be requested, reviewed or run', async () => {
    const op = await approved();
    sql("INSERT INTO tenants (tenant_id, display_name, status, created_at, updated_at) VALUES ('tenant-a', 'Tenant A', 'active', ?, ?)", [NOW, NOW]);
    setTenantStatus('tenant-a', 'suspended', 'emergency stop', NOW);
    await expect(h.service.execute(ALICE, op.operationId)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(h.request()).rejects.toMatchObject({ code: 'forbidden' });
    expect(() => h.service.list(BOB)).toThrow(/suspended/);
    expect(provider()).toMatchObject({ appliedChanges: 0, writeRequests: 0 });
    setTenantStatus('tenant-a', 'active', 'resolved', NOW);
    expect((await h.service.execute(ALICE, op.operationId)).state).toBe('verified');
    expect(listRegistryEvents('tenant-a').map((e) => e.type)).toEqual(['tenant_suspended', 'tenant_reactivated']);
  });
});
