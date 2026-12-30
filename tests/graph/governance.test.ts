/**
 * Enterprise M6: policy and evidence nodes with GOVERNED_BY and EVIDENCES
 * edges, read from the releases a tenant already holds. One tenant only; a
 * simulated release is said to be one; a limit reached is reported.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { graphDigest, readTenantGraph } from '../../src/graph/index.js';
import { GovernanceLimitError, readTenantGovernance } from '../../src/graph/governance.js';
import { MALLORY, PDP_DOWN, POLICY_REVISION, startHarness, type Harness } from '../helpers/release-harness.js';

let h: Harness;
beforeEach(async () => { h = await startHarness(); });
afterEach(async () => { await h.close(); });

describe('policy and evidence in a tenant\'s graph', () => {
  it('a tenant with no release has none, and says a missing service means nothing', () => {
    const g = readTenantGovernance('tenant-a');
    expect(g).toMatchObject({ tenantId: 'tenant-a', nodes: [], edges: [], limits: { maxReleases: 50, releasesRead: 0, stoppedAtLimit: false } });
    expect(g.unknowns).toEqual(['A service with no release among those read does not appear; that says nothing about which policy would decide its next release']);
  });

  it('each release evidences its service, and the service is tied to the policy revision that decided it', async () => {
    const before = graphDigest(readTenantGraph('tenant-a', 'staging'));
    const first = (await h.request()).operation;
    const second = (await h.request()).operation;
    const g = readTenantGovernance('tenant-a');
    const policy = g.nodes.find((n) => n.kind === 'policy')!;
    expect(policy).toMatchObject({ revision: POLICY_REVISION, policyId: first.policy.policyId });
    expect(g.nodes.filter((n) => n.kind === 'evidence').map((n) => [n.id, n.kind === 'evidence' && n.mode, n.kind === 'evidence' && n.state]).sort()).toEqual(
      [[`evidence:${first.operationId}`, 'live', 'pending_review'], [`evidence:${second.operationId}`, 'live', 'pending_review']].sort());
    expect(g.edges.filter((e) => e.kind === 'EVIDENCES').map((e) => [e.to, e.source])).toEqual([
      ['service:staging/billing-api', 'release:operation'], ['service:staging/billing-api', 'release:operation'],
    ]);
    expect(g.edges.filter((e) => e.kind === 'GOVERNED_BY')).toEqual([
      { kind: 'GOVERNED_BY', from: 'service:staging/billing-api', to: policy.id, source: 'release:policy_decision', recordedAt: first.policy.evaluatedAt, releases: 2 },
    ]);
    expect(readTenantGovernance('tenant-a')).toEqual(g);
    expect(readTenantGovernance('tenant-a', { environment: 'production' }).nodes).toEqual([]);
    // Reading it leaves the service graph as it was.
    expect(graphDigest(readTenantGraph('tenant-a', 'staging'))).toBe(before);
  });

  it('a simulated release is shown as simulated, and a release with no policy decision is never there to show', async () => {
    const simulated = (await h.request({ mode: 'simulated' })).operation;
    const g = readTenantGovernance('tenant-a');
    expect(g.nodes.find((n) => n.id === `evidence:${simulated.operationId}`)).toMatchObject({ mode: 'simulated', state: 'simulated' });
    expect(g.unknowns).toContain('Some releases shown were simulated: they changed nothing and are not evidence of a live release');
    // With no decision there is no plan and nothing is stored, so the graph is as it was.
    h.policy.decide = () => PDP_DOWN;
    await expect(h.request()).rejects.toMatchObject({ code: 'policy_unavailable' });
    expect(readTenantGovernance('tenant-a')).toEqual(g);
    expect(g.edges.filter((e) => e.kind === 'GOVERNED_BY').map((e) => e.releases)).toEqual([1]);
  });

  it('reads the newest releases up to a limit, says when it stopped there, and refuses a limit out of range', async () => {
    await h.request(); await h.request(); await h.request();
    const g = readTenantGovernance('tenant-a', { maxReleases: 2 });
    expect(g.limits).toEqual({ maxReleases: 2, releasesRead: 2, stoppedAtLimit: true });
    expect(g.unknowns).toContain('Only the newest 2 release(s) were read; older ones are not shown');
    expect(g.nodes.filter((n) => n.kind === 'evidence')).toHaveLength(2);
    for (const bad of [0, 201, 1.5, Number.NaN]) expect(() => readTenantGovernance('tenant-a', { maxReleases: bad })).toThrow(GovernanceLimitError);
  });

  it('holds one tenant only', async () => {
    const mine = (await h.request()).operation;
    const theirs = (await h.request({ agentId: 'release-agent-b' }, MALLORY)).operation;
    const a = JSON.stringify(readTenantGovernance('tenant-a'));
    const b = JSON.stringify(readTenantGovernance('tenant-b'));
    expect(a).toContain(mine.operationId);
    expect(a).not.toContain(theirs.operationId);
    expect(b).toContain(theirs.operationId);
    expect(b).not.toContain(mine.operationId);
  });
});
