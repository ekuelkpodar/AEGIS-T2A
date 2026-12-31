/**
 * Enterprise M2: an agent's record and lifecycle. Only a governed agent that
 * has been approved by someone other than its owner, activated, and is
 * within its review date may take part in a release.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ReleaseError, TenantRegistry, getAgentRecord, listRegistryEvents, registrySnapshot,
} from '../../src/release/index.js';
import { ALICE, BOB, startHarness, type Harness } from '../helpers/release-harness.js';

let h: Harness;
let registry: TenantRegistry;
const ADMIN = { sub: 'bob', roles: ['admin'] };
const OWNER_AS_ADMIN = { sub: 'alice', roles: ['admin'] };
const NEW = {
  principalId: 'new-agent', displayName: 'New agent', ownerId: 'alice', scopes: ['release:deploy:billing-api:staging'], delegators: ['alice'],
  purpose: 'Ships the billing API to staging', accountableTeam: 'payments', approvedModels: ['model-a'], dataClasses: ['internal'],
};
beforeEach(async () => {
  h = await startHarness();
  registry = new TenantRegistry(() => h.clock.now);
});
afterEach(async () => { await h.close(); });

const code = async (fn: () => unknown): Promise<string> => {
  try { await fn(); } catch (e) { return e instanceof ReleaseError ? e.code : `not a ReleaseError: ${String(e)}`; }
  return 'no error';
};
const ask = (overrides = {}) => h.request({ agentId: 'new-agent', ...overrides });
const days = (n: number) => { h.clock.now = new Date(h.clock.now.getTime() + n * 86_400_000); };
const goLive = (id = 'new-agent') => {
  registry.approveAgent(ADMIN, id, { reason: 'reviewed purpose, scopes and owner' });
  return registry.activateAgent(ADMIN, id, { reason: 'go live' });
};
const provider = () => h.running.fixture.stats();

describe('lifecycle', () => {
  it('a newly registered agent has a record and cannot act until approved and activated', async () => {
    const { record, created } = registry.putAgent(ADMIN, NEW);
    expect(created).toBe(true);
    expect(record).toMatchObject({
      lifecycle: 'registered', governance: 'governed', autonomyCeiling: 'act_with_approval', budgetMinor: null, version: 1,
      purpose: NEW.purpose, accountableTeam: 'payments', approvedModels: ['model-a'], dataClasses: ['internal'], registeredBy: 'bob', approvedBy: null,
    });
    expect((await ask()).operation).toMatchObject({ state: 'denied', reasonCode: 'agent_not_active' });

    expect(await code(() => registry.activateAgent(ADMIN, 'new-agent', { reason: 'skip approval' }))).toBe('conflict');
    expect(registry.approveAgent(ADMIN, 'new-agent', { reason: 'reviewed' })).toMatchObject({ lifecycle: 'approved', approvedBy: 'bob' });
    expect((await ask()).operation).toMatchObject({ state: 'denied', reasonCode: 'agent_not_active' });
    expect(registry.activateAgent(ADMIN, 'new-agent', { reason: 'go live' }).lifecycle).toBe('active');
    expect((await ask()).operation.state).toBe('pending_review');
    expect(listRegistryEvents('tenant-a').map((e) => e.type)).toEqual(['agent_registered', 'agent_approved', 'agent_activated']);
    expect(registrySnapshot('tenant-a').principals['new-agent']).toMatchObject({ lifecycle: 'active', governance: 'governed' });
    expect(provider().writeRequests).toBe(0);
  });

  it('the owner cannot approve their own agent', async () => {
    registry.putAgent(ADMIN, NEW);
    expect(await code(() => registry.approveAgent(OWNER_AS_ADMIN, 'new-agent', { reason: 'it is mine' }))).toBe('forbidden');
    expect(getAgentRecord('tenant-a', 'new-agent')!.lifecycle).toBe('registered');
    // The try is on the registry's record, with who tried and why it was refused. The reason given is not kept.
    expect(listRegistryEvents('tenant-a').at(-1)).toMatchObject({
      type: 'change_refused', actor: { id: 'alice', type: 'user' }, subject: 'new-agent', payload: { action: 'approve_agent', reasonCode: 'owner_approval' },
    });
  });

  it('a change that lets the agent do more withdraws the approval; narrowing does not', async () => {
    registry.putAgent(ADMIN, { ...NEW, budgetMinor: 100, autonomyCeiling: 'propose' });
    goLive();
    const put = (change: Record<string, unknown>) => registry.putAgent(ADMIN, { ...NEW, budgetMinor: 100, autonomyCeiling: 'propose', ...change }).record.lifecycle;

    for (const narrowing of [
      { displayName: 'Renamed', purpose: 'Reworded' }, { scopes: [] }, { delegators: [] },
      { budgetMinor: 50, approvedModels: [], dataClasses: [] }, { autonomyCeiling: 'read_only' }, { credentialRequired: true },
    ]) {
      registry.putAgent(ADMIN, { ...NEW, budgetMinor: 100, autonomyCeiling: 'propose', credentialRequired: false }); // back to the approved shape
      goLive();
      expect(put(narrowing), JSON.stringify(narrowing)).toBe('active');
    }

    for (const widening of [
      { scopes: ['release:deploy:billing-api:staging', 'release:read:billing-api:staging'] },
      { delegators: ['alice', 'bob'] },
      { autonomyCeiling: 'act_with_approval' },
      { budgetMinor: 500 }, { budgetMinor: null },
      { approvedModels: ['model-a', 'model-b'] },
      { dataClasses: ['internal', 'cui'] },
    ]) {
      registry.putAgent(ADMIN, { ...NEW, budgetMinor: 100, autonomyCeiling: 'propose', credentialRequired: false }); // back to the approved shape
      goLive();
      expect(put(widening), JSON.stringify(widening)).toBe('registered');
      expect(getAgentRecord('tenant-a', 'new-agent')).toMatchObject({ approvedBy: null, nextReviewAt: null });
    }
    expect(listRegistryEvents('tenant-a').at(-1)).toMatchObject({ type: 'agent_updated', payload: { lifecycle: 'registered', approvalWithdrawn: expect.any(String) } });
  });

  it('withdrawing approval after a release was approved stops it before any write', async () => {
    registry.putAgent(ADMIN, NEW);
    goLive();
    const { operation } = await ask();
    await h.service.decide(BOB, operation.operationId, { decision: 'approved', planDigest: operation.planDigest });
    registry.putAgent(ADMIN, { ...NEW, scopes: [...NEW.scopes, 'release:read:billing-api:staging'] });
    expect(await h.service.execute(ALICE, operation.operationId)).toMatchObject({ state: 'denied', reasonCode: 'agent_not_active' });
    expect(provider().writeRequests).toBe(0);
  });

  it('an agent seeded before records were kept carries on, and gets a record on its first update', async () => {
    expect(getAgentRecord('tenant-a', 'release-agent')).toBeNull();
    expect((await h.request()).operation.state).toBe('pending_review');
    expect(registry.getAgent(ADMIN, 'release-agent').record).toBeNull();
    const same = { principalId: 'release-agent', displayName: 'Release agent', ownerId: 'alice', scopes: ['release:deploy:billing-api:staging'], delegators: ['alice'] };
    expect(registry.putAgent(ADMIN, { ...same, purpose: 'Now described' }).record).toMatchObject({ lifecycle: 'active', purpose: 'Now described', version: 1 });
    expect(registry.putAgent(ADMIN, { ...same, delegators: ['alice', 'bob'] }).record.lifecycle).toBe('registered'); // widened on the way in
  });
});

describe('review dates', () => {
  it('an agent past its review date cannot act until it is reviewed again', async () => {
    registry.putAgent(ADMIN, NEW);
    const due = new Date(h.clock.now.getTime() + 30 * 86_400_000).toISOString();
    registry.approveAgent(ADMIN, 'new-agent', { reason: 'reviewed', nextReviewAt: due });
    registry.activateAgent(ADMIN, 'new-agent', { reason: 'go live' });
    days(29);
    const { operation } = await ask();
    expect(operation.state).toBe('pending_review');
    await h.service.decide(BOB, operation.operationId, { decision: 'approved', planDigest: operation.planDigest });
    days(1);
    expect((await ask()).operation).toMatchObject({ state: 'denied', reasonCode: 'agent_review_overdue' });
    // The release approved yesterday is stopped too (the plan itself may also have expired by now; either way nothing is sent).
    expect((await h.service.execute(ALICE, operation.operationId)).state).toBe('denied');
    expect(provider().writeRequests).toBe(0);

    expect(registry.approveAgent(ADMIN, 'new-agent', { reason: 'six-month review' })).toMatchObject({ lifecycle: 'active' });
    expect(listRegistryEvents('tenant-a').at(-1)!.type).toBe('agent_reviewed');
    expect((await ask()).operation.state).toBe('pending_review');
  });

  it('the review date defaults to 180 days and must be within 366', async () => {
    registry.putAgent(ADMIN, NEW);
    const record = registry.approveAgent(ADMIN, 'new-agent', { reason: 'reviewed' });
    expect(Date.parse(record.nextReviewAt!) - h.clock.now.getTime()).toBe(180 * 86_400_000);
    const at = (n: number) => new Date(h.clock.now.getTime() + n * 86_400_000).toISOString();
    expect(await code(() => registry.approveAgent(ADMIN, 'new-agent', { reason: 'too far', nextReviewAt: at(367) }))).toBe('invalid_request');
    expect(await code(() => registry.approveAgent(ADMIN, 'new-agent', { reason: 'in the past', nextReviewAt: at(-1) }))).toBe('invalid_request');
  });
});

describe('limits in the record', () => {
  it('an inventory-only agent is listed and can never act or be approved', async () => {
    expect(registry.putAgent(ADMIN, { ...NEW, governance: 'inventory_only' }).record.governance).toBe('inventory_only');
    expect(await code(() => registry.approveAgent(ADMIN, 'new-agent', { reason: 'approve anyway' }))).toBe('conflict');
    expect((await ask()).operation).toMatchObject({ state: 'denied', reasonCode: 'agent_not_governed' });
    expect(registry.listPrincipals(ADMIN).some((p) => p.principalId === 'new-agent')).toBe(true);
    // Bringing it under governance is a widening: it starts as registered.
    expect(registry.putAgent(ADMIN, { ...NEW, governance: 'governed' }).record.lifecycle).toBe('registered');
  });

  it('the autonomy ceiling limits what a request through the agent may be', async () => {
    registry.putAgent(ADMIN, { ...NEW, autonomyCeiling: 'propose' });
    goLive();
    expect((await ask({ mode: 'simulated' })).operation.state).toBe('simulated');
    expect((await ask()).operation).toMatchObject({ state: 'denied', reasonCode: 'autonomy_exceeded' });
    registry.putAgent(ADMIN, { ...NEW, autonomyCeiling: 'read_only' });
    expect((await ask({ mode: 'simulated' })).operation).toMatchObject({ state: 'denied', reasonCode: 'autonomy_exceeded' });
  });

  it('the agent budget caps the cost ceiling a request may carry', async () => {
    registry.putAgent(ADMIN, { ...NEW, budgetMinor: 100 });
    goLive();
    expect((await ask({ costCeilingMinor: 100 })).operation.state).toBe('pending_review');
    expect((await ask({ costCeilingMinor: 101 })).operation).toMatchObject({ state: 'denied', reasonCode: 'over_agent_budget' });
  });

  it('refuses what it should', async () => {
    registry.putAgent(ADMIN, NEW);
    expect(await code(() => registry.approveAgent({ sub: 'mallory', roles: ['admin'] }, 'new-agent', { reason: 'other tenant' }))).toBe('not_found');
    expect(await code(() => registry.approveAgent({ sub: 'bob', roles: ['operator'] }, 'new-agent', { reason: 'not admin' }))).toBe('forbidden');
    expect(await code(() => registry.approveAgent(ADMIN, 'alice', { reason: 'a user' }))).toBe('not_found');
    expect(await code(() => registry.approveAgent(ADMIN, 'release-agent', { reason: 'seeded, no record' }))).toBe('conflict');
    expect(() => registry.approveAgent(ADMIN, 'new-agent', {})).toThrow();
    expect(() => registry.putAgent(ADMIN, { ...NEW, autonomyCeiling: 'unlimited' })).toThrow();
    expect(() => registry.putAgent(ADMIN, { ...NEW, dataClasses: ['secret-sauce'] })).toThrow();
    expect(() => registry.putAgent(ADMIN, { ...NEW, lifecycle: 'active' })).toThrow(/Unrecognized key/); // lifecycle is not a request field
    registry.retire(ADMIN, 'new-agent', { reason: 'replaced' });
    expect(await code(() => registry.approveAgent(ADMIN, 'new-agent', { reason: 'bring back' }))).toBe('conflict');
    expect(await code(() => registry.activateAgent(ADMIN, 'new-agent', { reason: 'bring back' }))).toBe('conflict');
  });
});
