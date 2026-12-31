/**
 * Enterprise M1 acceptance: one governed release, end to end, against the
 * local release-service fixture (real HTTP, real provider state changes;
 * local integration, not a sandbox). Each scenario checks the provider's own
 * write count and final state, not just the workflow's status.
 *
 * Policy decisions are fed by a stub that answers as aegis.release does for
 * an in-scope request; the rules themselves are tested in release_test.rego,
 * and tests/e2e/governed-release.test.ts runs the same path with real OPA.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { getMetricsRegistry } from '../../src/observability/metrics.js';
import { exportReleaseEvidence, setPrincipalStatus, verifyReleaseEvidence } from '../../src/release/index.js';
import { getKeystore } from '../../src/core/crypto.js';
import { ARTIFACTS } from '../helpers/release-fixture.js';
import { ALICE, ALICE_AS_APPROVER, BOB, deny, startHarness, type Harness } from '../helpers/release-harness.js';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const provider = (x: Harness) => ({ ...x.running.fixture.stats(), ...x.running.fixture.snapshot('billing-api') });
const approve = (x: Harness, operationId: string, planDigest: string) =>
  x.service.decide(BOB, operationId, { decision: 'approved', planDigest, reason: 'Reviewed the diff' });
const types = (x: Harness, operationId: string) =>
  exportReleaseEvidence('tenant-a', operationId, x.clock.now.toISOString())!.timeline.map((e) => e.type);

describe('M1 acceptance scenarios', () => {
  it('healthy: exactly one applied change, the expected version, healthy, verified', async () => {
    h = await startHarness('healthy');
    const { operation, created } = await h.request();
    expect(created).toBe(true);
    expect(operation.state).toBe('pending_review');
    expect(operation.planDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(operation.diff).toContain('Change version: 1.4.2 -> 1.5.0');
    expect(operation.simulation.providerWrites).toBe(0);
    expect(provider(h).appliedChanges).toBe(0); // planning and simulating wrote nothing

    const approved = await approve(h, operation.operationId, operation.planDigest);
    expect(approved.state).toBe('approved');
    expect(approved.approval).toMatchObject({ reviewerId: 'bob', requesterId: 'alice', planDigest: operation.planDigest, decision: 'approved' });
    expect(provider(h).appliedChanges).toBe(0); // approval wrote nothing

    const done = await h.service.execute(ALICE, operation.operationId);
    expect(done.state).toBe('verified');
    expect(done.receipt).toMatchObject({ kind: 'deploy', previousVersion: '1.4.2', resultingRevision: 2, source: 'response', replayed: false });
    expect(done.verification).toMatchObject({ result: 'verified', observedVersion: '1.5.0', observedHealth: 'healthy', observedRevision: 2 });

    // The provider's own view, independent of the workflow status.
    expect(provider(h)).toMatchObject({ appliedChanges: 1, writeRequests: 1, version: '1.5.0', revision: 2, health: 'healthy' });
    expect(h.running.fixture.operations().map((o) => o.operationId)).toEqual([`aegis-${operation.operationId}-deploy`]);

    // Executing again is the same logical operation: no second effect.
    const again = await h.service.execute(ALICE, operation.operationId);
    expect(again.state).toBe('verified');
    expect(provider(h)).toMatchObject({ appliedChanges: 1, writeRequests: 1 });

    // Intent is recorded before the write, and the outcome is counted once.
    const timeline = types(h, operation.operationId);
    expect(timeline).toEqual([
      'release_requested', 'plan_built', 'policy_evaluated', 'simulation_completed', 'review_requested',
      'approval_granted', 'pre_dispatch_checks_passed', 'dispatch_intent', 'provider_accepted', 'verification_passed',
    ]);
    expect(h.service.outcomes(ALICE)).toMatchObject({ liveOperations: 1, verifiedLiveOutcomes: 1, countedOutcomes: 1, unknownOutcomes: 0 });
  });

  it('denied: policy refuses, nothing can be approved or executed, zero provider writes', async () => {
    h = await startHarness('healthy');
    h.policy.decide = () => deny('release-deny-agent-out-of-scope', 'The agent holds no scope for this action');
    const { operation } = await h.request();
    expect(operation).toMatchObject({ state: 'denied', reasonCode: 'policy_denied' });
    expect(operation.reasonDetail).toContain('release-deny-agent-out-of-scope');

    await expect(approve(h, operation.operationId, operation.planDigest)).rejects.toMatchObject({ code: 'invalid_state' });
    // The try is written on the operation.
    expect(types(h, operation.operationId).filter((t) => t === 'approval_refused')).toHaveLength(1);
    const executed = await h.service.execute(ALICE, operation.operationId);
    expect(executed.state).toBe('denied');
    expect(provider(h)).toMatchObject({ appliedChanges: 0, writeRequests: 0, version: '1.4.2', revision: 1 });
    expect(types(h, operation.operationId)).toContain('request_denied');
    expect(h.service.outcomes(ALICE)).toMatchObject({ verifiedLiveOutcomes: 0 });
  });

  it('denied by a reviewer: rejected, zero provider writes', async () => {
    h = await startHarness('healthy');
    const { operation } = await h.request();
    const rejected = await h.service.decide(BOB, operation.operationId, { decision: 'rejected', planDigest: operation.planDigest, reason: 'Wrong week' });
    expect(rejected).toMatchObject({ state: 'denied', reasonCode: 'rejected_by_reviewer', reasonDetail: 'Wrong week' });
    expect((await h.service.execute(ALICE, operation.operationId)).state).toBe('denied');
    expect(provider(h)).toMatchObject({ appliedChanges: 0, writeRequests: 0, version: '1.4.2' });
  });

  it('expired: an approval past its expiry is refused before dispatch, zero provider writes', async () => {
    h = await startHarness('healthy', { approvalTtlMs: 60_000 });
    const { operation } = await h.request();
    const approved = await approve(h, operation.operationId, operation.planDigest);
    expect(approved.approval!.expiresAt).toBe('2026-12-22T10:01:00.000Z');

    h.clock.now = new Date('2026-12-22T10:01:00.000Z'); // exactly at expiry
    const result = await h.service.execute(ALICE, operation.operationId);
    expect(result).toMatchObject({ state: 'denied', reasonCode: 'approval_expired' });
    expect(provider(h)).toMatchObject({ appliedChanges: 0, writeRequests: 0, version: '1.4.2', revision: 1 });
    expect(types(h, operation.operationId).slice(-1)).toEqual(['dispatch_blocked']);
  });

  it('expired: a plan past its expiry cannot be approved', async () => {
    h = await startHarness('healthy', { planTtlMs: 60_000 });
    const { operation } = await h.request();
    h.clock.now = new Date('2026-12-22T10:02:00.000Z');
    await expect(approve(h, operation.operationId, operation.planDigest)).rejects.toMatchObject({ code: 'plan_expired' });
    expect(h.service.get(ALICE, operation.operationId)).toMatchObject({ state: 'denied', reasonCode: 'plan_expired' });
    expect(provider(h).writeRequests).toBe(0);
  });

  it('self-review rejected: the requester cannot approve their own plan, even holding the approver role', async () => {
    h = await startHarness('healthy');
    const { operation } = await h.request();
    await expect(
      h.service.decide(ALICE_AS_APPROVER, operation.operationId, { decision: 'approved', planDigest: operation.planDigest }),
    ).rejects.toMatchObject({ code: 'self_review', httpStatus: 403 });
    expect(h.service.get(ALICE, operation.operationId).state).toBe('pending_review');
    await expect(h.service.execute(ALICE, operation.operationId)).rejects.toMatchObject({ code: 'approval_required' });
    expect(provider(h)).toMatchObject({ appliedChanges: 0, writeRequests: 0 });
    expect(types(h, operation.operationId)).toContain('approval_refused');

    // A separate reviewer can still decide afterwards.
    expect((await approve(h, operation.operationId, operation.planDigest)).state).toBe('approved');
  });

  it('timeout after accept: outcome unknown, reconciled with the provider, one logical effect', async () => {
    h = await startHarness('timeout-after-accept');
    const { operation } = await h.request();
    await approve(h, operation.operationId, operation.planDigest);

    const done = await h.service.execute(ALICE, operation.operationId);
    expect(done.state).toBe('verified');
    expect(done.receipt).toMatchObject({ source: 'reconciliation', resultingRevision: 2 });
    expect(done.verification).toMatchObject({ result: 'verified', observedVersion: '1.5.0' });

    // One write request reached the provider and one change was applied; nothing was retried.
    expect(provider(h)).toMatchObject({ appliedChanges: 1, writeRequests: 1, replayedWrites: 0, version: '1.5.0', revision: 2, health: 'healthy' });
    const timeline = types(h, operation.operationId);
    expect(timeline.slice(timeline.indexOf('dispatch_intent'))).toEqual([
      'dispatch_intent', 'outcome_unknown', 'reconciliation_started', 'reconciled_applied', 'verification_passed',
    ]);
    expect(h.service.outcomes(ALICE)).toMatchObject({ verifiedLiveOutcomes: 1, countedOutcomes: 1, unknownOutcomes: 0 });
  });

  it('failed health: the previous release is restored and verified; recovered, not completed', async () => {
    h = await startHarness('unhealthy');
    const { operation } = await h.request();
    await approve(h, operation.operationId, operation.planDigest);

    const done = await h.service.execute(ALICE, operation.operationId);
    expect(done.state).toBe('recovered');
    expect(done.verification).toMatchObject({ result: 'unhealthy', observedVersion: '1.5.0', observedHealth: 'unhealthy' });
    expect(done.recovery).toMatchObject({ result: 'recovered', restoredVersion: '1.4.2' });
    expect(done.recovery!.verification).toMatchObject({ result: 'verified', observedVersion: '1.4.2', observedHealth: 'healthy', observedRevision: 3 });

    // Provider: two applied changes (deploy, then restore), back on the previous version and healthy.
    expect(provider(h)).toMatchObject({ appliedChanges: 2, writeRequests: 2, version: '1.4.2', digest: ARTIFACTS.current.digest, revision: 3, health: 'healthy' });
    expect(h.running.fixture.operations().map((o) => [o.kind, o.artifact.version])).toEqual([['deploy', '1.5.0'], ['restore', '1.4.2']]);

    const timeline = types(h, operation.operationId);
    expect(timeline.slice(timeline.indexOf('provider_accepted'))).toEqual([
      'provider_accepted', 'verification_failed', 'recovery_intent', 'recovery_accepted', 'recovery_verified',
    ]);
    // Recovered is its own outcome: it is not a verified release.
    expect(h.service.outcomes(ALICE)).toMatchObject({ verifiedLiveOutcomes: 0, recoveredLiveOutcomes: 1, countedOutcomes: 1 });
  });

  it('a simulated run writes nothing and can never become a live outcome', async () => {
    h = await startHarness('healthy');
    const { operation } = await h.request({ mode: 'simulated' });
    expect(operation).toMatchObject({ state: 'simulated', mode: 'simulated' });
    expect(operation.simulation).toMatchObject({ providerWrites: 0, observed: { version: '1.4.2', health: 'healthy' } });
    expect(operation.simulation.dependencies.map((d) => [d.service, d.freshness])).toEqual([
      ['ledger-api', 'fresh'], ['invoice-worker', 'stale'], ['tax-rates', 'unknown'],
    ]);
    expect(operation.simulation.unknowns.join(' | ')).toMatch(/tax-rates.*never been observed/);
    expect(operation.simulation.recoveryFeasibility.feasible).toBe(true);
    expect(operation.simulation.reviewRequired).toMatchObject({ required: true, ruleId: 'release-require-independent-approval' });

    await expect(approve(h, operation.operationId, operation.planDigest)).rejects.toMatchObject({ code: 'simulation_only' });
    expect(types(h, operation.operationId).filter((t) => t === 'approval_refused')).toHaveLength(1);
    await expect(h.service.execute(ALICE, operation.operationId)).rejects.toMatchObject({ code: 'simulation_only' });
    expect(types(h, operation.operationId).filter((t) => t === 'execution_refused')).toHaveLength(1);
    expect(provider(h)).toMatchObject({ appliedChanges: 0, writeRequests: 0, version: '1.4.2', revision: 1 });
    expect(h.service.outcomes(ALICE)).toMatchObject({ simulatedOperations: 1, liveOperations: 0, verifiedLiveOutcomes: 0, countedOutcomes: 0 });
  });
});

describe('M1 evidence for the healthy release', () => {
  it('exports a redacted timeline, receipt and verification that verify offline against trusted keys', async () => {
    h = await startHarness('healthy');
    const { operation } = await h.request({ note: 'ticket REL-42, password=CANARY-note-secret-7f3a' });
    await h.service.decide(BOB, operation.operationId, {
      decision: 'approved', planDigest: operation.planDigest, reason: 'ok, token: CANARY-reason-secret-91bd',
    });
    await h.service.execute(ALICE, operation.operationId);

    const pkg = exportReleaseEvidence('tenant-a', operation.operationId, h.clock.now.toISOString())!;
    expect(pkg.summary).toMatchObject({ state: 'verified', requesterId: 'alice', reviewerId: 'bob', connectorMaturity: 'local_integration_tested' });
    expect(pkg.summary.providerWrites).toEqual([{ kind: 'deploy', providerKey: `aegis-${operation.operationId}-deploy`, status: 'accepted' }]);
    expect(pkg.receipt).toMatchObject({ resultingRevision: 2 });
    expect(pkg.verification).toMatchObject({ result: 'verified' });

    // No secret reaches the package: not the provider credential, not canaries typed into free text, no private key.
    const text = JSON.stringify(pkg);
    for (const canary of ['CANARY-note-secret-7f3a', 'CANARY-reason-secret-91bd', h.running.token]) {
      expect(text.includes(canary)).toBe(false);
    }
    expect(text).not.toMatch(/PRIVATE KEY/);
    expect(pkg.publicKeys.every((k) => k.public_key_pem.includes('BEGIN PUBLIC KEY'))).toBe(true);

    const trusted = getKeystore().verificationKeys();
    expect(verifyReleaseEvidence(pkg, trusted)).toMatchObject({
      ok: true, integrity: { ok: true, problems: [] }, completeness: 'not_established',
      signatures: { status: 'verified_with_trusted_keys', verified: pkg.timeline.length + 1, failed: 0, unknownKey: 0 },
    });
    // Keys found only inside the package establish nothing.
    expect(verifyReleaseEvidence(pkg)).toMatchObject({ ok: false, integrity: { ok: true }, signatures: { status: 'not_verified_no_trusted_keys' } });
  });
});

describe('M1 outcome metrics', () => {
  it('counts each operation once, however often it is executed or read', async () => {
    h = await startHarness('healthy');
    const before = getMetricsRegistry().snapshot().find((m) => m.name === 'aegis_release_outcomes_verified_total')?.value ?? 0;
    const { operation } = await h.request();
    await approve(h, operation.operationId, operation.planDigest);
    await Promise.all([h.service.execute(ALICE, operation.operationId), h.service.execute(ALICE, operation.operationId)]);
    await h.service.execute(ALICE, operation.operationId);
    await h.service.reconcile(ALICE, operation.operationId);
    const after = getMetricsRegistry().snapshot().find((m) => m.name === 'aegis_release_outcomes_verified_total')?.value ?? 0;
    expect(after - before).toBe(1);
    expect(h.service.outcomes(ALICE).countedOutcomes).toBe(1);
    expect(provider(h)).toMatchObject({ appliedChanges: 1, version: '1.5.0' });
  });

  it('suspending the agent after approval blocks the dispatch', async () => {
    h = await startHarness('healthy');
    const { operation } = await h.request();
    await approve(h, operation.operationId, operation.planDigest);
    expect(setPrincipalStatus('tenant-a', 'release-agent', 'suspended', h.clock.now.toISOString())).toBe(true);
    expect(await h.service.execute(ALICE, operation.operationId)).toMatchObject({ state: 'denied', reasonCode: 'principal_inactive' });
    expect(provider(h)).toMatchObject({ appliedChanges: 0, writeRequests: 0 });
  });
});
