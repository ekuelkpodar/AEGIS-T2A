/**
 * Enterprise M2: a tenant's own release policy, and the separate duty of
 * changing it. Only a policy author proposes; someone else approves.
 */
import { execute } from '../../src/core/database.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getKeystore } from '../../src/core/crypto.js';
import {
  POLICY_CHANGE_TTL_MS, ReleaseError, TenantPolicyService, TenantRegistry, exportReleaseEvidence, getTenantPolicy, listRegistryEvents,
  registrySnapshot, verifyReleaseEvidence,
} from '../../src/release/index.js';
import { startHarness, type Harness } from '../helpers/release-harness.js';

let h: Harness;
let policy: TenantPolicyService;
/** What the installation declares, as id to digest. A test changes it to stand for a changed declaration. */
let declared: Record<string, string>;
const ADMIN = { sub: 'bob', roles: ['admin'] };
const PAT = { sub: 'pat', roles: ['policy_author'] };
const FREEZE = { releaseFreeze: true, reason: 'year-end change freeze' };

beforeEach(async () => {
  h = await startHarness();
  declared = { 'inventory.adjust': 'digest-adjust-1', 'inventory.get_item': 'digest-item-1', 'orders.add_note': 'digest-note-1' };
  policy = new TenantPolicyService(() => h.clock.now, () => declared);
  const registry = new TenantRegistry(() => h.clock.now);
  registry.registerUser(ADMIN, { principalId: 'pat', displayName: 'Pat', roles: ['policy_author'] });
  registry.registerUser(ADMIN, { principalId: 'ada', displayName: 'Ada', roles: ['policy_author', 'admin'] });
  registry.registerUser(ADMIN, { principalId: 'omar', displayName: 'Omar', roles: ['operator', 'approver', 'assessor'] });
});
afterEach(async () => { await h.close(); });

const code = async (fn: () => unknown): Promise<string> => {
  try { await fn(); } catch (e) { return e instanceof ReleaseError ? e.code : `not a ReleaseError: ${String(e)}`; }
  return 'no error';
};

describe('who may change the policy', () => {
  it('only a policy author can propose, and the registry must agree with the token', async () => {
    for (const role of ['operator', 'approver', 'assessor']) {
      expect(await code(() => policy.propose({ sub: 'omar', roles: [role] }, FREEZE)), role).toBe('forbidden');
    }
    expect(await code(() => policy.propose({ sub: 'omar', roles: ['policy_author'] }, FREEZE))).toBe('forbidden'); // the token claims it, the registry does not give it
    expect(await code(() => policy.propose({ sub: 'pat', roles: ['operator'] }, FREEZE))).toBe('forbidden'); // the registry gives it, the token does not
    expect(await code(() => policy.propose({ sub: 'mallory-not-registered', roles: ['policy_author'] }, FREEZE))).toBe('unknown_principal');
    expect(getTenantPolicy('tenant-a').version).toBe(0);

    const change = policy.propose(PAT, FREEZE);
    expect(change).toMatchObject({ status: 'pending', baseVersion: 0, proposedBy: 'pat', changes: { releaseFreeze: true } });
    // Proposing changes nothing yet.
    expect(policy.current(PAT)).toMatchObject({ version: 0, releaseFreeze: false });
    expect(registrySnapshot('tenant-a').policy).toEqual({ version: 0, release_freeze: false, max_cost_ceiling_minor: null });
  });

  it('the author cannot approve their own change, even as an administrator; another administrator can', async () => {
    const mine = policy.propose({ sub: 'ada', roles: ['policy_author', 'admin'] }, FREEZE);
    expect(await code(() => policy.approve({ sub: 'ada', roles: ['admin'] }, mine.changeId))).toBe('forbidden');
    expect(await code(() => policy.approve(PAT, mine.changeId))).toBe('forbidden'); // an author is not an approver
    expect(await code(() => policy.approve({ sub: 'omar', roles: ['admin'] }, mine.changeId))).toBe('forbidden'); // a token alone is not enough
    // The author's own try is on the registry's record. The two turned away for the role are not.
    expect(listRegistryEvents('tenant-a').filter((e) => e.type === 'change_refused').map((e) => [e.actor.id, e.subject, e.payload]))
      .toEqual([['ada', mine.changeId, { action: 'approve_policy_change', reasonCode: 'approval_by_proposer' }]]);
    expect(getTenantPolicy('tenant-a').releaseFreeze).toBe(false);

    const before = registrySnapshot('tenant-a').digest;
    const { policy: now, change } = policy.approve(ADMIN, mine.changeId);
    expect(now).toMatchObject({ version: 1, releaseFreeze: true, maxCostCeilingMinor: null, updatedBy: 'bob' });
    expect(change).toMatchObject({ status: 'approved', decidedBy: 'bob' });
    // In force at once: the policy engine is given the new limits with the next decision.
    const snapshot = registrySnapshot('tenant-a');
    expect(snapshot.policy).toEqual({ version: 1, release_freeze: true, max_cost_ceiling_minor: null });
    expect(snapshot.digest).not.toBe(before);
    await h.request();
    expect(h.pdp.writes.at(-1)!.value).toMatchObject({ policy: { release_freeze: true } });
    expect(await code(() => policy.approve(ADMIN, mine.changeId))).toBe('conflict');
  });

  it('records who proposed and who approved, in the signed registry records and in release evidence', async () => {
    const change = policy.propose(PAT, { maxCostCeilingMinor: 200, reason: 'cap spend per release' });
    policy.approve(ADMIN, change.changeId);
    const events = listRegistryEvents('tenant-a').filter((e) => e.type.startsWith('policy_'));
    expect(events.map((e) => [e.type, e.actor.id, e.subject])).toEqual([
      ['policy_change_proposed', 'pat', change.changeId], ['policy_changed', 'bob', change.changeId],
    ]);
    expect(events[1]!.payload).toMatchObject({ version: 1, proposedBy: 'pat', approvedBy: 'bob', changes: { maxCostCeilingMinor: 200 }, before: { maxCostCeilingMinor: null } });
    const { operation } = await h.request();
    const evidence = exportReleaseEvidence('tenant-a', operation.operationId, h.clock.now.toISOString())!;
    expect(evidence.registry!.records.some((r) => r.type === 'policy_changed')).toBe(true);
    expect(verifyReleaseEvidence(evidence, getKeystore().verificationKeys())).toMatchObject({ ok: true });
  });
});

describe('changes are made against one version of the policy', () => {
  it('approving one change supersedes the others made against the old version', async () => {
    const freeze = policy.propose(PAT, FREEZE);
    const cap = policy.propose({ sub: 'ada', roles: ['policy_author'] }, { maxCostCeilingMinor: 100, reason: 'cap spend' });
    policy.approve(ADMIN, cap.changeId);
    expect(await code(() => policy.approve(ADMIN, freeze.changeId))).toBe('conflict');
    expect(policy.list(ADMIN).map((c) => c.status)).toEqual(['superseded', 'approved']);
    expect(getTenantPolicy('tenant-a')).toMatchObject({ version: 1, releaseFreeze: false, maxCostCeilingMinor: 100 });
    // Proposed again against the new version, it keeps the cap and adds the freeze.
    policy.approve(ADMIN, policy.propose(PAT, FREEZE).changeId);
    expect(getTenantPolicy('tenant-a')).toMatchObject({ version: 2, releaseFreeze: true, maxCostCeilingMinor: 100 });
    // And the cap can be removed again.
    policy.approve(ADMIN, policy.propose(PAT, { maxCostCeilingMinor: null, reason: 'cap no longer needed' }).changeId);
    expect(getTenantPolicy('tenant-a')).toMatchObject({ version: 3, releaseFreeze: true, maxCostCeilingMinor: null });
  });

  it('a change expires after 7 days, and can be rejected by an administrator or withdrawn by its author', async () => {
    const stale = policy.propose(PAT, FREEZE);
    h.clock.now = new Date(h.clock.now.getTime() + POLICY_CHANGE_TTL_MS);
    expect(await code(() => policy.approve(ADMIN, stale.changeId))).toBe('conflict');
    expect(policy.list(PAT)[0]!.status).toBe('expired');

    const withdrawn = policy.propose(PAT, FREEZE);
    expect(await code(() => policy.reject({ sub: 'omar', roles: ['operator'] }, withdrawn.changeId, { reason: 'not mine' }))).toBe('forbidden');
    expect(listRegistryEvents('tenant-a').at(-1)).toMatchObject({
      type: 'change_refused', actor: { id: 'omar', type: 'user' }, subject: withdrawn.changeId, payload: { action: 'reject_policy_change', reasonCode: 'not_admin_or_author' },
    });
    expect(policy.reject(PAT, withdrawn.changeId, { reason: 'changed my mind' }).status).toBe('rejected');
    const rejected = policy.propose(PAT, FREEZE);
    expect(policy.reject(ADMIN, rejected.changeId, { reason: 'not this week' })).toMatchObject({ status: 'rejected', decidedBy: 'bob' });
    expect(await code(() => policy.approve(ADMIN, rejected.changeId))).toBe('conflict');
    expect(getTenantPolicy('tenant-a').version).toBe(0);
  });

  it('refuses what it should', async () => {
    expect(() => policy.propose(PAT, { reason: 'nothing named' })).toThrow();
    expect(() => policy.propose(PAT, { ...FREEZE, tenantId: 'tenant-b' })).toThrow(/Unrecognized key/);
    expect(() => policy.propose(PAT, { ...FREEZE, writableEnvironments: ['production'] })).toThrow(/Unrecognized key/); // there is no setting that loosens
    expect(() => policy.propose(PAT, { maxCostCeilingMinor: -1, reason: 'negative' })).toThrow();
    expect(await code(() => policy.propose(PAT, { releaseFreeze: false, reason: 'already so' }))).toBe('invalid_request');
    const change = policy.propose(PAT, FREEZE);
    // Another tenant's administrator gets the answer a missing change gets, and its own policy is untouched.
    expect(await code(() => policy.approve({ sub: 'mallory', roles: ['admin'] }, change.changeId))).toBe('not_found');
    expect(await code(() => policy.approve(ADMIN, 'pchg_missing'))).toBe('not_found');
    expect(policy.list({ sub: 'mallory', roles: ['admin'] })).toEqual([]);
    policy.approve(ADMIN, change.changeId);
    expect(getTenantPolicy('tenant-b')).toMatchObject({ version: 0, releaseFreeze: false });
    expect(registrySnapshot('tenant-b').policy.release_freeze).toBe(false);
  });
});

describe('operations the tenant trusts to write with a credential (Enterprise M3)', () => {
  const TRUST = { trustedOperations: ['orders.add_note', 'inventory.adjust', 'orders.add_note'], reason: 'partner order desk, reviewed' };

  it('is a list that only a two-person policy change sets; it replaces the list in force, sorted and without repeats', async () => {
    expect(getTenantPolicy('tenant-a').trustedOperations).toEqual([]);
    const change = policy.propose(PAT, TRUST);
    expect(change.changes).toEqual({ trustedOperations: ['inventory.adjust', 'orders.add_note'] });
    expect(getTenantPolicy('tenant-a').trustedOperations).toEqual([]); // proposing trusts nothing yet
    expect(await code(() => policy.approve({ sub: 'pat', roles: ['policy_author', 'admin'] }, change.changeId))).toBe('forbidden');

    const { policy: now } = policy.approve(ADMIN, change.changeId);
    expect(now).toMatchObject({ version: 1, trustedOperations: ['inventory.adjust', 'orders.add_note'], releaseFreeze: false, maxCostCeilingMinor: null });
    expect(policy.current(PAT).trustedOperations).toEqual(['inventory.adjust', 'orders.add_note']);

    // The same list again is not a change; another setting leaves the list as it is; an empty list trusts nothing again.
    expect(await code(() => policy.propose(PAT, { trustedOperations: ['orders.add_note', 'inventory.adjust'], reason: 'again' }))).toBe('invalid_request');
    policy.approve(ADMIN, policy.propose(PAT, FREEZE).changeId);
    expect(getTenantPolicy('tenant-a')).toMatchObject({ version: 2, releaseFreeze: true, trustedOperations: ['inventory.adjust', 'orders.add_note'] });
    policy.approve(ADMIN, policy.propose(PAT, { trustedOperations: [], reason: 'contract ended' }).changeId);
    expect(getTenantPolicy('tenant-a')).toMatchObject({ version: 3, releaseFreeze: true, trustedOperations: [] });
  });

  it('takes operation ids only, and a stored list that cannot be read trusts nothing', () => {
    for (const bad of [['op:orders.add_note'], ['orders'], ['*'], ['Orders.Add'], 'orders.add_note', [42]]) {
      expect(() => policy.propose(PAT, { trustedOperations: bad, reason: 'bad list' }), JSON.stringify(bad)).toThrow();
    }
    policy.approve(ADMIN, policy.propose(PAT, TRUST).changeId);
    for (const stored of ['not json', '{"orders.add_note":true}', '"orders.add_note"']) {
      execute('UPDATE tenant_policy SET trusted_operations = ? WHERE tenant_id = ?', [stored, 'tenant-a']);
      expect(getTenantPolicy('tenant-a').trustedOperations, stored).toEqual([]);
    }
  });

  it('the operations a tenant\'s plans may use are enabled the same way: two people, whole list, nothing until approved', async () => {
    expect(getTenantPolicy('tenant-a')).toMatchObject({ enabledOperations: [], enabledOperationDigests: {} });
    const change = policy.propose(PAT, { enabledOperations: ['orders.add_note', 'inventory.get_item', 'orders.add_note'], reason: 'order desk goes live' });
    // The server adds the digest of each declaration as it stands when the change is proposed.
    expect(change.changes).toEqual({ enabledOperations: ['inventory.get_item', 'orders.add_note'], enabledOperationDigests: { 'inventory.get_item': 'digest-item-1', 'orders.add_note': 'digest-note-1' } });
    expect(getTenantPolicy('tenant-a').enabledOperations).toEqual([]);
    const before = getTenantPolicy('tenant-a');
    const { policy: now } = policy.approve(ADMIN, change.changeId);
    expect(now).toMatchObject({
      version: before.version + 1, enabledOperations: ['inventory.get_item', 'orders.add_note'],
      enabledOperationDigests: { 'inventory.get_item': 'digest-item-1', 'orders.add_note': 'digest-note-1' },
      trustedOperations: before.trustedOperations, releaseFreeze: before.releaseFreeze,
    });
    expect(getTenantPolicy('tenant-b').enabledOperations).toEqual([]); // one tenant's list is not another's

    expect(await code(() => policy.propose(PAT, { enabledOperations: ['orders.add_note', 'inventory.get_item'], reason: 'again' }))).toBe('invalid_request');
    // Changing what is trusted leaves what is enabled, and the other way round.
    policy.approve(ADMIN, policy.propose(PAT, { trustedOperations: ['orders.add_note'], reason: 'trusted' }).changeId);
    expect(getTenantPolicy('tenant-a')).toMatchObject({ enabledOperations: ['inventory.get_item', 'orders.add_note'], enabledOperationDigests: { 'orders.add_note': 'digest-note-1' }, trustedOperations: ['orders.add_note'] });
    policy.approve(ADMIN, policy.propose(PAT, { enabledOperations: [], reason: 'desk closed' }).changeId);
    expect(getTenantPolicy('tenant-a')).toMatchObject({ enabledOperations: [], enabledOperationDigests: {}, trustedOperations: ['orders.add_note'] });

    for (const bad of [['op:orders.add_note'], ['*'], 'orders.add_note', [42]]) {
      expect(() => policy.propose(PAT, { enabledOperations: bad, reason: 'bad list' }), JSON.stringify(bad)).toThrow();
    }
    // The caller cannot supply a digest, and cannot enable what the installation does not declare.
    expect(() => policy.propose(PAT, { enabledOperations: ['orders.add_note'], enabledOperationDigests: { 'orders.add_note': 'mine' }, reason: 'own digest' })).toThrow();
    await expect((async () => policy.propose(PAT, { enabledOperations: ['orders.add_note', 'orders.cancel'], reason: 'misspelt' }))()).rejects.toThrow('Not declared by this installation: orders.cancel');

    policy.approve(ADMIN, policy.propose(PAT, { enabledOperations: ['orders.add_note'], reason: 'reopened' }).changeId);
    for (const stored of ['not json', '{"orders.add_note":true}', '"orders.add_note"']) {
      execute('UPDATE tenant_policy SET enabled_operations = ?, enabled_operation_digests = ? WHERE tenant_id = ?', [stored, stored, 'tenant-a']);
      expect(getTenantPolicy('tenant-a'), stored).toMatchObject({ enabledOperations: [], enabledOperationDigests: {} });
    }
  });

  it('a change of declaration between proposal and approval, or after it, needs the tenant to enable the operation again', async () => {
    const proposed = policy.propose(PAT, { enabledOperations: ['orders.add_note'], reason: 'order desk' });
    declared['orders.add_note'] = 'digest-note-2'; // the installation points the operation somewhere else
    expect(await code(() => policy.approve(ADMIN, proposed.changeId))).toBe('conflict');
    expect(getTenantPolicy('tenant-a').enabledOperations).toEqual([]);

    // Proposed again, it carries the new digest and can be approved.
    const again = policy.propose(PAT, { enabledOperations: ['orders.add_note'], reason: 'order desk, new endpoint reviewed' });
    expect(again.changes.enabledOperationDigests).toEqual({ 'orders.add_note': 'digest-note-2' });
    policy.approve(ADMIN, again.changeId);
    expect(getTenantPolicy('tenant-a').enabledOperationDigests).toEqual({ 'orders.add_note': 'digest-note-2' });

    // After a later change the same list is no longer "what the policy already says": it can be proposed, as a new review.
    declared['orders.add_note'] = 'digest-note-3';
    const review = policy.propose(PAT, { enabledOperations: ['orders.add_note'], reason: 'reviewed the change' });
    policy.approve(ADMIN, review.changeId);
    expect(getTenantPolicy('tenant-a').enabledOperationDigests).toEqual({ 'orders.add_note': 'digest-note-3' });

    // An operation the installation stops declaring cannot be approved.
    const gone = policy.propose(PAT, { enabledOperations: ['inventory.get_item', 'orders.add_note'], reason: 'add the item read' });
    delete declared['inventory.get_item'];
    expect(await code(() => policy.approve(ADMIN, gone.changeId))).toBe('conflict');
  });

  it('a tenant approves models by the same two-person change; an empty list sets no limit of its own', async () => {
    expect(getTenantPolicy('tenant-a').approvedModels).toEqual([]);
    const change = policy.propose(PAT, { approvedModels: ['ollama:llama3', 'anthropic:*', 'ollama:llama3'], reason: 'models reviewed by security' });
    expect(change.changes).toEqual({ approvedModels: ['anthropic:*', 'ollama:llama3'] });
    expect(getTenantPolicy('tenant-a').approvedModels).toEqual([]);
    expect(await code(() => policy.approve(PAT, change.changeId))).toBe('forbidden');
    policy.approve(ADMIN, change.changeId);
    expect(getTenantPolicy('tenant-a')).toMatchObject({ approvedModels: ['anthropic:*', 'ollama:llama3'], enabledOperations: [], trustedOperations: [] });
    expect(getTenantPolicy('tenant-b').approvedModels).toEqual([]);
    expect(await code(() => policy.propose(PAT, { approvedModels: ['ollama:llama3', 'anthropic:*'], reason: 'again' }))).toBe('invalid_request');
    for (const bad of [['llama3'], ['*:*'], ['ollama:'], ['Ollama:llama3'], 'ollama:*', [7]]) {
      expect(() => policy.propose(PAT, { approvedModels: bad, reason: 'bad list' }), JSON.stringify(bad)).toThrow();
    }
    policy.approve(ADMIN, policy.propose(PAT, { approvedModels: [], reason: 'back to the installation list' }).changeId);
    expect(getTenantPolicy('tenant-a').approvedModels).toEqual([]);
  });

  it('a tenant sets and removes its daily token limit by the same two-person change', async () => {
    expect(getTenantPolicy('tenant-a').dailyTokenLimit).toBeNull();
    const change = policy.propose(PAT, { dailyTokenLimit: 500_000, reason: 'budget for the quarter' });
    expect(change.changes).toEqual({ dailyTokenLimit: 500_000 });
    expect(getTenantPolicy('tenant-a').dailyTokenLimit).toBeNull();
    policy.approve(ADMIN, change.changeId);
    expect(getTenantPolicy('tenant-a')).toMatchObject({ dailyTokenLimit: 500_000, maxCostCeilingMinor: null, approvedModels: [] });
    expect(getTenantPolicy('tenant-b').dailyTokenLimit).toBeNull();
    expect(await code(() => policy.propose(PAT, { dailyTokenLimit: 500_000, reason: 'again' }))).toBe('invalid_request');
    for (const bad of [-1, 1.5, '500000', 2_000_000_000_000]) {
      expect(() => policy.propose(PAT, { dailyTokenLimit: bad, reason: 'bad limit' }), String(bad)).toThrow();
    }
    // Another setting changes; the limit stays. Then it is removed.
    policy.approve(ADMIN, policy.propose(PAT, FREEZE).changeId);
    expect(getTenantPolicy('tenant-a').dailyTokenLimit).toBe(500_000);
    policy.approve(ADMIN, policy.propose(PAT, { dailyTokenLimit: null, reason: 'limit lifted' }).changeId);
    expect(getTenantPolicy('tenant-a').dailyTokenLimit).toBeNull();
    policy.approve(ADMIN, policy.propose(PAT, { dailyTokenLimit: 0, reason: 'no model calls for now' }).changeId);
    expect(getTenantPolicy('tenant-a').dailyTokenLimit).toBe(0);
  });
});
