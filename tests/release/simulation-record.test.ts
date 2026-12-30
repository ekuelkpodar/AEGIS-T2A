/**
 * The simulation record stored with a release and carried in its evidence.
 * Written first as a characterization of the record as it stood, then
 * extended for Enterprise M6: what relies on the service is recorded once,
 * when the release is requested.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { exportReleaseEvidence } from '../../src/release/evidence.js';
import { upsertTarget } from '../../src/release/store.js';
import { startHarness, type Harness } from '../helpers/release-harness.js';

let h: Harness | undefined;
afterEach(async () => { await h?.close(); h = undefined; });

describe('the simulation record', () => {
  it('has the fields it always had, with the same content', async () => {
    h = await startHarness('healthy');
    const { operation } = await h.request();
    const sim = operation.simulation;
    expect(Object.keys(sim).filter((k) => k !== 'reach').sort()).toEqual(['dependencies', 'diff', 'observed', 'providerWrites', 'recoveryFeasibility', 'reviewRequired', 'schema', 'unknowns']);
    expect(sim.schema).toBe('aegis.release-simulation/v1');
    expect(sim.providerWrites).toBe(0);
    expect(sim.dependencies.map((d) => [d.service, d.relation, d.freshness])).toEqual([
      ['ledger-api', 'calls', 'fresh'], ['invoice-worker', 'is called by', 'stale'], ['tax-rates', 'reads from', 'unknown'],
    ]);
    expect(sim.unknowns).toEqual([
      'Dependency invoice-worker (is called by) was last observed 506 hours ago',
      'Dependency tax-rates (reads from) has never been observed',
      'Whether the new version will be healthy is not known until it runs',
    ]);
    expect(sim.recoveryFeasibility.feasible).toBe(true);
    expect(sim.reviewRequired).toMatchObject({ required: true, ruleId: 'release-require-independent-approval' });
    // The evidence export carries the same record, whole.
    expect(exportReleaseEvidence('tenant-a', operation.operationId, h.clock.now.toISOString())!.simulation).toEqual(sim);
  });

  it('records, once, what relies on the service: the same reading in the operation and in its evidence', async () => {
    h = await startHarness('healthy');
    const at = h.clock.now.toISOString();
    const add = (tenantId: string, service: string, on: string) => upsertTarget({
      tenantId, project: 'payments', service, environment: 'staging', owner: `${service}-team`, accountableTeam: 'platform', adapterId: 'synthetic', adapterVersion: '1',
      allowedArtifacts: [], dependencies: [{ service: on, relation: 'calls', owner: `${on}-team`, observedAt: at }], synthetic: true,
    }, at);
    add('tenant-a', 'checkout', 'billing-api');
    add('tenant-a', 'storefront', 'checkout');
    add('tenant-b', 'only-in-b', 'billing-api'); // another tenant's service relies on its own billing-api, not this one

    const { operation } = await h.request();
    const reach = operation.simulation.reach!;
    expect(reach).toMatchObject({ schema: 'aegis.service-reach/v1', direction: 'dependents', readAt: at, maxDepth: 5, maxNodes: 200, freshHours: 24, complete: false, cycles: [] });
    expect(reach.graphDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(reach.visited).toEqual([
      { service: 'checkout', depth: 1, registered: true, owners: ['checkout-team'], relation: 'calls', freshness: 'fresh', reachedBy: 1, businessServices: [], sensitivities: [] },
      { service: 'invoice-worker', depth: 1, registered: false, owners: ['billing-team'], relation: 'is called by', freshness: 'stale', reachedBy: 1, businessServices: [], sensitivities: [] },
      { service: 'storefront', depth: 2, registered: true, owners: ['storefront-team'], relation: 'calls', freshness: 'fresh', reachedBy: 1, businessServices: [], sensitivities: [] },
    ]);
    expect(reach.unknowns.length).toBeGreaterThan(0);
    expect(JSON.stringify(reach)).not.toMatch(/only-in-b|tenant-b/);
    // What the release was reviewed against does not move when the registry does.
    add('tenant-a', 'late-arrival', 'billing-api');
    const again = (await h.service.get({ sub: 'bob', roles: ['approver'] }, operation.operationId)).simulation.reach!;
    expect(again).toEqual(reach);
    expect(exportReleaseEvidence('tenant-a', operation.operationId, at)!.simulation.reach).toEqual(reach);
    // A release requested after the registry changed carries the new reading and another digest.
    const later = (await h.request()).operation.simulation.reach!;
    expect(later.visited.map((v) => v.service)).toContain('late-arrival');
    expect(later.graphDigest).not.toBe(reach.graphDigest);
  });

  it('the other tenant\'s release carries the other tenant\'s reading', async () => {
    h = await startHarness('healthy');
    const at = h.clock.now.toISOString();
    upsertTarget({ tenantId: 'tenant-a', project: 'payments', service: 'checkout', environment: 'staging', owner: 'checkout-team', accountableTeam: 'platform', adapterId: 'synthetic', adapterVersion: '1',
      allowedArtifacts: [], dependencies: [{ service: 'billing-api', relation: 'calls', owner: 'billing-team', observedAt: at }], synthetic: true }, at);
    const theirs = (await h.request({ agentId: 'release-agent-b' }, { sub: 'mallory', roles: ['operator'] })).operation.simulation.reach!;
    expect(theirs.visited.map((v) => v.service)).toEqual(['invoice-worker']);
  });
});
