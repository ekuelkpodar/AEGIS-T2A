/**
 * The offline verifier for a release evidence package: what it catches, and
 * what it says it cannot establish.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getKeystore } from '../../src/core/crypto.js';
import { Keystore } from '../../src/core/keystore.js';
import {
  evidenceDigest, exportReleaseEvidence, verifyReleaseEvidence, type ReleaseEvidencePackage,
} from '../../src/release/index.js';
import { findTargets, upsertTarget } from '../../src/release/store.js';
import { ARTIFACTS } from '../helpers/release-fixture.js';
import { ALICE, BOB, startHarness, type Harness } from '../helpers/release-harness.js';

let h: Harness;
let pkg: ReleaseEvidencePackage;
const trusted = () => getKeystore().verificationKeys();
const copy = (p: ReleaseEvidencePackage): ReleaseEvidencePackage => JSON.parse(JSON.stringify(p));

beforeEach(async () => {
  h = await startHarness('healthy');
  const { operation } = await h.request();
  await h.service.decide(BOB, operation.operationId, { decision: 'approved', planDigest: operation.planDigest });
  await h.service.execute(ALICE, operation.operationId);
  pkg = exportReleaseEvidence('tenant-a', operation.operationId, h.clock.now.toISOString())!;
});
afterEach(async () => {
  await h.close();
});

describe('verifyReleaseEvidence', () => {
  it('survives a JSON round trip and has a stable digest', () => {
    expect(verifyReleaseEvidence(copy(pkg), trusted()).ok).toBe(true);
    expect(evidenceDigest(copy(pkg))).toBe(evidenceDigest(pkg));
  });

  it('detects an edited record', () => {
    const edited = copy(pkg);
    edited.timeline[5]!.payload['reason'] = 'edited afterwards';
    const result = verifyReleaseEvidence(edited, trusted());
    expect(result.ok).toBe(false);
    expect(result.integrity.problems).toContain('record 6: content does not match its hash');
  });

  it('detects a record whose hash was recomputed after editing (signature no longer matches)', () => {
    const edited = copy(pkg);
    const last = edited.timeline[edited.timeline.length - 1]!;
    last.actor = { id: 'someone-else', type: 'system' };
    // An attacker without the signing key can fix hashes but not signatures; emulate by swapping in another record's hash.
    last.recordHash = edited.timeline[0]!.recordHash;
    const result = verifyReleaseEvidence(edited, trusted());
    expect(result.ok).toBe(false);
  });

  it('detects a removed, reordered or duplicated record', () => {
    const removed = copy(pkg);
    removed.timeline.splice(4, 1);
    expect(verifyReleaseEvidence(removed, trusted()).integrity.problems.join('\n')).toMatch(/record 6: expected sequence number 5/);

    const reordered = copy(pkg);
    [reordered.timeline[2], reordered.timeline[3]] = [reordered.timeline[3]!, reordered.timeline[2]!];
    expect(verifyReleaseEvidence(reordered, trusted()).integrity.ok).toBe(false);

    const duplicated = copy(pkg);
    duplicated.timeline.splice(3, 0, duplicated.timeline[3]!);
    expect(verifyReleaseEvidence(duplicated, trusted()).integrity.ok).toBe(false);
  });

  it('detects a changed plan, a swapped approval and a truncated head it has a count for', () => {
    const plan = copy(pkg);
    plan.plan.artifact.version = '9.9.9';
    expect(verifyReleaseEvidence(plan, trusted()).integrity.problems).toContain('The plan does not match the plan digest');

    const approval = copy(pkg);
    approval.approval!.reviewerId = 'alice';
    const swapped = verifyReleaseEvidence(approval, trusted());
    expect(swapped.integrity.problems).toContain('The approval was given by the requester');
    expect(swapped.signatures.problems).toContain('approval: signature does not verify');

    const truncated = copy(pkg);
    truncated.timeline.pop();
    expect(verifyReleaseEvidence(truncated, trusted()).integrity.problems).toContain('The record count does not match the timeline');
  });

  it('carries the source commit the registry recorded for the artifact, under the plan digest and the approval', async () => {
    // The package made before any commit was recorded has none.
    expect(pkg.plan).not.toHaveProperty('sourceCommit');

    const commit = 'a84d88e7554fc1fa21bcbc4efae3c782a70d2b9d';
    const [target] = findTargets('tenant-a', 'billing-api', 'staging');
    upsertTarget({ ...target!, allowedArtifacts: target!.allowedArtifacts.map((a) => (a.version === ARTIFACTS.current.version ? { ...a, commit } : a)) }, h.clock.now.toISOString());
    // The first release put 1.5.0 in place; this one goes back to the artifact that now has a commit.
    const { operation } = await h.request({ artifact: ARTIFACTS.current });
    await h.service.decide(BOB, operation.operationId, { decision: 'approved', planDigest: operation.planDigest });
    expect(await h.service.execute(ALICE, operation.operationId)).toMatchObject({ state: 'verified' });

    const withCommit = exportReleaseEvidence('tenant-a', operation.operationId, h.clock.now.toISOString())!;
    expect(withCommit.plan.sourceCommit).toBe(commit);
    expect(withCommit.approval!.planDigest).toBe(operation.planDigest);
    const report = verifyReleaseEvidence(copy(withCommit), trusted());
    expect([report.integrity.problems, report.signatures.problems]).toEqual([[], []]);

    // Another commit, or none, in the exported plan no longer matches what was approved.
    const other = copy(withCommit);
    other.plan.sourceCommit = '0'.repeat(40);
    expect(verifyReleaseEvidence(other, trusted()).integrity.problems).toContain('The plan does not match the plan digest');
    const none = copy(withCommit);
    delete none.plan.sourceCommit;
    expect(verifyReleaseEvidence(none, trusted()).integrity.problems).toContain('The plan does not match the plan digest');
  });

  it('states that truncation with a rewritten count is not detectable here', () => {
    const truncated = copy(pkg);
    truncated.timeline.pop();
    truncated.chain.records = truncated.timeline.length;
    truncated.chain.headHash = truncated.timeline[truncated.timeline.length - 1]!.recordHash;
    const result = verifyReleaseEvidence(truncated, trusted());
    // Known limit, reported rather than hidden: integrity and signatures hold, completeness is not claimed.
    expect(result).toMatchObject({ integrity: { ok: true }, completeness: 'not_established' });
  });

  it('refuses signatures from a key that is not trusted, even if the package carries it', () => {
    const other = Keystore.ephemeral('ed25519').verificationKeys();
    const result = verifyReleaseEvidence(pkg, other);
    expect(result).toMatchObject({ ok: false, signatures: { status: 'failed', verified: 0, unknownKey: pkg.timeline.length + 1 } });
  });

  it('flags a package that shows a provider write without an approval or an earlier intent', () => {
    const noIntent = copy(pkg);
    noIntent.timeline = noIntent.timeline.filter((e) => e.type !== 'dispatch_intent');
    expect(verifyReleaseEvidence(noIntent, trusted()).integrity.problems).toContain('A provider write is recorded without an earlier dispatch intent');
    const simulated = copy(pkg);
    simulated.summary.mode = 'simulated';
    expect(verifyReleaseEvidence(simulated, trusted()).integrity.problems).toContain('A simulated operation records a provider write');
  });
});
