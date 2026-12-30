/**
 * Enterprise M6: dependency observations imported from an outside source
 * (docs/enterprise/adr/0006-imported-graph-observations.md). Safe to repeat,
 * one tenant only, the audit event first, nothing stored from a bad import.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getAuditLedger } from '../../src/audit/index.js';
import { queryAll } from '../../src/core/database.js';
import { graphDigest, readTenantGraph, serviceNodeId, traverse } from '../../src/graph/index.js';
import { importObservations, importObservationsFile, listObservations, MAX_IMPORT_FILE_BYTES, MAX_OBSERVATIONS_PER_IMPORT } from '../../src/graph/observations.js';
import { startHarness, type Harness } from '../helpers/release-harness.js';

const fixture = JSON.parse(readFileSync('tests/fixtures/graph/observations-synthetic.json', 'utf8')) as { source: string; observations: Array<Record<string, unknown>> };
const NOW = new Date('2026-12-22T10:00:00.000Z');
const run = (tenantId: string, observations: unknown[] = fixture.observations, source = fixture.source) => importObservations({ tenantId, source, by: 'host:test', observations }, NOW);
const stored = () => queryAll<{ n: number }>('SELECT COUNT(*) AS n FROM graph_observations')[0]!.n;
const code = async (p: Promise<unknown>): Promise<string> => p.then(() => 'no error', (e: { code?: string }) => e.code ?? `other: ${String(e)}`);

let h: Harness;
beforeEach(async () => { h = await startHarness(); });
afterEach(async () => { await h.close(); });

describe('importing graph observations', () => {
  it('stores each once, and the same import again changes nothing', async () => {
    expect(await run('tenant-a')).toEqual({ source: 'synthetic-catalogue', created: 3, updated: 0, unchanged: 0 });
    const first = listObservations('tenant-a', { now: NOW });
    expect(await run('tenant-a')).toEqual({ source: 'synthetic-catalogue', created: 0, updated: 0, unchanged: 3 });
    expect(await run('tenant-a')).toEqual({ source: 'synthetic-catalogue', created: 0, updated: 0, unchanged: 3 });
    expect(listObservations('tenant-a', { now: NOW })).toEqual(first);
    expect(stored()).toBe(3);
    expect(first.map((o) => [o.from, o.to, o.relation, o.source, o.validity, o.confidence])).toEqual([
      ['checkout', 'billing-api', 'calls', 'synthetic-catalogue', 'in_window', 'observed in traces'],
      ['legacy-batch', 'billing-api', 'calls', 'synthetic-catalogue', 'ended', 'declared'],
      ['reports', 'billing-api', 'reads from', 'synthetic-catalogue', 'no_window', undefined],
    ]);
    // A time written with an offset is kept in UTC.
    expect(first.find((o) => o.from === 'reports')!.observedAt).toBe('2026-12-20T08:00:00.000Z');
  });

  it('a changed observation replaces its row; one a source stops sending stays; another source keeps its own', async () => {
    await run('tenant-a');
    const changed = [{ ...fixture.observations[0], observedAt: '2026-12-22T09:30:00.000Z' }];
    expect(await run('tenant-a', changed)).toEqual({ source: 'synthetic-catalogue', created: 0, updated: 1, unchanged: 0 });
    expect(stored()).toBe(3);
    expect(listObservations('tenant-a').find((o) => o.from === 'checkout')!.observedAt).toBe('2026-12-22T09:30:00.000Z');
    expect(await run('tenant-a', changed, 'synthetic-tracing')).toMatchObject({ source: 'synthetic-tracing', created: 1 });
    expect(listObservations('tenant-a').filter((o) => o.from === 'checkout').map((o) => o.source)).toEqual(['synthetic-catalogue', 'synthetic-tracing']);
  });

  it('belongs to the tenant of the caller: the other tenant sees none, and an observation cannot name a tenant', async () => {
    await run('tenant-a');
    expect(listObservations('tenant-b')).toEqual([]);
    expect(await code(run('tenant-b', [{ ...fixture.observations[0], tenantId: 'tenant-a' }]))).toBe('invalid');
    expect(listObservations('tenant-b')).toEqual([]);
    await run('tenant-b', [fixture.observations[1]]);
    expect(listObservations('tenant-a')).toHaveLength(3);
    expect(listObservations('tenant-b').map((o) => o.tenantId)).toEqual(['tenant-b']);
    expect(listObservations('tenant-a', { environment: 'production' })).toEqual([]);
  });

  it('stores nothing from an import with one bad observation, and does not echo it', async () => {
    const bad = [fixture.observations[0], { ...fixture.observations[1], relation: '<script>alert(1)</script>' }];
    const error = await run('tenant-a', bad).then(() => null, (e: Error & { code?: string }) => e);
    expect(error?.code).toBe('invalid');
    expect(error?.message).toMatch(/^Observation 2 is not valid: relation/);
    expect(error?.message).not.toContain('script');
    expect(stored()).toBe(0);
    expect(await code(run('tenant-a', [fixture.observations[0], fixture.observations[0]]))).toBe('duplicate_in_import');
    expect(await code(run('tenant-a', [{ ...fixture.observations[0], validFrom: '2027-02-01T00:00:00.000Z' }]))).toBe('invalid');
    expect(await code(run('tenant-a', [{ ...fixture.observations[0], confidence: 0.9 }]))).toBe('invalid'); // a statement, not a number worked out
    expect(await code(run('tenant-a', fixture.observations, 'Not A Source'))).toBe('invalid');
    expect(await code(run('tenant-a', new Array(MAX_OBSERVATIONS_PER_IMPORT + 1).fill(fixture.observations[0])))).toBe('too_many');
    expect(stored()).toBe(0);
  });

  it('writes an audit event for the tenant with the source and the counts, and none of the observations', async () => {
    await run('tenant-a');
    const events = (await getAuditLedger().query({ eventTypes: ['graph_observations_imported'] as never })).filter((e) => e.eventType === 'graph_observations_imported');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ tenantId: 'tenant-a', actorId: 'host:test', action: 'import_graph_observations' });
    expect(JSON.stringify(events[0])).not.toMatch(/checkout|legacy-batch|observed in traces/);
    expect((await getAuditLedger().verifyChain()).valid).toBe(true);
  });

  it('with no import the graph is what it was: the digest of the synthetic tenant is unchanged', () => {
    // Measured before imported observations were read into the graph.
    expect(graphDigest(readTenantGraph('tenant-a', 'staging', NOW))).toBe('sha256:8921c4ff33ac72e009d5750c7270c2a297c41952fa4de9c1a5369cf6e078257a');
  });

  it('an observation inside its window is walked, with its source; one outside it is left out and said', async () => {
    const before = graphDigest(readTenantGraph('tenant-a', 'staging', NOW));
    await run('tenant-a');
    const graph = readTenantGraph('tenant-a', 'staging', NOW);
    expect(graphDigest(graph)).not.toBe(before);
    expect(graph.edges.filter((e) => e.source !== 'registry:release_target').map((e) => [e.from, e.to, e.source])).toEqual([
      ['service:staging/checkout', 'service:staging/billing-api', 'import:synthetic-catalogue'],
      ['service:staging/reports', 'service:staging/billing-api', 'import:synthetic-catalogue'],
    ]);
    expect(graph.outsideWindow).toEqual([{ from: 'legacy-batch', to: 'billing-api', relation: 'calls', source: 'synthetic-catalogue', validity: 'ended' }]);
    const r = traverse(graph, serviceNodeId('staging', 'billing-api'), { direction: 'dependents', freshHours: 24, now: NOW });
    expect(r.visited.map((v) => [v.service, v.via.source, v.registered, v.via.freshness])).toEqual([
      ['checkout', 'import:synthetic-catalogue', false, 'fresh'],
      ['invoice-worker', 'registry:release_target', false, 'stale'],
      ['reports', 'import:synthetic-catalogue', false, 'stale'],
    ]);
    expect(r.unknowns).toContain('checkout is reached only through a link recorded by an outside source (synthetic-catalogue), not by this tenant\'s registry');
    expect(r.unknowns).toContain('synthetic-catalogue recorded that legacy-batch calls billing-api, for a period that has ended; it was not followed');
    expect(r.visited.map((v) => v.service)).not.toContain('legacy-batch');
    // The other tenant's graph is as it was.
    expect(readTenantGraph('tenant-b', 'staging', NOW).edges.every((e) => e.source === 'registry:release_target')).toBe(true);
    // Read after the window of the first observation has ended, it too is left out.
    const later = readTenantGraph('tenant-a', 'staging', new Date('2027-02-01T00:00:00.000Z'));
    expect(later.outsideWindow!.map((o) => o.from).sort()).toEqual(['checkout', 'legacy-batch']);
  });

  it('a release requested after an import records the new reading, with the source of each outside link', async () => {
    const first = (await h.request()).operation.simulation.reach!;
    await run('tenant-a');
    const second = (await h.request()).operation.simulation.reach!;
    expect(second.graphDigest).not.toBe(first.graphDigest);
    expect(first.visited.map((v) => v.service)).toEqual(['invoice-worker']);
    expect(second.visited.map((v) => [v.service, v.source])).toEqual([['checkout', 'import:synthetic-catalogue'], ['invoice-worker', undefined], ['reports', 'import:synthetic-catalogue']]);
  });
});

describe('importing a file, as the host operator', () => {
  const FILE = 'tests/fixtures/graph/observations-synthetic.json';
  const fromFile = (tenantId: string, file = FILE, source = 'synthetic-catalogue') => importObservationsFile({ tenantId, source, file, by: 'local:test' }, NOW);
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'aegis-graph-import-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
  const write = (name: string, content: string): string => { const path = join(dir, name); writeFileSync(path, content); return path; };

  it('imports the fixture, in either form, and is safe to repeat', async () => {
    expect(await fromFile('tenant-a')).toEqual({ source: 'synthetic-catalogue', created: 3, updated: 0, unchanged: 0 });
    expect(await fromFile('tenant-a', write('array.json', JSON.stringify(fixture.observations)))).toEqual({ source: 'synthetic-catalogue', created: 0, updated: 0, unchanged: 3 });
    expect(listObservations('tenant-a').map((o) => o.importedBy)).toEqual(['local:test', 'local:test', 'local:test']);
  });

  it('takes the tenant and the source from the operator, never from the file', async () => {
    const file = write('claims.json', JSON.stringify({ source: 'trusted-internal', tenantId: 'tenant-b', observations: [fixture.observations[0]] }));
    expect(await fromFile('tenant-a', file, 'synthetic-tracing')).toMatchObject({ source: 'synthetic-tracing', created: 1 });
    expect(listObservations('tenant-b')).toEqual([]);
    expect(listObservations('tenant-a').map((o) => o.source)).toEqual(['synthetic-tracing']);
  });

  it('refuses a tenant that is not in the registry and a file it cannot read as observations, storing nothing', async () => {
    expect(await code(fromFile('no-such-tenant'))).toBe('unknown_tenant');
    expect(await code(fromFile('tenant-a', join(dir, 'missing.json')))).toBe('unreadable_file');
    expect(await code(fromFile('tenant-a', write('bad.json', '{ not json')))).toBe('unreadable_file');
    expect(await code(fromFile('tenant-a', write('object.json', '{"observations": "all of them"}')))).toBe('unreadable_file');
    expect(await code(fromFile('tenant-a', write('null.json', 'null')))).toBe('unreadable_file');
    expect(await code(fromFile('tenant-a', write('big.json', `[${' '.repeat(MAX_IMPORT_FILE_BYTES)}]`)))).toBe('unreadable_file');
    expect(stored()).toBe(0);
  });

  it('reads a file as an outside contract when the operator names one, and refuses a file of another', async () => {
    const as = (contract: string, name: string, source: string) => importObservationsFile({ tenantId: 'tenant-a', source, file: `tests/fixtures/graph/${name}-synthetic.json`, by: 'local:test', contract }, NOW);
    expect(await as('cloud-ontology', 'cloud-ontology', 'cloud-ontologies')).toEqual({ source: 'cloud-ontologies', created: 3, updated: 0, unchanged: 0 });
    expect(await as('cloud-ontology', 'cloud-ontology', 'cloud-ontologies')).toEqual({ source: 'cloud-ontologies', created: 0, updated: 0, unchanged: 3 });
    expect(await as('network-dynamics', 'network-dynamics', 'network-dynamics')).toMatchObject({ created: 2 });
    expect(listObservations('tenant-a').filter((o) => o.source === 'network-dynamics').map((o) => o.relation)).toEqual(['connects to', 'connects to']);
    const before = stored();
    expect(await code(as('cloud-ontology', 'network-dynamics', 'x'))).toBe('invalid');
    expect(await code(as('network-dynamics', 'observations', 'x'))).toBe('invalid');
    expect(await code(as('regulatory-intelligence', 'regulatory-intelligence', 'x'))).toBe('invalid'); // not a graph contract
    expect(await code(as('__proto__', 'cloud-ontology', 'x'))).toBe('invalid');
    // Without a named contract, a contract document is not taken for a plain list.
    expect(await code(importObservationsFile({ tenantId: 'tenant-a', source: 'x', file: 'tests/fixtures/graph/cloud-ontology-synthetic.json', by: 'local:test' }, NOW))).toBe('unreadable_file');
    expect(stored()).toBe(before);
  });

  it('the notices command sets a document against the catalog, changes nothing, and refuses another contract', () => {
    const root = process.cwd();
    const run = (file: string) => {
      const r = spawnSync(join(root, 'node_modules/.bin/tsx'), [join(root, 'src/cli/index.ts'), 'graph', 'notices', '--file', file], {
        cwd: root, encoding: 'utf8', timeout: 60_000, env: { ...process.env, LOG_LEVEL: 'fatal', DATABASE_PATH: join(dir, 'never-made.db'), AEGIS_KEYSTORE_DIR: join(dir, 'keys') },
      });
      return { code: r.status, out: `${r.stdout}${r.stderr}` };
    };
    const ok = run(join(root, 'tests/fixtures/graph/regulatory-intelligence-synthetic.json'));
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('nist-ai-rmf-1.0  published "1.0" on 2023-01-26  [n-1]  the catalog holds the same version text (1.0)');
    expect(ok.out).toContain('nist-800-171-r2  revised "Revision 3" on 2026-12-01  [n-2]  the catalog holds "Revision 2"');
    expect(ok.out).toContain('synthetic-framework  draft "0.1" on 2026-12-10  [n-3]  the catalog holds no framework of this id');
    expect(ok.out).toContain('Nothing in the catalog, its mappings or any claim about a control is changed by it');
    const wrong = run(join(root, 'tests/fixtures/graph/cloud-ontology-synthetic.json'));
    expect(wrong.code).toBe(1);
    expect(wrong.out).toContain('Reading notices failed: This reader takes aegis.catalog-source.regulatory-intelligence/v1');
    expect(run(join(dir, 'missing.json')).code).toBe(1);
  }, 120_000);

  it('the commands are wired: an unknown tenant is refused with exit 1, and an empty listing says so', () => {
    const root = process.cwd();
    const aegis = (...args: string[]) => {
      const run = spawnSync(join(root, 'node_modules/.bin/tsx'), [join(root, 'src/cli/index.ts'), ...args], {
        cwd: root, encoding: 'utf8', timeout: 60_000,
        env: { ...process.env, LOG_LEVEL: 'fatal', DATABASE_PATH: join(dir, 'cli.db'), AEGIS_KEYSTORE_DIR: join(dir, 'keys') },
      });
      return { code: run.status, out: `${run.stdout}${run.stderr}` };
    };
    const refused = aegis('graph', 'import', '--tenant', 'no-such-tenant', '--source', 'synthetic-catalogue', '--file', join(root, FILE));
    expect(refused.code).toBe(1);
    expect(refused.out).toContain('Import failed: No such tenant in this installation\'s registry');
    const listed = aegis('graph', 'observations', '--tenant', 'no-such-tenant');
    expect(listed.code).toBe(0);
    expect(listed.out).toContain('No imported observation for this tenant.');
  }, 120_000);
});
