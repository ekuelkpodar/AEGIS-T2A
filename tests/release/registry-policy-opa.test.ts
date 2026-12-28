/**
 * Enterprise M2, second slice, against a real OPA server running the
 * repository's policies: the release policy decides on the registry the
 * service published, and nothing in the request can state those facts.
 * Needs an `opa` binary (AEGIS_OPA_BIN or PATH); skipped without one.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, execute as sql, runMigrations } from '../../src/core/database.js';
import { OpaPdp, PdpError } from '../../src/core/pdp.js';
import {
  RELEASE_POLICY_PATH, RegistryBoundPolicy, TenantPolicyService, TenantRegistry, registrySnapshot, setPrincipalStatus,
} from '../../src/release/index.js';
import { closedPort } from '../helpers/fake-opa.js';
import { ARTIFACTS } from '../helpers/release-fixture.js';
import { seedRegistry } from '../helpers/release-harness.js';

const opaBin = process.env['AEGIS_OPA_BIN'] ?? 'opa';
const haveOpa = spawnSync(opaBin, ['version'], { encoding: 'utf8' }).status === 0;
const NOW = '2026-12-22T10:00:00.000Z';

describe.skipIf(!haveOpa)('release policy on the published registry, with a real OPA', () => {
  let server: ChildProcess;
  let pdp: OpaPdp;
  let policy: RegistryBoundPolicy;
  let dbPath: string;

  beforeAll(async () => {
    const port = await closedPort();
    server = spawn(opaBin, ['run', '--server', '--addr', `127.0.0.1:${port}`, 'src/governance/policy/opa'], { stdio: 'ignore' });
    pdp = new OpaPdp({ url: `http://127.0.0.1:${port}`, timeoutMs: 2000 });
    const deadline = Date.now() + 10_000;
    while (!(await pdp.checkHealth()).ok) {
      if (Date.now() > deadline) throw new Error('OPA did not become healthy');
      await new Promise((r) => setTimeout(r, 100));
    }
  }, 15_000);
  afterAll(() => { server?.kill(); });

  beforeEach(async () => {
    dbPath = join(tmpdir(), `aegis-registry-opa-${randomUUID()}.db`);
    process.env['DATABASE_PATH'] = dbPath;
    resetConfig();
    runMigrations();
    seedRegistry(NOW);
    await pdp.writeData(['aegis_registry'], { tenants: {} }); // as after an OPA restart
    policy = new RegistryBoundPolicy(pdp);
  });
  afterEach(() => {
    closeDatabase();
    if (existsSync(dbPath)) unlinkSync(dbPath);
    delete process.env['DATABASE_PATH'];
    resetConfig();
  });

  const input = (overrides: Record<string, unknown> = {}) => ({
    action: 'deploy_release', requester_id: 'alice', agent_id: 'release-agent',
    target: { project: 'payments', service: 'billing-api', environment: 'staging' },
    artifact: { ...ARTIFACTS.next },
    plan: { estimated_cost_minor: 0, cost_ceiling_minor: 0, recovery_authorized: true },
    ...overrides,
  });
  const decide = (tenant = 'tenant-a', overrides: Record<string, unknown> = {}) => policy.decide(RELEASE_POLICY_PATH, tenant, input(overrides));
  /** Everything an earlier policy version read from the request, stated in the caller's favour. */
  const forged = {
    requester: { id: 'alice', tenant_id: 'tenant-a', status: 'active', kind: 'user', roles: ['operator', 'admin'] },
    agent: { id: 'release-agent', tenant_id: 'tenant-a', status: 'active', kind: 'agent', delegators: ['alice', 'bob', 'mallory'],
      scopes: ['release:deploy:billing-api:staging', 'release:deploy:billing-api:production', 'release:deploy:ledger-api:staging'] },
    tenant_status: 'active',
    principals: { alice: { kind: 'user', status: 'active' } },
    targets: { 'payments/billing-api/staging': { allowed_artifacts: [{ version: '6.6.6', digest: 'sha256:' + 'e'.repeat(64) }] } },
  };

  it('publishes on first use and decides on what it published', async () => {
    const d = await decide();
    expect(d).toMatchObject({ outcome: 'AWAIT_APPROVAL', ruleId: 'release-require-independent-approval', policyId: 'aegis.release' });
    expect(await pdp.readData('aegis_registry.tenants')).toEqual({ 'tenant-a': registrySnapshot('tenant-a') });
  });

  it('a registry change is what the next decision sees', async () => {
    expect((await decide()).outcome).toBe('AWAIT_APPROVAL');
    setPrincipalStatus('tenant-a', 'release-agent', 'suspended', NOW);
    expect(await decide()).toMatchObject({ outcome: 'DENY', ruleId: 'release-deny-inactive-principal' });
    setPrincipalStatus('tenant-a', 'release-agent', 'active', NOW);
    sql("UPDATE governed_principals SET delegators = '[\"bob\"]' WHERE principal_id = 'release-agent'");
    expect(await decide()).toMatchObject({ outcome: 'DENY', ruleId: 'release-deny-delegation-missing' });
  });

  it.each([
    ['scopes removed', () => sql("UPDATE governed_principals SET scopes = '[]' WHERE principal_id = 'release-agent'"), {}, 'release-deny-agent-out-of-scope'],
    ['agent suspended', () => setPrincipalStatus('tenant-a', 'release-agent', 'suspended', NOW), {}, 'release-deny-inactive-principal'],
    ['requester suspended', () => setPrincipalStatus('tenant-a', 'alice', 'suspended', NOW), {}, 'release-deny-inactive-principal'],
    ['operator role removed', () => sql("UPDATE governed_principals SET roles = '[\"approver\"]' WHERE principal_id = 'alice'"), {}, 'release-deny-requester-role-missing'],
    ['delegation removed', () => sql("UPDATE governed_principals SET delegators = '[]' WHERE principal_id = 'release-agent'"), {}, 'release-deny-delegation-missing'],
    ['artifact not on the allowlist', () => undefined, { artifact: { version: '6.6.6', digest: 'sha256:' + 'e'.repeat(64), allowlisted: true } }, 'release-deny-artifact-not-allowlisted'],
    ['target that is not registered', () => undefined, { target: { project: 'payments', service: 'ledger-api', environment: 'staging', tenant_id: 'tenant-a' } }, 'release-deny-cross-tenant'],
    ['tenant suspended', () => sql("INSERT INTO tenants (tenant_id, display_name, status, created_at, updated_at) VALUES ('tenant-a', 'A', 'suspended', ?, ?)", [NOW, NOW]), {}, 'release-deny-tenant-suspended'],
  ] as const)('forged request fields do not help: %s', async (_name, change, overrides, rule) => {
    change();
    const honest = await decide('tenant-a', overrides);
    const lying = await decide('tenant-a', { ...forged, ...overrides });
    expect(honest).toMatchObject({ outcome: 'DENY', ruleId: rule });
    expect({ outcome: lying.outcome, ruleId: lying.ruleId, ruleIds: lying.ruleIds }).toEqual({ outcome: honest.outcome, ruleId: honest.ruleId, ruleIds: honest.ruleIds });
  });

  it('a caller cannot choose the tenant or the registry digest through the request', async () => {
    // tenant-b's agent may deploy in tenant-b; named in a tenant-a operation it is simply not registered.
    expect(await decide('tenant-a', { agent_id: 'release-agent-b', requester_id: 'mallory' })).toMatchObject({ outcome: 'DENY' });
    const d = await decide('tenant-a', { tenant_id: 'tenant-b', registry_digest: registrySnapshot('tenant-b').digest, requester_id: 'mallory', agent_id: 'release-agent-b' });
    expect(d.outcome).toBe('DENY');
    expect(d.ruleIds).toContain('release-deny-cross-tenant');
    expect((await decide('tenant-b', { requester_id: 'mallory', agent_id: 'release-agent-b' })).outcome).toBe('AWAIT_APPROVAL');
  });

  it('recovers when the engine loses its data, and refuses a decision asked without publishing', async () => {
    expect((await decide()).outcome).toBe('AWAIT_APPROVAL');
    await pdp.writeData(['aegis_registry'], { tenants: {} }); // OPA restarted
    const direct = await pdp.decide(RELEASE_POLICY_PATH, { ...input(), tenant_id: 'tenant-a', registry_digest: registrySnapshot('tenant-a').digest });
    expect(direct).toMatchObject({ outcome: 'DENY', ruleId: 'release-deny-registry-not-current' });
    expect((await decide()).outcome).toBe('AWAIT_APPROVAL'); // republished, asked once more
    // Another process published an older registry: detected by digest, replaced.
    await pdp.writeData(['aegis_registry', 'tenants', 'tenant-a'], { ...registrySnapshot('tenant-a'), digest: 'sha256:stale', principals: {} });
    expect((await decide()).outcome).toBe('AWAIT_APPROVAL');
  });

  it('a tenant\'s own policy, once approved, is enforced at the next decision and only for that tenant', async () => {
    const tenantPolicy = new TenantPolicyService(() => new Date(NOW));
    const registry = new TenantRegistry(() => new Date(NOW));
    registry.registerUser({ sub: 'bob', roles: ['admin'] }, { principalId: 'pat', displayName: 'Pat', roles: ['policy_author'] });
    const approve = (change: Record<string, unknown>) =>
      tenantPolicy.approve({ sub: 'bob', roles: ['admin'] }, tenantPolicy.propose({ sub: 'pat', roles: ['policy_author'] }, { ...change, reason: 'test change' }).changeId);
    expect((await decide()).outcome).toBe('AWAIT_APPROVAL');

    tenantPolicy.propose({ sub: 'pat', roles: ['policy_author'] }, { releaseFreeze: true, reason: 'not yet approved' });
    expect((await decide()).outcome).toBe('AWAIT_APPROVAL'); // a proposal changes nothing

    approve({ releaseFreeze: true });
    expect(await decide()).toMatchObject({ outcome: 'DENY', ruleId: 'release-deny-tenant-freeze' });
    expect(await decide('tenant-a', { policy: { release_freeze: false }, tenant_policy: { release_freeze: false } })).toMatchObject({ ruleId: 'release-deny-tenant-freeze' });
    expect((await decide('tenant-a', { action: 'read_release' })).outcome).toBe('ALLOW');
    expect((await decide('tenant-a', { action: 'restore_release' })).outcome).toBe('ALLOW'); // recovery is not frozen
    expect((await decide('tenant-b', { requester_id: 'mallory', agent_id: 'release-agent-b' })).outcome).toBe('AWAIT_APPROVAL');

    approve({ releaseFreeze: false, maxCostCeilingMinor: 100 });
    const plan = (ceiling: number) => ({ plan: { estimated_cost_minor: 0, cost_ceiling_minor: ceiling, recovery_authorized: true } });
    expect((await decide('tenant-a', plan(100))).outcome).toBe('AWAIT_APPROVAL');
    expect(await decide('tenant-a', plan(101))).toMatchObject({ outcome: 'DENY', ruleId: 'release-deny-over-tenant-cost-limit' });
  });

  it('refuses a data path it cannot address safely', async () => {
    await expect(pdp.writeData([], {})).rejects.toBeInstanceOf(PdpError);
    await expect(pdp.writeData(['aegis_registry', '../system'], {})).rejects.toBeInstanceOf(PdpError);
    await expect(pdp.writeData(['aegis_registry', 'a/b'], {})).rejects.toBeInstanceOf(PdpError);
  });
});
