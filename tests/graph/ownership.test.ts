/**
 * Enterprise M6: team, user and agent nodes with OWNS and DELEGATES_TO edges,
 * read from the tenant's own registry. One tenant only; a missing owner is an
 * unknown; the service graph and its digest are as they were.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { graphDigest, readTenantGraph } from '../../src/graph/index.js';
import { readTenantOwnership } from '../../src/graph/ownership.js';
import { TenantRegistry, bootstrapTenant } from '../../src/release/index.js';
import { upsertPrincipal } from '../../src/release/store.js';
import { startHarness, type Harness } from '../helpers/release-harness.js';

const NOW = '2026-12-22T10:00:00.000Z';
const ADA = { sub: 'ada.admin', roles: ['admin'] };
let h: Harness;
let registry: TenantRegistry;
beforeEach(async () => {
  h = await startHarness();
  registry = new TenantRegistry(() => h.clock.now);
  bootstrapTenant({ tenantId: 'northwind', displayName: 'Northwind (synthetic)', adminId: 'ada.admin', adminName: 'Ada Admin' }, NOW);
});
afterEach(async () => { await h.close(); });

describe('who owns what in a tenant', () => {
  it('reading it leaves the service graph and its digest as they were', () => {
    const before = graphDigest(readTenantGraph('tenant-a', 'staging'));
    readTenantOwnership('tenant-a', 'staging');
    expect(graphDigest(readTenantGraph('tenant-a', 'staging'))).toBe(before);
  });

  it('teams own services; users own agents and may act through them; every edge names its source and time', () => {
    registry.putTarget(ADA, { project: 'payments', service: 'billing-api', environment: 'staging', owner: 'payments-team', accountableTeam: 'platform', allowedArtifacts: [] });
    registry.putTarget(ADA, { project: 'payments', service: 'ledger-api', environment: 'production', owner: 'ledger-team', accountableTeam: 'platform', allowedArtifacts: [] });
    registry.putAgent(ADA, { principalId: 'deploy-bot', displayName: 'Deploy bot', ownerId: 'ada.admin', scopes: ['release:deploy:billing-api:staging'], delegators: ['ada.admin'] });
    const o = readTenantOwnership('northwind');
    expect(o.nodes.map((n) => n.id)).toEqual([
      'agent:deploy-bot', 'service:production/ledger-api', 'service:staging/billing-api', 'team:ledger-team', 'team:payments-team', 'team:platform', 'user:ada.admin',
    ]);
    expect(o.edges.map((e) => [e.kind, e.from, e.to, e.role, e.source, e.recordedAt])).toEqual([
      ['DELEGATES_TO', 'user:ada.admin', 'agent:deploy-bot', 'standing', 'registry:principal', NOW],
      ['OWNS', 'team:ledger-team', 'service:production/ledger-api', 'owner', 'registry:release_target', NOW],
      ['OWNS', 'team:payments-team', 'service:staging/billing-api', 'owner', 'registry:release_target', NOW],
      ['OWNS', 'team:platform', 'service:production/ledger-api', 'accountable', 'registry:release_target', NOW],
      ['OWNS', 'team:platform', 'service:staging/billing-api', 'accountable', 'registry:release_target', NOW],
      ['OWNS', 'user:ada.admin', 'agent:deploy-bot', 'owner', 'registry:principal', NOW],
    ]);
    expect(o.nodes.find((n) => n.id === 'user:ada.admin')).toMatchObject({ registered: true, status: 'active' });
    // An environment narrows the services, not the agents.
    const staging = readTenantOwnership('northwind', 'staging');
    expect(staging.nodes.map((n) => n.id)).not.toContain('service:production/ledger-api');
    expect(staging.nodes.map((n) => n.id)).toContain('agent:deploy-bot');
    // Reading twice gives the same thing.
    expect(readTenantOwnership('northwind')).toEqual(o);
  });

  it('a missing owner, a delegator who is not registered and a suspended agent are said, not hidden', () => {
    // The synthetic tenant-a: release-agent has no owner recorded and alice as its delegator.
    const a = readTenantOwnership('tenant-a');
    expect(a.unknowns).toContain('No owner is recorded for agent release-agent');
    expect(a.unknowns).toContain('Delegations granted for a limited time are not shown here; only the standing delegators on an agent\'s record are');
    registry.putAgent(ADA, { principalId: 'deploy-bot', displayName: 'Deploy bot', ownerId: 'ada.admin', scopes: ['release:deploy:billing-api:staging'], delegators: ['ada.admin'] });
    registry.setStatus(ADA, 'deploy-bot', 'suspended', { reason: 'under review' });
    // The registry refuses a delegator who is not an active user, so such a name can only be on an older record.
    expect(() => registry.putAgent(ADA, { principalId: 'x-bot', displayName: 'X', ownerId: 'ada.admin', scopes: [], delegators: ['rita.requester'] })).toThrow(/not an active user/);
    upsertPrincipal({ principalId: 'old-bot', tenantId: 'northwind', kind: 'agent', status: 'active', displayName: 'Old bot', scopes: [], delegators: ['rita.requester'], synthetic: true }, NOW);
    const o = readTenantOwnership('northwind');
    expect(o.nodes.find((n) => n.id === 'agent:deploy-bot')).toMatchObject({ status: 'suspended' });
    expect(o.nodes.find((n) => n.id === 'user:rita.requester')).toMatchObject({ registered: false, status: 'not_registered' });
    expect(o.unknowns).toContain('rita.requester is named as a delegator of agent old-bot but is not a registered user of this tenant');
  });

  it('holds one tenant only', () => {
    const a = JSON.stringify(readTenantOwnership('tenant-a'));
    const b = JSON.stringify(readTenantOwnership('tenant-b'));
    expect(a).toMatch(/agent:release-agent"/);
    expect(a).not.toMatch(/mallory|release-agent-b|ada\.admin/);
    expect(b).toMatch(/agent:release-agent-b/);
    expect(b).not.toMatch(/alice|bob|ada\.admin/);
    expect(readTenantOwnership('no-such-tenant')).toMatchObject({ nodes: [], edges: [] });
  });
});
