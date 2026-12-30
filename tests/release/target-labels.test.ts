/**
 * A release target as the registry stores it. Written first as a
 * characterization of the target as it stood, then extended for Enterprise
 * M6: an administrator may record the business service a target belongs to
 * and its sensitivity, and the graph carries both.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readTenantGraph, serviceNodeId, traverse } from '../../src/graph/index.js';
import { TenantRegistry, bootstrapTenant, listRegistryEvents } from '../../src/release/index.js';
import { ARTIFACTS } from '../helpers/release-fixture.js';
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

const target = (overrides: Record<string, unknown> = {}) => ({
  project: 'payments', service: 'billing-api', environment: 'staging', owner: 'payments-team', accountableTeam: 'platform',
  allowedArtifacts: [ARTIFACTS.current], ...overrides,
});
const LABELS = ['businessService', 'sensitivity'];

describe('a release target', () => {
  it('is stored and read back with the fields it always had, and an unknown field is refused', () => {
    const put = registry.putTarget(ADA, target());
    const read = registry.listTargets(ADA)[0]!;
    expect(Object.keys(read).filter((k) => !LABELS.includes(k)).sort()).toEqual(
      ['accountableTeam', 'adapterId', 'adapterVersion', 'allowedArtifacts', 'dependencies', 'environment', 'owner', 'project', 'service', 'synthetic', 'tenantId']);
    expect(read).toEqual(put);
    expect(read).toMatchObject({ tenantId: 'northwind', owner: 'payments-team', accountableTeam: 'platform', dependencies: [], synthetic: false });
    expect(() => registry.putTarget(ADA, target({ criticality: 'high' }))).toThrow(/Unrecognized key/);
    const event = listRegistryEvents('northwind').at(-1)!;
    expect([event.type, event.subject]).toEqual(['target_registered', 'payments/billing-api/staging']);
    expect(Object.keys(event.payload).filter((k) => !LABELS.includes(k)).sort()).toEqual(['accountableTeam', 'adapter', 'allowedArtifacts', 'owner']);
  });

  it('may carry the business service it belongs to and its sensitivity, in the tenant\'s own words, on the record', () => {
    registry.putTarget(ADA, target());
    const labelled = registry.putTarget(ADA, target({ businessService: 'Customer billing', sensitivity: 'CUI' }));
    expect(labelled).toMatchObject({ businessService: 'Customer billing', sensitivity: 'CUI' });
    expect(registry.listTargets(ADA)[0]).toEqual(labelled);
    const event = listRegistryEvents('northwind').at(-1)!;
    expect(event.type).toBe('target_updated');
    expect(event.payload).toMatchObject({ businessService: 'Customer billing', sensitivity: 'CUI' });
    expect((event.payload as { before: Record<string, unknown> }).before).not.toHaveProperty('sensitivity'); // none was recorded before
    // Putting the target again without them takes them away, and the record shows what they were.
    const cleared = registry.putTarget(ADA, target());
    expect([cleared.businessService, cleared.sensitivity]).toEqual([undefined, undefined]);
    expect((listRegistryEvents('northwind').at(-1)!.payload as { before: Record<string, unknown> }).before).toMatchObject({ businessService: 'Customer billing', sensitivity: 'CUI' });
    for (const bad of [{ sensitivity: '' }, { sensitivity: 'x'.repeat(41) }, { sensitivity: '<b>high</b>' }, { businessService: ' leading space' }, { businessService: 7 }]) {
      expect(() => registry.putTarget(ADA, target(bad)), JSON.stringify(bad)).toThrow();
    }
  });

  it('the graph carries both, and says which services have none recorded', () => {
    registry.putTarget(ADA, target({ businessService: 'Customer billing', sensitivity: 'CUI' }));
    registry.putTarget(ADA, target({ service: 'checkout', dependencies: [{ service: 'billing-api', relation: 'calls', owner: 'payments-team', observedAt: NOW }] }));
    registry.putTarget(ADA, target({ service: 'storefront', sensitivity: 'public', dependencies: [{ service: 'checkout', relation: 'calls', owner: 'web-team', observedAt: NOW }] }));
    const graph = readTenantGraph('northwind', 'staging');
    expect(graph.nodes.get(serviceNodeId('staging', 'billing-api'))!.targets[0]).toMatchObject({ businessService: 'Customer billing', sensitivity: 'CUI' });
    const r = traverse(graph, serviceNodeId('staging', 'billing-api'), { direction: 'dependents', freshHours: 24, now: new Date(NOW) });
    expect(r.visited.map((v) => [v.service, v.businessServices, v.sensitivities])).toEqual([['checkout', [], []], ['storefront', [], ['public']]]);
    expect(r.unknowns).toContain('No sensitivity is recorded for: checkout');
    expect(r.unknowns).toContain('No business service is recorded for: checkout, storefront');
  });
});
