/**
 * Enterprise M8: the agent inventory. A tenant's agents with their records
 * and what is not recorded about each; never another tenant's; no credential.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execute } from '../../src/core/database.js';
import { ReleaseError, TenantRegistry, agentInventory } from '../../src/release/index.js';
import { startHarness, type Harness } from '../helpers/release-harness.js';

let h: Harness;
let registry: TenantRegistry;
const ADMIN = { sub: 'bob', roles: ['admin'] };
const NEW = {
  principalId: 'new-agent', displayName: 'New agent', ownerId: 'alice', scopes: ['release:deploy:billing-api:staging'], delegators: ['alice'],
  purpose: 'Ships the billing API to staging', accountableTeam: 'payments', approvedModels: ['model-a'], dataClasses: ['internal'],
};
beforeEach(async () => {
  h = await startHarness();
  registry = new TenantRegistry(() => h.clock.now);
});
afterEach(async () => { await h.close(); });
const days = (n: number) => { h.clock.now = new Date(h.clock.now.getTime() + n * 86_400_000); };
const entry = (id: string) => registry.listAgents(ADMIN).agents.find((a) => a.agentId === id)!;

describe('the agent inventory', () => {
  it('follows an agent from registered to active to overdue, with the same judgement a release request gets', () => {
    registry.putAgent(ADMIN, NEW);
    expect(entry('new-agent')).toMatchObject({
      displayName: 'New agent', status: 'active', ownerId: 'alice', scopes: NEW.scopes, delegators: ['alice'], credentialRequired: false,
      record: { purpose: NEW.purpose, accountableTeam: 'payments', lifecycle: 'registered', governance: 'governed', approvedBy: null, nextReviewAt: null },
      standingProblem: { code: 'agent_not_active' }, gaps: ['not_approved'], credentials: { usable: 0, expired: 0, revoked: 0 },
    });
    registry.approveAgent(ADMIN, 'new-agent', { reason: 'reviewed purpose, scopes and owner' });
    expect(entry('new-agent')).toMatchObject({ standingProblem: { code: 'agent_not_active' }, gaps: ['not_activated'] });
    registry.activateAgent(ADMIN, 'new-agent', { reason: 'go live' });
    const live = entry('new-agent');
    expect(live).toMatchObject({ standingProblem: null, gaps: [], record: { lifecycle: 'active', approvedBy: 'bob' } });
    expect(typeof live.record!.nextReviewAt).toBe('string');
    days(400);
    expect(entry('new-agent')).toMatchObject({ standingProblem: { code: 'agent_review_overdue' }, gaps: ['review_overdue'] });
  });

  it('says what is not recorded: no record, no purpose, an owner who is gone', () => {
    // release-agent comes from the harness and was registered without a record.
    const legacy = entry('release-agent');
    expect(legacy.record).toBeNull();
    expect(legacy.gaps).toContain('no_record');
    expect(legacy.standingProblem).toBeNull(); // an agent with no record is not stopped by one

    registry.putAgent(ADMIN, { ...NEW, purpose: '', accountableTeam: '' });
    expect(entry('new-agent').gaps).toEqual(['purpose_not_stated', 'accountable_team_not_stated', 'not_approved']);
    registry.setStatus(ADMIN, 'alice', 'suspended', { reason: 'on leave' });
    expect(entry('new-agent').gaps).toContain('owner_suspended');
    execute("UPDATE governed_principals SET owner_id = NULL WHERE principal_id = 'new-agent'");
    expect(entry('new-agent').gaps).toContain('no_owner');
    execute("UPDATE governed_principals SET owner_id = 'mallory' WHERE principal_id = 'new-agent'"); // a member of tenant-b
    expect(entry('new-agent').gaps).toContain('owner_not_in_tenant');
    execute("UPDATE governed_principals SET owner_id = 'nobody-at-all' WHERE principal_id = 'new-agent'");
    expect(entry('new-agent').gaps).toContain('owner_not_in_tenant');
  });

  it('a suspended agent is said to be suspended, whatever its record says', () => {
    registry.putAgent(ADMIN, NEW);
    registry.approveAgent(ADMIN, 'new-agent', { reason: 'reviewed' });
    registry.activateAgent(ADMIN, 'new-agent', { reason: 'go live' });
    registry.setStatus(ADMIN, 'new-agent', 'suspended', { reason: 'paused for a review' });
    expect(entry('new-agent')).toMatchObject({ status: 'suspended', standingProblem: { code: 'agent_suspended' }, record: { lifecycle: 'active' } });
  });

  it('counts credentials by whether they could still be used, and returns none', () => {
    registry.putAgent(ADMIN, { ...NEW, credentialRequired: true });
    registry.approveAgent(ADMIN, 'new-agent', { reason: 'reviewed' });
    registry.activateAgent(ADMIN, 'new-agent', { reason: 'go live' });
    const first = registry.issueAgentCredential(ADMIN, 'new-agent', { ttlMinutes: 5 });
    const second = registry.issueAgentCredential(ADMIN, 'new-agent', { ttlMinutes: 600 });
    registry.issueAgentCredential(ADMIN, 'new-agent', { ttlMinutes: 600 });
    registry.revokeAgentCredential(ADMIN, 'new-agent', second.record.credentialId, { reason: 'rotated' });
    expect(entry('new-agent')).toMatchObject({ credentialRequired: true, credentials: { usable: 2, expired: 0, revoked: 1 } });
    days(1 / 24); // an hour on: the five-minute one has run out
    expect(entry('new-agent').credentials).toEqual({ usable: 1, expired: 1, revoked: 1 });
    const text = JSON.stringify(registry.listAgents(ADMIN));
    expect(text).not.toContain(first.credential);
    expect(text).not.toContain(second.credential);
    expect(text).not.toMatch(/digest|hash|secret/i);
  });

  it('is one tenant\'s, for its administrators, and says what it does not hold', () => {
    registry.putAgent(ADMIN, NEW);
    const mine = registry.listAgents(ADMIN);
    expect(mine).toMatchObject({ schema: 'aegis.agent-inventory/v1', tenantId: 'tenant-a', readAt: h.clock.now.toISOString() });
    expect(mine.agents.map((a) => a.agentId)).toEqual(['new-agent', 'release-agent']);
    expect(mine.counts).toEqual({ agents: 2, withGaps: 2, mayNotActNow: 1 });
    expect(mine.note).toContain('never registered here is not in it');
    const theirs = registry.listAgents({ sub: 'mallory', roles: ['admin'] });
    expect(theirs.tenantId).toBe('tenant-b');
    expect(theirs.agents.map((a) => a.agentId)).toEqual(['release-agent-b']);
    expect(JSON.stringify(theirs)).not.toContain('new-agent');
    // Not for someone who is not an administrator of a tenant, and not for an unregistered caller.
    for (const caller of [{ sub: 'alice', roles: ['operator'] }, { sub: 'nobody-known', roles: ['admin'] }]) {
      let refused = '';
      try { registry.listAgents(caller); } catch (e) { refused = e instanceof ReleaseError ? e.code : String(e); }
      expect(refused, caller.sub).not.toBe('');
    }
    expect(agentInventory('tenant-with-none', h.clock.now)).toMatchObject({ agents: [], counts: { agents: 0, withGaps: 0, mayNotActNow: 0 } });
  });
});
