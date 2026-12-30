/**
 * Enterprise M6: AEGIS's inbound contracts for three optional outside
 * sources. Each reader takes a document, refuses another contract or
 * version by name, calls nothing, and takes no probability from it.
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadCatalog } from '../../src/compliance/catalog.js';
import { readTenantGraph, serviceNodeId, traverse } from '../../src/graph/index.js';
import { importObservations, ObservationSchema } from '../../src/graph/observations.js';
import {
  CLOUD_ONTOLOGY_CONTRACT, NETWORK_DYNAMICS_CONTRACT, OUTSIDE_CONTRACTS, REGULATORY_INTELLIGENCE_CONTRACT, REGULATORY_NOTE,
  observationsFromCloudOntology, observationsFromNetworkDynamics, regulatoryNoticesAgainstCatalog,
} from '../../src/graph/outside-sources.js';
import { startHarness, type Harness } from '../helpers/release-harness.js';

const fixture = (name: string): Record<string, unknown> => JSON.parse(readFileSync(`tests/fixtures/graph/${name}-synthetic.json`, 'utf8')) as Record<string, unknown>;
const codeOf = (fn: () => unknown): string => { try { fn(); return 'no error'; } catch (e) { return (e as { code?: string }).code ?? `other: ${String(e)}`; } };
const NOW = new Date('2026-12-22T10:00:00.000Z');

describe('the contracts', () => {
  it('are three, each with a version in its name, and each fixture names its own', () => {
    expect(OUTSIDE_CONTRACTS).toEqual(['aegis.graph-source.cloud-ontology/v1', 'aegis.graph-source.network-dynamics/v1', 'aegis.catalog-source.regulatory-intelligence/v1']);
    expect(fixture('cloud-ontology')['contract']).toBe(CLOUD_ONTOLOGY_CONTRACT);
    expect(fixture('network-dynamics')['contract']).toBe(NETWORK_DYNAMICS_CONTRACT);
    expect(fixture('regulatory-intelligence')['contract']).toBe(REGULATORY_INTELLIGENCE_CONTRACT);
  });

  it('a reader refuses another contract, another version, and a document with none, naming what it takes', () => {
    const readers: Array<[string, (d: unknown) => unknown]> = [
      ['cloud-ontology', observationsFromCloudOntology], ['network-dynamics', observationsFromNetworkDynamics],
      ['regulatory-intelligence', (d) => regulatoryNoticesAgainstCatalog(d, { getFramework: () => undefined })],
    ];
    for (const [name, read] of readers) {
      const doc = fixture(name);
      const contract = doc['contract'] as string;
      for (const other of readers.filter(([n]) => n !== name)) expect(codeOf(() => other[1](doc)), `${name} -> ${other[0]}`).toBe('wrong_contract');
      expect(codeOf(() => read({ ...doc, contract: contract.replace('/v1', '/v2') })), name).toBe('wrong_contract');
      for (const bad of [null, [], 'text', {}, { contract: 7 }]) expect(codeOf(() => read(bad)), name).toBe('wrong_contract');
      try { read({ ...doc, contract: '<script>x</script>' }); } catch (e) { expect((e as Error).message).toContain(`This reader takes ${contract}`); }
      // A field the contract does not name is refused, not ignored.
      expect(codeOf(() => read({ ...doc, tenantId: 'tenant-a' })), name).toBe('invalid');
    }
  });

  it('a refusal for a document that does not fit names the field and does not repeat its value', () => {
    const doc = fixture('network-dynamics') as { flows: Array<Record<string, unknown>> };
    const bad = { ...doc, flows: [{ ...doc.flows[0], from: 'DROP TABLE; --' }] };
    let message = '';
    try { observationsFromNetworkDynamics(bad); } catch (e) { message = (e as Error).message; }
    expect(message).toMatch(/^The document does not fit its contract: flows\.0\.from/);
    expect(message).not.toContain('DROP');
    expect(codeOf(() => observationsFromNetworkDynamics({ ...doc, windowStart: '2026-12-23T00:00:00.000Z' }))).toBe('invalid');
    expect(codeOf(() => observationsFromNetworkDynamics({ ...doc, flows: [{ ...doc.flows[0], confidence: 0.93 }] }))).toBe('invalid'); // a statement, never a number
  });
});

describe('Cloud Ontologies', () => {
  it('turns declared dependencies into observations the graph already takes', () => {
    const out = observationsFromCloudOntology(fixture('cloud-ontology'));
    expect(out).toEqual([
      { externalId: 'svc-0001/calls/billing-api', environment: 'staging', from: 'checkout', to: 'billing-api', relation: 'calls', observedAt: '2026-12-22T07:00:00.000Z', confidence: 'declared by owner' },
      // No observed time of its own: the document's.
      { externalId: 'svc-0001/reads-from/session-store', environment: 'staging', from: 'checkout', to: 'session-store', relation: 'reads from', observedAt: '2026-12-22T08:00:00.000Z' },
      { externalId: 'svc-0002/reads-from/billing-api', environment: 'staging', from: 'reports', to: 'billing-api', relation: 'reads from', observedAt: '2026-12-22T08:00:00.000Z', validUntil: '2026-12-01T00:00:00.000Z' },
    ]);
    for (const o of out) expect(ObservationSchema.safeParse(o).success, o.externalId).toBe(true);
    // The same document gives the same ids: importing it again changes nothing.
    expect(observationsFromCloudOntology(fixture('cloud-ontology'))).toEqual(out);
  });
});

describe('Network Dynamics Engine', () => {
  it('turns connections seen into observations of unknown direction, with no window taken from the measuring window', () => {
    const out = observationsFromNetworkDynamics(fixture('network-dynamics'));
    expect(out).toEqual([
      { externalId: 'flow-17', environment: 'staging', from: 'fraud-scorer', to: 'billing-api', relation: 'connects to', observedAt: '2026-12-21T23:10:00.000Z', confidence: 'seen 412 times' },
      { externalId: 'flow-18', environment: 'staging', from: 'billing-api', to: 'metrics-sink', relation: 'connects to', observedAt: '2026-12-21T23:59:00.000Z' },
    ]);
    for (const o of out) expect(ObservationSchema.safeParse(o).success, o.externalId).toBe(true);
  });
});

describe('imported through the graph\'s own import', () => {
  let h: Harness;
  beforeEach(async () => { h = await startHarness(); });
  afterEach(async () => { await h.close(); });

  it('both are walked for the tenant they were imported into; a connection is followed either way and said to be of unknown direction', async () => {
    await importObservations({ tenantId: 'tenant-a', source: 'cloud-ontologies', by: 'host:test', observations: observationsFromCloudOntology(fixture('cloud-ontology')) }, NOW);
    const again = await importObservations({ tenantId: 'tenant-a', source: 'cloud-ontologies', by: 'host:test', observations: observationsFromCloudOntology(fixture('cloud-ontology')) }, NOW);
    expect(again).toMatchObject({ created: 0, updated: 0, unchanged: 3 });
    await importObservations({ tenantId: 'tenant-a', source: 'network-dynamics', by: 'host:test', observations: observationsFromNetworkDynamics(fixture('network-dynamics')) }, NOW);
    const graph = readTenantGraph('tenant-a', 'staging', NOW);
    const r = traverse(graph, serviceNodeId('staging', 'billing-api'), { direction: 'dependents', freshHours: 24, now: NOW });
    const by = Object.fromEntries(r.visited.map((v) => [v.service, v.via]));
    expect(by['checkout']).toMatchObject({ source: 'import:cloud-ontologies', direction: 'known', freshness: 'fresh' });
    expect(by['fraud-scorer']).toMatchObject({ source: 'import:network-dynamics', direction: 'unknown', relation: 'connects to' });
    // metrics-sink is what billing-api connects to; with the direction unknown it is still shown, and marked.
    expect(by['metrics-sink']).toMatchObject({ source: 'import:network-dynamics', direction: 'unknown' });
    // The observation whose window ended before now is not followed.
    expect(r.visited.map((v) => v.service)).not.toContain('reports');
    expect(r.unknowns).toContain('cloud-ontologies recorded that reports reads from billing-api, for a period that has ended; it was not followed');
    expect(readTenantGraph('tenant-b', 'staging', NOW).edges.every((e) => e.source === 'registry:release_target')).toBe(true);
  });
});

describe('Regulatory Intelligence', () => {
  it('sets each notice against the catalog by id and version text, and changes nothing', () => {
    const catalog = loadCatalog();
    const before = JSON.stringify(catalog.frameworks.map((f) => [f.id, f.version]));
    const report = regulatoryNoticesAgainstCatalog(fixture('regulatory-intelligence'), catalog);
    expect(report.notices.map((n) => [n.noticeId, n.framework, n.noticeVersion, n.catalogVersion, n.standing])).toEqual([
      ['n-1', 'nist-ai-rmf-1.0', '1.0', '1.0', 'same_version'],
      ['n-2', 'nist-800-171-r2', 'Revision 3', 'Revision 2', 'different_version'],
      ['n-3', 'synthetic-framework', '0.1', null, 'not_in_catalog'],
    ]);
    expect(report.note).toBe(REGULATORY_NOTE);
    expect(JSON.stringify(report)).not.toMatch(/\b(compliant|certified|met|out of date|non-compliant)\b/i);
    expect(JSON.stringify(loadCatalog().frameworks.map((f) => [f.id, f.version]))).toBe(before);
  });
});
