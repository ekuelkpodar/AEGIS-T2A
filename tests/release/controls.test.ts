/**
 * Enterprise M1 controls: who may act, what an approval is bound to, what is
 * rechecked before a write, and what happens when the outcome is not known.
 * Every refusal is checked against the provider's own write count.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execute as sql } from '../../src/core/database.js';
import {
  ReleaseAdapterError, exportReleaseEvidence, setPrincipalStatus, upsertPrincipal, upsertTarget, findTargets,
  RELEASE_ADAPTER_ID, RELEASE_ADAPTER_VERSION, type ReleaseAdapter,
} from '../../src/release/index.js';
import { listEvents } from '../../src/release/store.js';
import { ARTIFACTS } from '../helpers/release-fixture.js';
import {
  ALICE, BOB, MALLORY, NOBODY, PDP_DOWN, POLICY_REVISION, deny, releasePolicy, startHarness, type Harness,
} from '../helpers/release-harness.js';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const provider = (x: Harness) => ({ ...x.running.fixture.stats(), ...x.running.fixture.snapshot('billing-api') });
const code = (p: Promise<unknown>): Promise<string> => p.then(() => 'no error', (e) => e.code ?? `other: ${e}`);
const approve = (x: Harness, id: string, planDigest: string) => x.service.decide(BOB, id, { decision: 'approved', planDigest });
const lastEvent = (x: Harness, id: string) => exportReleaseEvidence('tenant-a', id, x.clock.now.toISOString())!.timeline.slice(-1)[0]!;
const NOW = '2026-12-22T10:00:00.000Z';

async function approved(x: Harness) {
  const { operation } = await x.request();
  await approve(x, operation.operationId, operation.planDigest);
  return operation;
}

/** The real adapter with some calls replaced. */
function wrap(x: Harness, overrides: Partial<ReleaseAdapter>): ReleaseAdapter {
  const real = x.adapter.current;
  const wrapped: ReleaseAdapter = {
    id: real.id, version: real.version,
    readRelease: (s) => real.readRelease(s),
    readHealth: (s) => real.readHealth(s),
    getOperation: (s, k) => real.getOperation(s, k),
    apply: (s, k, r) => real.apply(s, k, r),
    ...overrides,
  };
  x.adapter.current = wrapped;
  return real;
}

describe('identity, scope and tenant come from server state', () => {
  it('refuses callers who are unregistered, suspended or lack the role', async () => {
    h = await startHarness();
    expect(await code(h.request({}, NOBODY))).toBe('unknown_principal'); // every role in the token, no registration
    expect(await code(h.request({}, BOB))).toBe('forbidden'); // approver, not operator
    setPrincipalStatus('tenant-a', 'alice', 'suspended', NOW);
    expect(await code(h.request())).toBe('forbidden');
    expect(provider(h).writeRequests).toBe(0);
  });

  it('rejects unknown, out-of-scope and ambiguous targets and unknown agents', async () => {
    h = await startHarness();
    expect(await code(h.request({ service: 'ledger-api' }))).toBe('unknown_target');
    expect(await code(h.request({ environment: 'production' }))).toBe('unknown_target');
    expect(await code(h.request({ project: 'other-project' }))).toBe('unknown_target');
    expect(await code(h.request({ agentId: 'no-such-agent' }))).toBe('unknown_agent');
    expect(await code(h.request({ agentId: 'release-agent-b' }))).toBe('unknown_agent'); // another tenant's agent
    expect(await code(h.request({ agentId: 'bob' }))).toBe('unknown_agent'); // a user is not an agent

    upsertTarget({ ...findTargets('tenant-a', 'billing-api', 'staging')[0]!, project: 'payments-eu' }, NOW);
    expect(await code(h.request())).toBe('ambiguous_target');
    expect((await h.request({ project: 'payments' })).operation.plan.project).toBe('payments');
  });

  it('ignores tenant, requester or approver fields in the request body', async () => {
    h = await startHarness();
    for (const extra of [{ tenantId: 'tenant-b' }, { requesterId: 'bob' }, { approverId: 'alice' }, { skipApproval: true }]) {
      await expect(h.request(extra as never)).rejects.toThrow(/Unrecognized key/);
    }
  });

  it('denies a request when the agent is suspended, undelegated or the artifact is not allowlisted', async () => {
    h = await startHarness();
    expect((await h.request({ artifact: ARTIFACTS.unlisted })).operation).toMatchObject({ state: 'denied', reasonCode: 'artifact_not_allowed' });
    upsertPrincipal({ principalId: 'release-agent', tenantId: 'tenant-a', kind: 'agent', status: 'active', displayName: null, scopes: ['release:deploy:billing-api:staging'], delegators: ['someone-else'], synthetic: true }, NOW);
    expect((await h.request()).operation).toMatchObject({ state: 'denied', reasonCode: 'delegation_missing' });
    setPrincipalStatus('tenant-a', 'release-agent', 'suspended', NOW);
    expect((await h.request()).operation).toMatchObject({ state: 'denied', reasonCode: 'principal_inactive' });
    expect(provider(h).writeRequests).toBe(0);
  });

  it('keeps two tenants with the same service name apart', async () => {
    h = await startHarness();
    const key = 'shared-idempotency-key-1';
    const a = (await h.request({ idempotencyKey: key })).operation;
    const b = (await h.request({ idempotencyKey: key, agentId: 'release-agent-b' }, MALLORY)).operation;
    expect(a.operationId).not.toBe(b.operationId);
    expect([a.tenantId, b.tenantId]).toEqual(['tenant-a', 'tenant-b']);

    // Tenant B cannot read, list, decide, execute or reconcile tenant A's operation, and learns nothing about it.
    expect(() => h.service.get(MALLORY, a.operationId)).toThrow(/Operation not found/);
    expect(h.service.list(MALLORY).map((o) => o.operationId)).toEqual([b.operationId]);
    expect(h.service.list(ALICE).map((o) => o.operationId)).toEqual([a.operationId]);
    expect(await code(h.service.decide(MALLORY, a.operationId, { decision: 'approved', planDigest: a.planDigest }))).toBe('not_found');
    expect(await code(h.service.execute(MALLORY, a.operationId))).toBe('not_found');
    expect(await code(h.service.reconcile(MALLORY, a.operationId))).toBe('not_found');
    expect(exportReleaseEvidence('tenant-b', a.operationId, NOW)).toBeNull();
    expect(h.service.outcomes(MALLORY)).toMatchObject({ tenantId: 'tenant-b', liveOperations: 1 });
    expect(h.service.outcomes(ALICE)).toMatchObject({ tenantId: 'tenant-a', liveOperations: 1 });
    expect(h.service.get(ALICE, a.operationId).state).toBe('pending_review');
  });
});

describe('idempotent requests', () => {
  it('returns the same operation for the same key and request, and rejects a different request', async () => {
    h = await startHarness();
    const idempotencyKey = 'release-billing-1.5.0-attempt-1';
    const first = await h.request({ idempotencyKey });
    const second = await h.request({ idempotencyKey });
    expect(second).toMatchObject({ created: false, operation: { operationId: first.operation.operationId, planDigest: first.operation.planDigest } });
    expect(h.service.list(ALICE)).toHaveLength(1);
    expect(await code(h.request({ idempotencyKey, artifact: ARTIFACTS.hotfix }))).toBe('idempotency_conflict');
    expect(await code(h.request({ idempotencyKey, authorizeRecovery: false }))).toBe('idempotency_conflict');
  });

  it('concurrent identical requests create one operation', async () => {
    h = await startHarness();
    const idempotencyKey = 'release-billing-concurrent-1';
    const results = await Promise.all([1, 2, 3, 4].map(() => h.request({ idempotencyKey })));
    expect(new Set(results.map((r) => r.operation.operationId)).size).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(h.service.list(ALICE)).toHaveLength(1);
  });
});

describe('an approval is bound to one plan', () => {
  it('rejects a decision that names another digest', async () => {
    h = await startHarness();
    const { operation } = await h.request();
    const other = (await h.request({ artifact: ARTIFACTS.hotfix })).operation;
    expect(await code(approve(h, operation.operationId, other.planDigest))).toBe('digest_mismatch');
    expect(await code(approve(h, operation.operationId, 'sha256:' + '0'.repeat(64)))).toBe('digest_mismatch');
    expect(h.service.get(ALICE, operation.operationId).state).toBe('pending_review');
  });

  it('takes one decision per operation: a second or replayed one is refused', async () => {
    h = await startHarness();
    const { operation } = await h.request();
    await approve(h, operation.operationId, operation.planDigest);
    expect(await code(approve(h, operation.operationId, operation.planDigest))).toBe('already_decided');
    expect(await code(h.service.decide(BOB, operation.operationId, { decision: 'rejected', planDigest: operation.planDigest }))).toBe('already_decided');

    const rejected = (await h.request()).operation;
    await h.service.decide(BOB, rejected.operationId, { decision: 'rejected', planDigest: rejected.planDigest });
    expect(await code(approve(h, rejected.operationId, rejected.planDigest))).toBe('already_decided');
    // Each try that was not taken is written on the operation, with who tried and why it was not taken.
    const refusals = (operationId: string) => listEvents('tenant-a', operationId).filter((e) => e.type === 'approval_refused').map((e) => [e.actor.id, e.payload]);
    expect(refusals(operation.operationId)).toEqual([
      [BOB.sub, { reasonCode: 'already_decided', decision: 'approved', state: 'approved' }],
      [BOB.sub, { reasonCode: 'already_decided', decision: 'rejected', state: 'approved' }],
    ]);
    expect(refusals(rejected.operationId)).toEqual([[BOB.sub, { reasonCode: 'already_decided', decision: 'approved', state: 'denied' }]]);
    expect((await h.service.execute(ALICE, rejected.operationId)).state).toBe('denied');
  });

  it('two reviewers deciding at once: exactly one decision is stored', async () => {
    h = await startHarness();
    upsertPrincipal({ principalId: 'carol', tenantId: 'tenant-a', kind: 'user', status: 'active', displayName: null, scopes: [], delegators: [], synthetic: true }, NOW);
    const { operation } = await h.request();
    const results = await Promise.allSettled([
      approve(h, operation.operationId, operation.planDigest),
      h.service.decide({ sub: 'carol', roles: ['approver'] }, operation.operationId, { decision: 'rejected', planDigest: operation.planDigest }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
  });

  it('stored approvals and timeline records cannot be changed or deleted', async () => {
    h = await startHarness();
    const operation = await approved(h);
    expect(() => sql("UPDATE operation_approvals SET reviewer_id = 'alice' WHERE operation_id = ?", [operation.operationId])).toThrow(/immutable/);
    expect(() => sql('DELETE FROM operation_approvals WHERE operation_id = ?', [operation.operationId])).toThrow(/immutable/);
    expect(() => sql("UPDATE operation_events SET payload = '{}' WHERE operation_id = ?", [operation.operationId])).toThrow(/append-only/);
    expect(() => sql('DELETE FROM operation_events WHERE operation_id = ?', [operation.operationId])).toThrow(/append-only/);
  });

  it('an approval moved onto a changed plan is refused at dispatch', async () => {
    h = await startHarness();
    const operation = await approved(h);
    // Someone edits the stored plan to deploy a different artifact after review.
    const tampered = { ...operation.plan, artifact: ARTIFACTS.hotfix };
    sql('UPDATE governed_operations SET plan = ? WHERE operation_id = ?', [JSON.stringify(tampered), operation.operationId]);
    expect(await h.service.execute(ALICE, operation.operationId)).toMatchObject({ state: 'denied', reasonCode: 'approval_mismatch' });
    expect(provider(h)).toMatchObject({ appliedChanges: 0, writeRequests: 0, version: '1.4.2' });
  });

  it('only the requester may execute, and only after approval', async () => {
    h = await startHarness();
    upsertPrincipal({ principalId: 'dave', tenantId: 'tenant-a', kind: 'user', status: 'active', displayName: null, scopes: [], delegators: [], synthetic: true }, NOW);
    const { operation } = await h.request();
    expect(await code(h.service.execute(ALICE, operation.operationId))).toBe('approval_required');
    await approve(h, operation.operationId, operation.planDigest);
    expect(await code(h.service.execute({ sub: 'dave', roles: ['operator'] }, operation.operationId))).toBe('forbidden');
    expect(await code(h.service.execute({ sub: 'bob', roles: ['approver'] }, operation.operationId))).toBe('forbidden');
    expect(provider(h).writeRequests).toBe(0);
    // dave holds no role in the registry, so he is turned away for the role, before the operation is looked at:
    // that never tested the rule in this test's name. bob holds the operator role and is not the requester.
    const bobAsOperator = { sub: 'bob', roles: ['operator'] };
    await expect(h.service.execute(bobAsOperator, operation.operationId)).rejects.toMatchObject({ code: 'forbidden', message: 'Only the requester may execute this operation' });
    await expect(h.service.reconcile(bobAsOperator, operation.operationId)).rejects.toMatchObject({ code: 'forbidden', message: 'Only the requester or an administrator may reconcile this operation' });
    expect(provider(h).writeRequests).toBe(0);
    // Each refusal made once the operation is looked at is written on it with who asked; the role door leaves nothing.
    expect(listEvents('tenant-a', operation.operationId).filter((e) => e.type.endsWith('_refused')).map((e) => [e.type, e.actor, e.payload])).toEqual([
      ['execution_refused', { id: ALICE.sub, type: 'user' }, { reasonCode: 'approval_required', state: 'pending_review', providerWrites: 0 }],
      ['execution_refused', { id: 'bob', type: 'user' }, { reasonCode: 'not_requester', state: 'approved', providerWrites: 0 }],
      ['reconcile_refused', { id: 'bob', type: 'user' }, { reasonCode: 'not_requester_or_admin', state: 'approved' }],
    ]);
    // The operation is as it was: approved, and still the requester's to execute.
    expect(h.service.get(ALICE, operation.operationId).state).toBe('approved');
  });
});

describe('pre-dispatch recheck: a material change after approval stops the write', () => {
  it('stale version: someone else released after the plan was built', async () => {
    h = await startHarness('stale-version'); // the fixture releases 1.4.3 on the second read
    const operation = await approved(h);
    expect(operation.plan.preconditions).toMatchObject({ currentVersion: '1.4.2', currentRevision: 1 });
    const result = await h.service.execute(ALICE, operation.operationId);
    expect(result).toMatchObject({ state: 'denied', reasonCode: 'target_changed' });
    expect(result.reasonDetail).toMatch(/expected version 1\.4\.2 at revision 1; the service is at 1\.4\.3, revision 2/);
    // AEGIS wrote nothing; the only change is the other party's.
    expect(provider(h)).toMatchObject({ appliedChanges: 0, writeRequests: 0, outOfBandChanges: 1, version: '1.4.3' });
    expect(lastEvent(h, operation.operationId)).toMatchObject({ type: 'dispatch_blocked', payload: { reasonCode: 'target_changed', providerWrites: 0 } });
  });

  it('policy now denies: the approval does not override it', async () => {
    h = await startHarness();
    const operation = await approved(h);
    h.policy.decide = () => deny('release-deny-environment-not-enabled');
    expect(await h.service.execute(ALICE, operation.operationId)).toMatchObject({ state: 'denied', reasonCode: 'policy_denied' });
    expect(provider(h).writeRequests).toBe(0);
  });

  it('policy revision changed since review: a new review is needed', async () => {
    h = await startHarness();
    const operation = await approved(h);
    expect(operation.plan.policy).toEqual({ policyId: 'aegis.release', revision: POLICY_REVISION });
    h.policy.decide = (path, input) => ({ ...releasePolicy(path, input), result: { policy_revision: '2027-01-05.1' } });
    const result = await h.service.execute(ALICE, operation.operationId);
    expect(result).toMatchObject({ state: 'denied', reasonCode: 'policy_changed' });
    expect(provider(h).writeRequests).toBe(0);
  });

  it('policy unavailable: nothing is sent, the operation stays approved, and it runs once policy is back', async () => {
    h = await startHarness();
    const operation = await approved(h);
    h.policy.decide = () => PDP_DOWN;
    await expect(h.service.execute(ALICE, operation.operationId)).rejects.toMatchObject({ code: 'policy_unavailable', httpStatus: 503 });
    expect(h.service.get(ALICE, operation.operationId).state).toBe('approved');
    expect(provider(h)).toMatchObject({ appliedChanges: 0, writeRequests: 0 });
    expect(lastEvent(h, operation.operationId)).toMatchObject({ type: 'dispatch_deferred', payload: { reasonCode: 'policy_unavailable' } });

    h.policy.decide = releasePolicy;
    expect((await h.service.execute(ALICE, operation.operationId)).state).toBe('verified');
    expect(provider(h).appliedChanges).toBe(1);
  });

  it('policy unavailable at request: no plan is created at all', async () => {
    h = await startHarness();
    h.policy.decide = () => PDP_DOWN;
    expect(await code(h.request())).toBe('policy_unavailable');
    expect(h.service.list(ALICE)).toHaveLength(0);
    // A decision without a policy revision cannot pin a plan either.
    h.policy.decide = (path, input) => ({ ...releasePolicy(path, input), result: {} });
    expect(await code(h.request())).toBe('policy_unavailable');
    expect(h.service.list(ALICE)).toHaveLength(0);
  });

  it('adapter changed, artifact delisted, delegation revoked or reviewer suspended', async () => {
    const cases: [string, (x: Harness) => void][] = [
      ['adapter_changed', (x) => { const real = x.adapter.current; x.adapter.current = { ...wrapPlain(real), version: '2.0.0' }; }],
      ['adapter_changed', () => upsertTarget({ ...findTargets('tenant-a', 'billing-api', 'staging')[0]!, adapterVersion: '9.9.9' }, NOW)],
      ['artifact_not_allowed', () => upsertTarget({ ...findTargets('tenant-a', 'billing-api', 'staging')[0]!, allowedArtifacts: [ARTIFACTS.current] }, NOW)],
      ['delegation_missing', () => upsertPrincipal({ principalId: 'release-agent', tenantId: 'tenant-a', kind: 'agent', status: 'active', displayName: null, scopes: [], delegators: [], synthetic: true }, NOW)],
      ['principal_inactive', () => { setPrincipalStatus('tenant-a', 'bob', 'suspended', NOW); }],
    ];
    for (const [reason, change] of cases) {
      h = await startHarness();
      const operation = await approved(h);
      change(h);
      expect(await h.service.execute(ALICE, operation.operationId), reason).toMatchObject({ state: 'denied', reasonCode: reason });
      expect(provider(h), reason).toMatchObject({ appliedChanges: 0, writeRequests: 0, version: '1.4.2' });
      await h.close();
    }
    h = await startHarness();
    expect(RELEASE_ADAPTER_ID + '@' + RELEASE_ADAPTER_VERSION).toBe('release-service@1.0.0');
  });

  it('provider unreachable before dispatch: nothing is sent and the operation stays approved', async () => {
    h = await startHarness();
    const operation = await approved(h);
    h.running.fixture.setMode('unavailable');
    await expect(h.service.execute(ALICE, operation.operationId)).rejects.toMatchObject({ code: 'provider_unavailable' });
    expect(h.service.get(ALICE, operation.operationId).state).toBe('approved');
    expect(provider(h)).toMatchObject({ appliedChanges: 0, writeRequests: 0 });
    h.running.fixture.setMode('healthy');
    expect((await h.service.execute(ALICE, operation.operationId)).state).toBe('verified');
  });

  it('evidence cannot be recorded: the write is not sent', async () => {
    h = await startHarness();
    const operation = await approved(h);
    sql(`CREATE TRIGGER block_attempts BEFORE INSERT ON operation_attempts BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    await expect(h.service.execute(ALICE, operation.operationId)).rejects.toMatchObject({ code: 'evidence_unavailable' });
    expect(provider(h)).toMatchObject({ appliedChanges: 0, writeRequests: 0 });
    expect(h.service.get(ALICE, operation.operationId).state).toBe('approved'); // the claim rolled back with the failed insert
    sql('DROP TRIGGER block_attempts');
    expect((await h.service.execute(ALICE, operation.operationId)).state).toBe('verified');
    expect(provider(h).appliedChanges).toBe(1);
  });
});

function wrapPlain(real: ReleaseAdapter): ReleaseAdapter {
  return {
    id: real.id, version: real.version,
    readRelease: (s) => real.readRelease(s), readHealth: (s) => real.readHealth(s),
    getOperation: (s, k) => real.getOperation(s, k), apply: (s, k, r) => real.apply(s, k, r),
  };
}

describe('unknown outcomes are reconciled, never retried blindly', () => {
  it('write may have been applied and the provider cannot be asked: uncertain, visible, then reconciled to one effect', async () => {
    h = await startHarness('timeout-after-accept');
    const operation = await approved(h);
    const real = wrap(h, { getOperation: async () => { throw new ReleaseAdapterError('unavailable', 'The release service is unreachable'); } });

    const uncertain = await h.service.execute(ALICE, operation.operationId);
    expect(uncertain).toMatchObject({ state: 'uncertain', reasonCode: 'outcome_unknown' });
    expect(uncertain.nextSteps.join(' ')).toMatch(/Reconcile/);
    expect(h.service.list(ALICE, { states: ['uncertain'] }).map((o) => o.operationId)).toEqual([operation.operationId]);
    expect(h.service.outcomes(ALICE)).toMatchObject({ unknownOutcomes: 1, verifiedLiveOutcomes: 0, countedOutcomes: 0 });

    // Executing again asks the provider; it does not send the write again.
    expect((await h.service.execute(ALICE, operation.operationId)).state).toBe('uncertain');
    expect(provider(h)).toMatchObject({ appliedChanges: 1, writeRequests: 1 });

    h.adapter.current = real;
    const done = await h.service.reconcile(ALICE, operation.operationId);
    expect(done).toMatchObject({ state: 'verified', receipt: { source: 'reconciliation' } });
    expect(provider(h)).toMatchObject({ appliedChanges: 1, writeRequests: 1, replayedWrites: 0, version: '1.5.0' });
    expect(h.service.outcomes(ALICE)).toMatchObject({ unknownOutcomes: 0, verifiedLiveOutcomes: 1, countedOutcomes: 1 });
  });

  it('write was not applied: the provider says so, and a new attempt goes through every check again', async () => {
    h = await startHarness();
    const operation = await approved(h);
    let lost = true;
    const real = wrap(h, {
      apply: async (s, k, r) => {
        if (lost) throw new ReleaseAdapterError('unknown_outcome', 'The connection to the release service failed mid-request');
        return real.apply(s, k, r);
      },
    });
    const after = await h.service.execute(ALICE, operation.operationId);
    expect(after.state).toBe('approved'); // reconciled: the provider has no such operation
    expect(lastEvent(h, operation.operationId)).toMatchObject({ type: 'reconciled_not_applied', payload: { providerWrites: 0 } });
    expect(provider(h)).toMatchObject({ appliedChanges: 0, writeRequests: 0 });

    lost = false;
    const done = await h.service.execute(ALICE, operation.operationId);
    expect(done.state).toBe('verified');
    expect(provider(h)).toMatchObject({ appliedChanges: 1, writeRequests: 1, version: '1.5.0' });
    const checks = exportReleaseEvidence('tenant-a', operation.operationId, NOW)!.timeline.filter((e) => e.type === 'pre_dispatch_checks_passed');
    expect(checks).toHaveLength(2);
  });

  it('provider answers 503 to the write: unknown, reconciled as not applied once it is back', async () => {
    h = await startHarness();
    const operation = await approved(h);
    const real = wrap(h, {
      apply: async (s, k, r) => {
        h.running.fixture.setMode('unavailable');
        return real.apply(s, k, r);
      },
    });
    expect((await h.service.execute(ALICE, operation.operationId)).state).toBe('uncertain');
    expect(provider(h)).toMatchObject({ appliedChanges: 0, writeRequests: 1 });
    h.running.fixture.setMode('healthy');
    h.adapter.current = real;
    expect((await h.service.reconcile(ALICE, operation.operationId)).state).toBe('approved');
    expect((await h.service.execute(ALICE, operation.operationId)).state).toBe('verified');
    expect(provider(h)).toMatchObject({ appliedChanges: 1, version: '1.5.0', revision: 2 });
  });

  it('the provider refuses the write: failed, nothing applied', async () => {
    h = await startHarness();
    const operation = await approved(h);
    const real = wrap(h, {
      // Another release lands between the recheck and the write; the provider's revision guard refuses ours.
      apply: async (s, k, r) => {
        h.running.fixture.outOfBandRelease('billing-api', ARTIFACTS.hotfix);
        return real.apply(s, k, r);
      },
    });
    const result = await h.service.execute(ALICE, operation.operationId);
    expect(result).toMatchObject({ state: 'failed', reasonCode: 'target_changed' });
    expect(provider(h)).toMatchObject({ appliedChanges: 0, writeRequests: 1, rejectedWrites: 1, version: '1.4.3' });
    expect((await h.service.execute(ALICE, operation.operationId)).state).toBe('failed'); // terminal: no retry
    expect(provider(h).writeRequests).toBe(1);
  });

  it('accepted but unreadable afterwards: uncertain, then verified on reconcile', async () => {
    h = await startHarness();
    const operation = await approved(h);
    let reads = 0;
    const real = wrap(h, {
      readRelease: async (s) => {
        reads += 1;
        if (reads > 1) throw new ReleaseAdapterError('unavailable', 'The release service is unreachable');
        return real.readRelease(s);
      },
    });
    const result = await h.service.execute(ALICE, operation.operationId);
    expect(result).toMatchObject({ state: 'uncertain', reasonCode: 'verification_unavailable', verification: { result: 'unavailable' } });
    expect(provider(h)).toMatchObject({ appliedChanges: 1, version: '1.5.0' });
    h.adapter.current = real;
    expect((await h.service.reconcile(ALICE, operation.operationId)).state).toBe('verified');
    expect(provider(h)).toMatchObject({ appliedChanges: 1, writeRequests: 1 });
  });
});

describe('recovery only when authorized, supported and still safe', () => {
  it('not authorized: the operation fails and the unhealthy release is left for a person', async () => {
    h = await startHarness('unhealthy');
    const { operation } = await h.request({ authorizeRecovery: false });
    expect(operation.diff.join('\n')).toMatch(/no automatic restore/);
    await approve(h, operation.operationId, operation.planDigest);
    const result = await h.service.execute(ALICE, operation.operationId);
    expect(result).toMatchObject({ state: 'failed', reasonCode: 'unhealthy_recovery_not_authorized', recovery: { result: 'not_authorized' } });
    expect(provider(h)).toMatchObject({ appliedChanges: 1, version: '1.5.0', health: 'unhealthy' });
    expect(h.service.outcomes(ALICE)).toMatchObject({ failedLiveOutcomes: 1, verifiedLiveOutcomes: 0, recoveredLiveOutcomes: 0 });
  });

  it('conflicting later change: nothing is restored, a person decides', async () => {
    h = await startHarness('unhealthy');
    const operation = await approved(h);
    let healthReads = 0;
    const real = wrap(h, {
      readHealth: async (s) => {
        const health = await real.readHealth(s);
        healthReads += 1;
        // After the window's last look, someone else ships a hotfix.
        if (healthReads === 5) h.running.fixture.outOfBandRelease('billing-api', ARTIFACTS.hotfix);
        return health;
      },
    });
    const result = await h.service.execute(ALICE, operation.operationId);
    expect(result).toMatchObject({ state: 'manual_review', reasonCode: 'concurrent_change', recovery: { result: 'conflict' } });
    // Our deploy plus their hotfix; no restore was sent.
    expect(provider(h)).toMatchObject({ appliedChanges: 1, outOfBandChanges: 1, writeRequests: 1, version: '1.4.3', revision: 3 });
    expect(h.running.fixture.operations().map((o) => o.kind)).toEqual(['deploy']);
    expect(result.nextSteps.join(' ')).toMatch(/will not write again/);
  });

  it('a later release seen during verification is a conflict, not a failure to recover from', async () => {
    h = await startHarness('healthy');
    const operation = await approved(h);
    const real = wrap(h, {
      apply: async (s, k, r) => {
        const receipt = await real.apply(s, k, r);
        h.running.fixture.outOfBandRelease('billing-api', ARTIFACTS.hotfix);
        return receipt;
      },
    });
    const result = await h.service.execute(ALICE, operation.operationId);
    expect(result).toMatchObject({ state: 'manual_review', reasonCode: 'concurrent_change', verification: { result: 'concurrent_change', observedRevision: 3 } });
    expect(provider(h)).toMatchObject({ appliedChanges: 1, version: '1.4.3' });
  });

  it('restore policy unavailable or denied: escalated, nothing restored', async () => {
    for (const answer of [PDP_DOWN, deny('release-deny-unauthorized-recovery')]) {
      h = await startHarness('unhealthy');
      const operation = await approved(h);
      h.policy.decide = (path, input) => (input.action === 'restore_release' ? answer : releasePolicy(path, input));
      const result = await h.service.execute(ALICE, operation.operationId);
      expect(result).toMatchObject({ state: 'manual_review', reasonCode: 'recovery_not_permitted' });
      expect(provider(h)).toMatchObject({ appliedChanges: 1, version: '1.5.0', health: 'unhealthy' });
      await h.close();
    }
    h = await startHarness();
  });

  it('restore applied but not verified: escalated as unsuccessful recovery', async () => {
    h = await startHarness('unhealthy');
    const operation = await approved(h);
    const real = wrap(h, {
      readHealth: async (s) => ({ ...(await real.readHealth(s)), status: 'unhealthy' as const }),
    });
    const result = await h.service.execute(ALICE, operation.operationId);
    expect(result).toMatchObject({ state: 'manual_review', reasonCode: 'recovery_unverified', recovery: { result: 'unverified', restoredVersion: '1.4.2' } });
    expect(provider(h)).toMatchObject({ appliedChanges: 2, version: '1.4.2' });
    expect(h.service.outcomes(ALICE)).toMatchObject({ recoveredLiveOutcomes: 0, verifiedLiveOutcomes: 0, countedOutcomes: 1 });
  });

  it('restore outcome unknown and the provider cannot be asked: escalated', async () => {
    h = await startHarness('unhealthy');
    const operation = await approved(h);
    const real = wrap(h, {
      apply: async (s, k, r) => {
        if (r.kind === 'restore') throw new ReleaseAdapterError('unknown_outcome', 'No answer from the release service');
        return real.apply(s, k, r);
      },
      getOperation: async () => { throw new ReleaseAdapterError('unavailable', 'unreachable'); },
    });
    const result = await h.service.execute(ALICE, operation.operationId);
    expect(result).toMatchObject({ state: 'manual_review', reasonCode: 'recovery_outcome_unknown', recovery: { result: 'unknown' } });
    expect(provider(h)).toMatchObject({ appliedChanges: 1, version: '1.5.0' });
  });
});
