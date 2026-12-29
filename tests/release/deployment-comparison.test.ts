/**
 * Enterprise M4: a deployment named in the release request, compared after
 * verification with the commit the registry records for the artifact.
 * The reads themselves are a stub here; the gated reader has its own test.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import { getKeystore } from '../../src/core/crypto.js';
import {
  checkDeployment, exportReleaseEvidence, verifyReleaseEvidence,
  type DeploymentReads, type OperationView, type ReleaseEvidencePackage, type ReleaseRequestInput,
} from '../../src/release/index.js';
import { findTargets, listEvents, upsertTarget } from '../../src/release/store.js';
import { ARTIFACTS } from '../helpers/release-fixture.js';
import { ALICE, BOB, startHarness, type Harness } from '../helpers/release-harness.js';

const COMMIT = { current: 'a'.repeat(40), next: 'b'.repeat(40) };
const REPOSITORY = { provider: 'github' as const, owner: 'acme', repo: 'billing-api' };
let h: Harness;
let answer: (tenantId: string, operationId: string) => Promise<DeploymentReads> | DeploymentReads;
const asked: Array<[string, string]> = [];
let turn = 0;

const register = (what: { commits: boolean; repository: boolean }) => {
  const [target] = findTargets('tenant-a', 'billing-api', 'staging');
  const { sourceRepository: _was, ...rest } = target!;
  upsertTarget({
    ...rest,
    allowedArtifacts: rest.allowedArtifacts.map(({ commit: _c, ...a }) => {
      const commit = a.version === ARTIFACTS.current.version ? COMMIT.current : a.version === ARTIFACTS.next.version ? COMMIT.next : undefined;
      return what.commits && commit ? { ...a, commit } : a;
    }),
    ...(what.repository ? { sourceRepository: REPOSITORY } : {}),
  }, h.clock.now.toISOString());
};
/** The fixture starts at `current`; each release here goes to the other of the two artifacts. */
const release = async (overrides: Partial<ReleaseRequestInput> = {}): Promise<{ requested: OperationView; done: OperationView; artifact: 'current' | 'next' }> => {
  const artifact = turn++ % 2 === 0 ? 'next' as const : 'current' as const;
  const { operation } = await h.request({ artifact: ARTIFACTS[artifact], ...overrides });
  await h.service.decide(BOB, operation.operationId, { decision: 'approved', planDigest: operation.planDigest });
  return { requested: operation, done: await h.service.execute(ALICE, operation.operationId), artifact };
};
const types = (operationId: string) => listEvents('tenant-a', operationId).map((e) => e.type);
const deployment = (sha: string, id = 42) => ({ deployment: { id, sha, environment: 'staging' }, statuses: [{ state: 'success', created_at: '2026-12-22T09:59:00Z' }] });

beforeAll(async () => {
  h = await startHarness('healthy', { readDeployment: async (tenantId, operationId) => { asked.push([tenantId, operationId]); return answer(tenantId, operationId); } });
  answer = () => { throw new Error('the reader was not expected to be called'); };
});
afterAll(async () => { await h.close(); });

describe('a release request that names a deployment', () => {
  it('the id must be a positive whole number, and is part of what makes two requests the same', async () => {
    for (const deploymentId of [0, -1, 1.5, '42', null, Number.MAX_SAFE_INTEGER + 2]) {
      await expect(h.request({ deploymentId } as never), String(deploymentId)).rejects.toBeInstanceOf(ZodError);
    }
    const idempotencyKey = 'deployment-comparison-same-key';
    const first = await h.request({ idempotencyKey, deploymentId: 42 });
    expect((await h.request({ idempotencyKey, deploymentId: 42 })).operation.operationId).toBe(first.operation.operationId);
    await expect(h.request({ idempotencyKey, deploymentId: 43 })).rejects.toMatchObject({ code: 'idempotency_conflict' });
    await expect(h.request({ idempotencyKey })).rejects.toMatchObject({ code: 'idempotency_conflict' });
  });

  it('no deployment named: nothing is read, nothing is recorded, and the plan is as it was before this field existed', async () => {
    register({ commits: true, repository: true });
    const { requested, done } = await release();
    expect(requested.plan).not.toHaveProperty('deploymentId');
    expect(requested.diff.join('\n')).not.toContain('eployment');
    expect([done.state, done.deploymentCheck]).toEqual(['verified', null]);
    expect(types(done.operationId)).not.toContain('deployment_checked');
    expect(asked).toEqual([]);
  });

  it('the id is in the plan the reviewer approves, with what will be done with it', async () => {
    const { operation } = await h.request({ deploymentId: 42, artifact: ARTIFACTS.current });
    expect(operation.plan.deploymentId).toBe(42);
    expect(operation.diff).toContain('After verification: read deployment 42 (named by the requester) from the source repository and compare the commit it deployed with the recorded source commit; a different commit sends this to manual review');
    // The same request without the id is another plan, with another digest.
    const without = await h.request({ artifact: ARTIFACTS.current });
    expect(without.operation.planDigest).not.toBe(operation.planDigest);
    expect(operation.deploymentCheck).toBeNull(); // nothing has been compared yet
  });

  it('the deployment deployed the recorded commit: verified, and the comparison is a signed record of the operation', async () => {
    answer = () => deployment(COMMIT.current);
    const { done, artifact } = await release({ deploymentId: 42 });
    expect(artifact).toBe('current');
    expect(done.state).toBe('verified');
    expect(done.deploymentCheck).toEqual({
      outcome: 'matches', expectedCommit: COMMIT.current, deployedCommit: COMMIT.current, deploymentId: 42, environment: 'staging',
      latestStatus: { state: 'success', at: '2026-12-22T09:59:00.000Z' },
    });
    // The reader is told which operation, and nothing else: it takes the repository and the id from the stored plan.
    expect(asked).toEqual([['tenant-a', done.operationId]]);
    const events = listEvents('tenant-a', done.operationId);
    expect(events.slice(-2).map((e) => e.type)).toEqual(['verification_passed', 'deployment_checked']);
    const recorded = events[events.length - 1]!;
    expect(recorded.payload).toEqual({ check: done.deploymentCheck });
    expect(recorded.signature.length).toBeGreaterThan(20);
    expect(h.service.get(ALICE, done.operationId).deploymentCheck).toEqual(done.deploymentCheck);
  });

  it('it deployed another commit: manual review, the release is left in place, and the outcome is not counted as verified', async () => {
    const before = h.service.outcomes(ALICE);
    answer = () => deployment('c'.repeat(40));
    const { done, artifact } = await release({ deploymentId: 42 });
    expect(artifact).toBe('next');
    expect(done).toMatchObject({ state: 'manual_review', reasonCode: 'deployment_differs', recovery: null });
    expect(done.reasonDetail).toBe(`The release is running and healthy, but deployment 42 deployed commit ${'c'.repeat(40)}, not ${COMMIT.next}, the commit recorded for the approved artifact. Nothing was restored.`);
    expect(done.deploymentCheck).toMatchObject({ outcome: 'differs', expectedCommit: COMMIT.next, deployedCommit: 'c'.repeat(40) });
    expect(done.verification).toMatchObject({ result: 'verified' });
    expect(types(done.operationId).slice(-3)).toEqual(['verification_passed', 'deployment_checked', 'escalated_to_manual_review']);
    expect((await h.adapter.current.readRelease('billing-api')).version).toBe(ARTIFACTS.next.version);
    const after = h.service.outcomes(ALICE);
    expect(JSON.stringify(after)).not.toBe(JSON.stringify(before));
    // Asking again changes nothing: the operation has ended, and nothing is read a second time.
    const [events, reads] = [types(done.operationId).length, asked.length];
    expect((await h.service.execute(ALICE, done.operationId)).state).toBe('manual_review');
    expect([types(done.operationId).length, asked.length]).toEqual([events, reads]);
  });

  it('anything short of two readable answers is recorded as not checked and never as a match', async () => {
    const cases: Array<[() => Promise<DeploymentReads> | DeploymentReads, Record<string, unknown>]> = [
      [() => ({ failed: 'read_refused', code: 'policy_denied' }), { outcome: 'not_checked', reason: 'read_refused', code: 'policy_denied' }],
      [() => ({ failed: 'read_failed', code: 'provider_unavailable' }), { outcome: 'not_checked', reason: 'read_failed', code: 'provider_unavailable' }],
      // A code that is not a code is not recorded: it could be text from somewhere else.
      [() => ({ failed: 'read_failed', code: 'HTTP 500: <html>secret</html>' }), { outcome: 'not_checked', reason: 'read_failed', code: 'unknown' }],
      [() => { throw new Error('socket hang up'); }, { outcome: 'not_checked', reason: 'read_failed', code: 'reader_error' }],
      [() => deployment(COMMIT.current, 43), { outcome: 'not_checked', reason: 'wrong_deployment' }],
      [() => ({ deployment: { id: 42 }, statuses: [] }), { outcome: 'not_checked', reason: 'deployment_unreadable' }],
      [() => ({ deployment: { id: 42, sha: COMMIT.current }, statuses: 'none' }), { outcome: 'not_checked', reason: 'statuses_unreadable' }],
    ];
    for (const [reader, expected] of cases) {
      answer = reader;
      const { done } = await release({ deploymentId: 42 });
      expect([done.state, done.deploymentCheck], JSON.stringify(expected)).toEqual(['verified', expected]);
      expect(types(done.operationId).slice(-2)).toEqual(['verification_passed', 'deployment_checked']);
    }
  });

  it('the registry records no commit, or no repository: not checked, and nothing is read', async () => {
    answer = () => { throw new Error('the reader was not expected to be called'); };
    asked.length = 0;
    register({ commits: false, repository: true });
    const noCommit = await release({ deploymentId: 42 });
    expect(noCommit.requested.diff).toContain('Deployment 42 was named by the requester and cannot be compared: the registry records no source commit for the artifact');
    expect([noCommit.done.state, noCommit.done.deploymentCheck]).toEqual(['verified', { outcome: 'not_checked', reason: 'no_source_commit' }]);

    register({ commits: true, repository: false });
    const noRepository = await release({ deploymentId: 42 });
    expect(noRepository.requested.diff).toContain('Deployment 42 was named by the requester and cannot be compared: the registry records no source repository for the target');
    expect([noRepository.done.state, noRepository.done.deploymentCheck]).toEqual(['verified', { outcome: 'not_checked', reason: 'no_source_repository' }]);
    expect(asked).toEqual([]);
    register({ commits: true, repository: true });
  });

  it('a simulated request keeps the id in its plan and reads nothing', async () => {
    const { operation } = await h.request({ deploymentId: 42, mode: 'simulated', artifact: ARTIFACTS.hotfix });
    expect([operation.state, operation.plan.deploymentId, operation.deploymentCheck]).toEqual(['simulated', 42, null]);
    expect(asked).toEqual([]);
  });
});

describe('the evidence package of such a release, and its offline verifier', () => {
  const trusted = () => getKeystore().verificationKeys();
  const copy = (p: ReleaseEvidencePackage): ReleaseEvidencePackage => JSON.parse(JSON.stringify(p));
  const packageOf = async (reader: (() => DeploymentReads) | null, overrides: Partial<ReleaseRequestInput> = { deploymentId: 42 }) => {
    if (reader) answer = reader;
    const { done, artifact } = await release(overrides);
    return { pkg: exportReleaseEvidence('tenant-a', done.operationId, h.clock.now.toISOString())!, done, artifact };
  };
  const NOTE = 'The deployment comparison is about the deployment the requester named.';

  it('a match is in the package as the timeline records it, and the verifier says so', async () => {
    // Whichever artifact this release goes to, the deployment is made to have deployed its recorded commit.
    answer = (_t, operationId) => deployment(h.service.get(ALICE, operationId).plan.sourceCommit!);
    const { pkg, done } = await packageOf(null);
    expect(done.state).toBe('verified');
    expect(pkg.deploymentCheck).toEqual(done.deploymentCheck);
    expect(pkg.deploymentCheck).toMatchObject({ outcome: 'matches', deploymentId: 42 });
    expect(pkg.limitations.some((l) => l.startsWith(NOTE))).toBe(true);
    const report = verifyReleaseEvidence(copy(pkg), trusted());
    expect([report.ok, report.integrity.problems, report.deploymentCheck]).toEqual([true, [], { outcome: 'matches' }]);

    // The plan's deployment id is under the digest the reviewer approved.
    const otherId = copy(pkg);
    otherId.plan.deploymentId = 43;
    expect(verifyReleaseEvidence(otherId, trusted()).integrity.problems).toContain('The plan does not match the plan digest');

    // A package that shows no comparison, or another one, than its timeline records.
    const hidden = copy(pkg);
    hidden.deploymentCheck = null;
    expect(verifyReleaseEvidence(hidden, trusted()).integrity.problems).toEqual(['The timeline records a deployment comparison that the package does not show']);
    const rewritten = copy(pkg);
    (rewritten.deploymentCheck as { deployedCommit: string }).deployedCommit = 'd'.repeat(40);
    expect(verifyReleaseEvidence(rewritten, trusted()).integrity.problems).toEqual([
      'The package shows a deployment comparison that the timeline does not record', 'The deployment comparison does not follow from the two commits it records',
    ]);
    // The record itself edited to match: its hash no longer does.
    const edited = copy(pkg);
    const record = edited.timeline.find((e) => e.type === 'deployment_checked')!;
    (record.payload['check'] as { deployedCommit: string }).deployedCommit = 'd'.repeat(40);
    (edited.deploymentCheck as { deployedCommit: string }).deployedCommit = 'd'.repeat(40);
    expect(verifyReleaseEvidence(edited, trusted()).integrity.problems).toContain(`record ${record.seq}: content does not match its hash`);
  });

  it('a different commit: the package verifies as a record of manual review, and cannot be passed off as verified', async () => {
    const { pkg, done } = await packageOf(() => deployment('c'.repeat(40)));
    expect([done.state, pkg.summary.state, pkg.summary.reasonCode]).toEqual(['manual_review', 'manual_review', 'deployment_differs']);
    const report = verifyReleaseEvidence(copy(pkg), trusted());
    expect([report.ok, report.deploymentCheck]).toEqual([true, { outcome: 'differs' }]);
    const passedOff = copy(pkg);
    passedOff.summary.state = 'verified';
    expect(verifyReleaseEvidence(passedOff, trusted()).integrity.problems).toEqual(['The operation is recorded as verified although the named deployment deployed another commit']);
    // Nor by calling the outcome a match.
    const renamed = copy(pkg);
    (renamed.deploymentCheck as { outcome: string }).outcome = 'matches';
    expect(verifyReleaseEvidence(renamed, trusted()).integrity.problems).toEqual([
      'The package shows a deployment comparison that the timeline does not record', 'The deployment comparison does not follow from the two commits it records',
    ]);
  });

  it('not checked is reported as not checked, with its reason', async () => {
    const { pkg, done } = await packageOf(() => ({ failed: 'read_refused', code: 'policy_denied' }));
    expect(done.state).toBe('verified');
    const report = verifyReleaseEvidence(copy(pkg), trusted());
    expect([report.ok, report.deploymentCheck]).toEqual([true, { outcome: 'not_checked', reason: 'read_refused' }]);
    // A verified release whose plan names a deployment has a comparison on record; a package without it is not whole.
    const without = copy(pkg);
    without.timeline = without.timeline.filter((e) => e.type !== 'deployment_checked');
    without.deploymentCheck = null;
    expect(verifyReleaseEvidence(without, trusted()).integrity.problems).toContain('The plan names a deployment and the operation is verified, but no comparison is recorded');
  });

  it('a release that named no deployment: nothing about one, as in packages made before this field existed', async () => {
    const { pkg } = await packageOf(null, {});
    expect(pkg.deploymentCheck).toBeNull();
    expect(pkg.limitations.some((l) => l.startsWith(NOTE))).toBe(false);
    const older = copy(pkg);
    delete older.deploymentCheck;
    for (const p of [pkg, older]) {
      const report = verifyReleaseEvidence(copy(p), trusted());
      expect([report.ok, report.deploymentCheck]).toEqual([true, null]);
    }
    // A comparison added to it has no deployment in the plan to be about.
    const added = copy(pkg);
    added.deploymentCheck = { outcome: 'not_checked', reason: 'read_failed' };
    expect(verifyReleaseEvidence(added, trusted()).integrity.problems).toEqual(['The package shows a deployment comparison that the timeline does not record']);
  });
});

describe('an installation with no reader', () => {
  it('records that the deployment was not checked', async () => {
    const bare = await startHarness('healthy');
    try {
      const [target] = findTargets('tenant-a', 'billing-api', 'staging');
      upsertTarget({ ...target!, allowedArtifacts: target!.allowedArtifacts.map((a) => (a.version === ARTIFACTS.next.version ? { ...a, commit: COMMIT.next } : a)), sourceRepository: REPOSITORY }, bare.clock.now.toISOString());
      const { operation } = await bare.request({ deploymentId: 42 });
      await bare.service.decide(BOB, operation.operationId, { decision: 'approved', planDigest: operation.planDigest });
      const done = await bare.service.execute(ALICE, operation.operationId);
      expect([done.state, done.deploymentCheck]).toEqual(['verified', { outcome: 'not_checked', reason: 'reader_not_configured' }]);
    } finally {
      await bare.close();
    }
  });
});

describe('a release that is not healthy', () => {
  it('is recovered as before, and the deployment is not read', async () => {
    let calls = 0;
    const sick = await startHarness('unhealthy', { readDeployment: async () => { calls += 1; return deployment(COMMIT.next); } });
    try {
      const [target] = findTargets('tenant-a', 'billing-api', 'staging');
      upsertTarget({ ...target!, allowedArtifacts: target!.allowedArtifacts.map((a) => (a.version === ARTIFACTS.next.version ? { ...a, commit: COMMIT.next } : a)), sourceRepository: REPOSITORY }, sick.clock.now.toISOString());
      const { operation } = await sick.request({ deploymentId: 42 });
      await sick.service.decide(BOB, operation.operationId, { decision: 'approved', planDigest: operation.planDigest });
      const done = await sick.service.execute(ALICE, operation.operationId);
      expect(done.state).not.toBe('verified');
      expect([calls, done.deploymentCheck]).toEqual([0, null]);
    } finally {
      await sick.close();
    }
  });
});

// Kept beside the service tests so a change to the comparison's own rule shows here too.
it('the comparison itself never reports a match for a commit it could not read', () => {
  expect(checkDeployment(COMMIT.next, 42, { id: 42, sha: 'not-a-commit' }, [])).toEqual({ outcome: 'not_checked', reason: 'deployment_unreadable' });
});
