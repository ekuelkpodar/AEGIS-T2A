/**
 * Enterprise M6, first slice: a tenant's dependency graph read from the
 * registry, and a bounded, deterministic traversal over synthetic staging
 * services. Cycles, shared dependencies, depth and node limits, and what
 * the graph cannot say.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, runMigrations } from '../../src/core/database.js';
import { GraphError, GRAPH_SOURCE, MAX_DEPTH, readTenantGraph, serviceNodeId, traverse, type TraversalOptions } from '../../src/graph/index.js';
import { upsertTarget } from '../../src/release/store.js';
import type { DependencyObservation } from '../../src/release/types.js';

const dbPath = join(tmpdir(), `aegis-graph-${randomUUID()}.db`);
const NOW = new Date('2026-12-29T12:00:00.000Z');
const FRESH = '2026-12-29T08:00:00.000Z';
const OLD = '2026-12-01T08:00:00.000Z';
const id = (service: string, env = 'staging') => serviceNodeId(env, service);
const dep = (service: string, relation = 'calls', observedAt: string | null = FRESH): DependencyObservation => ({ service, relation, owner: `${service}-team`, observedAt });
function target(tenantId: string, service: string, dependencies: DependencyObservation[], extra: { environment?: string; project?: string } = {}): void {
  upsertTarget({
    tenantId, project: extra.project ?? 'payments', service, environment: extra.environment ?? 'staging', owner: `${service}-owner`, accountableTeam: 'platform',
    adapterId: 'synthetic', adapterVersion: '1', allowedArtifacts: [], dependencies, synthetic: true,
  }, NOW.toISOString());
}
const opts = (direction: TraversalOptions['direction'], more: Partial<TraversalOptions> = {}): TraversalOptions => ({ direction, freshHours: 24, now: NOW, ...more });
const names = (r: { visited: ReadonlyArray<{ service: string; depth: number }> }) => r.visited.map((v) => `${v.service}@${v.depth}`);

beforeAll(() => {
  process.env['DATABASE_PATH'] = dbPath;
  resetConfig();
  runMigrations();
  // tenant-a, staging:
  //   web -> api -> ledger -> db        api -> auth -> db   (db is shared)
  //   ledger -> api                     (a cycle: api, ledger)
  //   api "is called by" worker         (worker depends on api, recorded on api)
  //   auth -> idp (never observed, not registered)    db: nothing recorded
  //   web "shares a cache with" search  (direction not said)   web -> cdn (observed long ago)
  target('tenant-a', 'web', [dep('api'), dep('search', 'shares a cache with'), dep('cdn', 'calls', OLD)]);
  target('tenant-a', 'api', [dep('ledger'), dep('auth', 'depends on'), dep('worker', 'is called by')]);
  target('tenant-a', 'ledger', [dep('db', 'reads from'), dep('api')]);
  target('tenant-a', 'auth', [dep('db', 'writes to'), dep('idp', 'calls', null)]);
  target('tenant-a', 'db', []);
  target('tenant-a', 'search', []);
  // The same names in production, and in another tenant: neither may leak into tenant-a's staging graph.
  target('tenant-a', 'api', [dep('prod-only')], { environment: 'production' });
  target('tenant-b', 'api', [dep('tenant-b-secret-service')]);
  target('tenant-b', 'other', [dep('api')]);
});
afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
  delete process.env['DATABASE_PATH'];
  resetConfig();
});

describe('a tenant\'s graph, read from the registry', () => {
  it('has a node per service, registered or only named, and an edge per recorded dependency with its source and time', () => {
    const graph = readTenantGraph('tenant-a', 'staging');
    expect([...graph.nodes.keys()]).toEqual(['api', 'auth', 'cdn', 'db', 'idp', 'ledger', 'search', 'web', 'worker'].map((s) => id(s)));
    expect([...graph.nodes.values()].filter((n) => !n.registered).map((n) => n.service)).toEqual(['cdn', 'idp', 'worker']);
    expect(graph.nodes.get(id('api'))).toMatchObject({ registered: true, targets: [{ project: 'payments', owner: 'api-owner', accountableTeam: 'platform', synthetic: true }] });
    expect(graph.nodes.get(id('idp'))).toMatchObject({ registered: false, targets: [], namedOwners: ['idp-team'] });
    expect(graph.edges.length).toBe(10);
    expect(graph.edges.every((e) => e.kind === 'DEPENDS_ON' && e.source === GRAPH_SOURCE)).toBe(true);
    // "is called by" is turned round: the worker depends on the api, and the record sits on the api.
    expect(graph.edges.find((e) => e.relation === 'is called by')).toMatchObject({ from: id('worker'), to: id('api'), recordedOn: id('api'), direction: 'known', observedAt: FRESH });
    expect(graph.edges.find((e) => e.relation === 'shares a cache with')).toMatchObject({ from: id('web'), to: id('search'), direction: 'unknown' });
    expect(graph.edges.find((e) => e.to === id('idp'))!.observedAt).toBeNull();
  });

  it('holds one tenant and one environment: nothing of another tenant or of production', () => {
    const staging = JSON.stringify([...readTenantGraph('tenant-a', 'staging').nodes.values()]) + JSON.stringify(readTenantGraph('tenant-a', 'staging').edges);
    expect(staging).not.toMatch(/tenant-b|other|prod-only|production/);
    const all = readTenantGraph('tenant-a');
    expect(all.nodes.has(id('api', 'production'))).toBe(true);
    expect(all.nodes.has(id('prod-only', 'production'))).toBe(true);
    expect(all.edges.some((e) => e.from === id('api', 'production') && e.to === id('ledger'))).toBe(false); // environments do not join
    const b = readTenantGraph('tenant-b');
    expect([...b.nodes.values()].map((n) => n.service)).toEqual(['api', 'other', 'tenant-b-secret-service']);
    expect(readTenantGraph('tenant-nobody').nodes.size).toBe(0);
  });

  it('gives the same graph every time it is read', () => {
    const read = () => JSON.stringify([[...readTenantGraph('tenant-a').nodes.values()], readTenantGraph('tenant-a').edges]);
    expect(read()).toBe(read());
  });
});

describe('traversal', () => {
  const graph = () => readTenantGraph('tenant-a', 'staging');

  it('what a service relies on: each service once, a shared one counted, in a fixed order', () => {
    const r = traverse(graph(), id('web'), opts('dependencies'));
    expect(names(r)).toEqual(['api@1', 'cdn@1', 'search@1', 'auth@2', 'ledger@2', 'db@3', 'idp@3']);
    expect(r.visited.find((v) => v.service === 'db')).toMatchObject({ reachedBy: 2, registered: true, owners: ['db-owner'] });
    expect(r.visited.find((v) => v.service === 'idp')).toMatchObject({ registered: false, owners: ['idp-team'], via: { freshness: 'never_observed' } });
    expect(r.visited.find((v) => v.service === 'cdn')!.via).toMatchObject({ freshness: 'stale', observedAt: OLD });
    expect(JSON.stringify(traverse(graph(), id('web'), opts('dependencies')))).toBe(JSON.stringify(r));
  });

  it('ends on a cycle and reports it, instead of going round', () => {
    const r = traverse(graph(), id('api'), opts('dependencies'));
    expect(r.cycles).toEqual([[id('api'), id('ledger')]]);
    expect(names(r)).toEqual(['auth@1', 'ledger@1', 'db@2', 'idp@2']);
  });

  it('what relies on a service: the other way along the same edges', () => {
    const r = traverse(graph(), id('db'), opts('dependents'));
    expect(names(r)).toEqual(['auth@1', 'ledger@1', 'api@2', 'web@3', 'worker@3', 'search@4']);
    expect(r.visited.find((v) => v.service === 'api')!.reachedBy).toBe(2); // through auth and through ledger
    // The same circle, though the walk first reached api by way of auth.
    expect(r.cycles).toEqual([[id('api'), id('ledger')]]);
  });

  it('says everything that keeps the answer from being whole, and is then not complete', () => {
    const r = traverse(graph(), id('web'), opts('dependencies'));
    expect(r.complete).toBe(false);
    expect(r.unknowns).toEqual([
      'No business service is recorded for: api, auth, db, ledger, search, web',
      'No dependencies are recorded for db; that is not evidence that it has none',
      'No dependencies are recorded for search; that is not evidence that it has none',
      'No sensitivity is recorded for: api, auth, db, ledger, search, web',
      'The link between auth and idp ("calls") has never been observed',
      'The link between web and cdn ("calls") was last observed more than 24 hours ago',
      'The link between web and search is recorded as "shares a cache with", which does not say which depends on which; it was followed both ways',
      'cdn is named as a dependency but is not registered: what it depends on is not known',
      'idp is named as a dependency but is not registered: what it depends on is not known',
    ]);
    // Looking for dependents can never be complete: a service with no record of relying on this one is not shown.
    const d = traverse(graph(), id('search'), opts('dependents'));
    expect(names(d)).toEqual(['web@1']);
    expect([d.complete, d.unknowns.some((u) => u.startsWith('Only services whose dependencies are recorded'))]).toEqual([false, true]);
  });

  it('nothing found is not "nothing affected"', () => {
    const r = traverse(graph(), id('worker'), opts('dependents'));
    expect(r.visited).toEqual([]);
    expect(r.complete).toBe(false);
    expect(r.unknowns.join(' ')).toMatch(/worker is named as a dependency but is not registered/);
  });

  it('stops at the depth limit and names where it stopped', () => {
    const r = traverse(graph(), id('web'), opts('dependencies', { maxDepth: 1 }));
    expect(names(r)).toEqual(['api@1', 'cdn@1', 'search@1']);
    expect(r.limits).toMatchObject({ maxDepth: 1, stoppedAtDepth: [id('api')], stoppedAtNodeLimit: false });
    expect(r.unknowns).toContain('Stopped 1 step from the start with more to follow from: api');
    // Deep enough to reach the end: nothing is left unfollowed.
    expect(traverse(graph(), id('web'), opts('dependencies', { maxDepth: 3 })).limits.stoppedAtDepth).toEqual([]);
    expect(traverse(graph(), id('web'), opts('dependencies', { maxDepth: 2 })).limits.stoppedAtDepth).toEqual([id('auth'), id('ledger')]);
  });

  it('stops at the node limit and says more are connected', () => {
    const r = traverse(graph(), id('web'), opts('dependencies', { maxNodes: 2 }));
    expect(names(r)).toEqual(['api@1', 'cdn@1']);
    expect(r.limits.stoppedAtNodeLimit).toBe(true);
    expect(r.unknowns).toContain('Stopped after 2 services; more are connected');
  });

  it('refuses a service that is not in the graph, another tenant\'s included, and limits out of range', () => {
    expect(() => traverse(graph(), id('tenant-b-secret-service'), opts('dependencies'))).toThrow(GraphError);
    expect(() => traverse(graph(), 'service:staging/nope', opts('dependents'))).toThrow(/No such service/);
    for (const bad of [{ maxDepth: 0 }, { maxDepth: MAX_DEPTH + 1 }, { maxDepth: 1.5 }, { maxNodes: 0 }, { maxNodes: 1_000_000 }]) {
      expect(() => traverse(graph(), id('web'), opts('dependencies', bad))).toThrow(/must be a whole number/);
    }
  });

  it('an edge that does not say which way it points is followed from either end, and makes no circle', () => {
    const r = traverse(readTenantGraph('tenant-a', 'staging'), id('search'), opts('dependencies', { maxDepth: 1 }));
    expect(names(r)).toEqual(['web@1']);
    expect(r.cycles).toEqual([]);
  });

  it('a long chain, a service that names itself, and three services in a circle', () => {
    for (let i = 0; i < 30; i++) target('tenant-chain', `s${String(i).padStart(2, '0')}`, i < 29 ? [dep(`s${String(i + 1).padStart(2, '0')}`)] : [dep('s29'), dep('ring-a')]);
    target('tenant-chain', 'ring-a', [dep('ring-b')]);
    target('tenant-chain', 'ring-b', [dep('ring-c')]);
    target('tenant-chain', 'ring-c', [dep('ring-a')]);
    const g = readTenantGraph('tenant-chain');
    const r = traverse(g, id('s00'), opts('dependencies', { maxDepth: MAX_DEPTH }));
    expect(r.visited.length).toBe(MAX_DEPTH);
    expect(r.limits.stoppedAtDepth).toEqual([id('s20')]);
    const far = traverse(g, id('s15'), opts('dependencies', { maxDepth: MAX_DEPTH }));
    expect(far.visited.map((v) => v.service).slice(-3)).toEqual(['ring-a', 'ring-b', 'ring-c']);
    expect(far.cycles).toEqual([[id('ring-a'), id('ring-b'), id('ring-c')], [id('s29')]]);
    expect(far.limits.stoppedAtDepth).toEqual([]);
  });
});
