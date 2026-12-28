/**
 * Enterprise M2, second slice: the release policy is told ids, and looks
 * identity facts up in the registry the service publishes. These tests cover
 * the publishing side with a stub decision point; the policy's lookups are
 * tested in Rego and, against a real OPA, in registry-policy-opa.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execute as sql } from '../../src/core/database.js';
import { REGISTRY_NOT_CURRENT_RULE, registrySnapshot, setPrincipalStatus } from '../../src/release/index.js';
import { ARTIFACTS } from '../helpers/release-fixture.js';
import { ALICE, BOB, POLICY_REVISION, releasePolicy, startHarness, type Harness } from '../helpers/release-harness.js';

let h: Harness;
beforeEach(async () => { h = await startHarness(); });
afterEach(async () => { await h.close(); });

const NOW = '2026-12-22T10:00:00.000Z';
const provider = () => h.running.fixture.stats();
const notCurrent = { outcome: 'DENY' as const, policyId: 'aegis.release', ruleId: REGISTRY_NOT_CURRENT_RULE, result: { policy_revision: POLICY_REVISION } };

describe('what the policy is told', () => {
  it('ids, the plan and the registry digest; no status, scopes, tenant or allowlist facts', async () => {
    await h.request();
    const { input } = h.pdpCalls[0]!;
    expect(input).toEqual({
      action: 'deploy_release', tenant_id: 'tenant-a', requester_id: 'alice', agent_id: 'release-agent',
      target: { project: 'payments', service: 'billing-api', environment: 'staging' },
      artifact: { version: ARTIFACTS.next.version, digest: ARTIFACTS.next.digest },
      plan: { estimated_cost_minor: 0, cost_ceiling_minor: 0, recovery_authorized: true },
      registry_digest: registrySnapshot('tenant-a').digest,
    });
    expect(JSON.stringify(input)).not.toMatch(/scopes|status|allowlisted|delegators/);
  });
});

describe('the snapshot', () => {
  it('is the whole registry of one tenant and nothing of another', () => {
    const a = registrySnapshot('tenant-a');
    expect(Object.keys(a.principals)).toEqual(['alice', 'bob', 'release-agent']);
    expect(a.principals['release-agent']).toEqual({ kind: 'agent', status: 'active', scopes: ['release:deploy:billing-api:staging'], delegators: ['alice'], roles: [], lifecycle: 'active', governance: 'governed' });
    expect(a.principals['alice']!.roles).toEqual(['admin', 'approver', 'assessor', 'operator']);
    expect(a.targets['payments/billing-api/staging']).toEqual({
      allowed_artifacts: [ARTIFACTS.current, ARTIFACTS.next, ARTIFACTS.hotfix], adapter: 'release-service@1.0.0',
    });
    expect(a.tenant_status).toBe('active');
    expect(JSON.stringify(a)).not.toMatch(/mallory|release-agent-b/);
    expect(registrySnapshot('no-such-tenant')).toMatchObject({ principals: {}, targets: {} });
  });

  it('has a digest that changes with any registry change and with nothing else', () => {
    const before = registrySnapshot('tenant-a').digest;
    expect(before).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(registrySnapshot('tenant-a').digest).toBe(before);
    setPrincipalStatus('tenant-b', 'mallory', 'suspended', NOW); // another tenant
    expect(registrySnapshot('tenant-a').digest).toBe(before);
    setPrincipalStatus('tenant-a', 'bob', 'suspended', NOW);
    const suspended = registrySnapshot('tenant-a').digest;
    expect(suspended).not.toBe(before);
    setPrincipalStatus('tenant-a', 'bob', 'active', NOW);
    expect(registrySnapshot('tenant-a').digest).toBe(before);
    sql("INSERT INTO tenants (tenant_id, display_name, status, created_at, updated_at) VALUES ('tenant-a', 'A', 'suspended', ?, ?)", [NOW, NOW]);
    expect(registrySnapshot('tenant-a')).toMatchObject({ tenant_status: 'suspended' });
    expect(registrySnapshot('tenant-a').digest).not.toBe(before);
  });
});

describe('publishing', () => {
  it('writes the snapshot before the first decision and not again while nothing changes', async () => {
    const { operation } = await h.request();
    expect(h.pdp.writes).toHaveLength(1);
    expect(h.pdp.writes[0]!.segments).toEqual(['aegis_registry', 'tenants', 'tenant-a']);
    expect(h.pdp.writes[0]!.value).toEqual(registrySnapshot('tenant-a'));
    expect(h.pdp.writes[0]!.value.digest).toBe(h.pdpCalls[0]!.input.registry_digest);
    await h.service.decide(BOB, operation.operationId, { decision: 'approved', planDigest: operation.planDigest });
    expect((await h.service.execute(ALICE, operation.operationId)).state).toBe('verified');
    expect(h.pdp.writes).toHaveLength(1);
    expect(h.pdpCalls.length).toBeGreaterThan(1);
  });

  it('writes again after a registry change, before the next decision', async () => {
    await h.request();
    setPrincipalStatus('tenant-a', 'bob', 'suspended', NOW);
    await h.request();
    expect(h.pdp.writes).toHaveLength(2);
    expect(h.pdp.writes[1]!.value.principals.bob.status).toBe('suspended');
    expect(h.pdpCalls.at(-1)!.input.registry_digest).toBe(h.pdp.writes[1]!.value.digest);
  });

  it('writes again and asks once more when the policy engine no longer holds the snapshot', async () => {
    await h.request();
    let asked = 0;
    h.policy.decide = (path, input) => (++asked === 1 ? notCurrent : releasePolicy(path, input)); // the engine restarted
    const { operation } = await h.request();
    expect(operation.state).toBe('pending_review');
    expect(asked).toBe(2);
    expect(h.pdp.writes).toHaveLength(2);
  });

  it('asks at most twice: an engine that never accepts the snapshot ends in a denial, not a loop', async () => {
    let asked = 0;
    h.policy.decide = () => { asked++; return notCurrent; };
    const { operation } = await h.request();
    expect(asked).toBe(2);
    expect(operation).toMatchObject({ state: 'denied', reasonCode: 'policy_denied' });
    expect(provider().writeRequests).toBe(0);
  });

  it('when the snapshot cannot be written, no plan is created', async () => {
    h.pdp.failWrites = true;
    await expect(h.request()).rejects.toMatchObject({ code: 'policy_unavailable' });
    expect(h.pdpCalls).toHaveLength(0); // no decision was asked for on an unpublished registry
    expect(h.service.list(ALICE)).toEqual([]);
  });

  it('when the snapshot cannot be written before dispatch, nothing is sent and the approval stands', async () => {
    const { operation } = await h.request();
    await h.service.decide(BOB, operation.operationId, { decision: 'approved', planDigest: operation.planDigest });
    sql("UPDATE governed_principals SET display_name = 'Bob B' WHERE principal_id = 'bob'"); // not in the snapshot: no new write needed
    sql("UPDATE release_targets SET owner = 'someone-else' WHERE tenant_id = 'tenant-a'");
    h.pdp.failWrites = true;
    expect((await h.service.execute(ALICE, operation.operationId)).state).toBe('verified'); // unchanged snapshot, engine reachable
    const second = (await h.request({ artifact: ARTIFACTS.current })).operation;
    await h.service.decide(BOB, second.operationId, { decision: 'approved', planDigest: second.planDigest });
    setPrincipalStatus('tenant-b', 'mallory', 'suspended', NOW); // other tenant: still no write needed
    sql("UPDATE governed_principals SET scopes = '[\"release:deploy:billing-api:staging\",\"release:read:billing-api:staging\"]' WHERE principal_id = 'release-agent'");
    const writesBefore = provider().writeRequests;
    await expect(h.service.execute(ALICE, second.operationId)).rejects.toMatchObject({ code: 'policy_unavailable' });
    expect(provider().writeRequests).toBe(writesBefore);
    expect(h.service.get(ALICE, second.operationId).state).toBe('approved');
    h.pdp.failWrites = false;
    expect((await h.service.execute(ALICE, second.operationId)).state).toBe('verified');
  });
});
