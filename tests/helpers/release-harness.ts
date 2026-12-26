/** A governed release service wired to the fixture, a temporary database and a stub PDP. */
import { randomUUID } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, runMigrations } from '../../src/core/database.js';
import type { PdpDecision } from '../../src/core/pdp.js';
import {
  GovernedReleaseService, HttpReleaseServiceAdapter, RELEASE_ADAPTER_ID, RELEASE_ADAPTER_VERSION,
  upsertPrincipal, upsertTarget, type Caller, type ReleaseAdapter, type ReleaseRequestInput, type ReleaseServiceDeps,
} from '../../src/release/index.js';
import type { FixtureMode } from '../../src/fixtures/release-service/server.js';
import { ARTIFACTS, startFixture, type RunningFixture } from './release-fixture.js';
import { stubPdp, type StubDecision } from './stub-pdp.js';

export const POLICY_REVISION = '2026-12-26.1';

export const ALICE: Caller = { sub: 'alice', roles: ['operator'] }; // requester, tenant-a
export const BOB: Caller = { sub: 'bob', roles: ['approver'] }; // reviewer, tenant-a
export const ALICE_AS_APPROVER: Caller = { sub: 'alice', roles: ['operator', 'approver'] };
export const MALLORY: Caller = { sub: 'mallory', roles: ['operator', 'approver'] }; // tenant-b
export const NOBODY: Caller = { sub: 'nobody', roles: ['operator', 'approver', 'admin'] }; // not registered

/** What aegis.release answers for a well-formed, in-scope request. Rule semantics are tested in Rego. */
export function releasePolicy(_path: string, input: { action?: string }): StubDecision {
  const result = { policy_revision: POLICY_REVISION };
  if (input.action === 'deploy_release') {
    return { outcome: 'AWAIT_APPROVAL', policyId: 'aegis.release', ruleId: 'release-require-independent-approval', reason: 'A reviewer other than the requester must approve this exact plan', result };
  }
  if (input.action === 'restore_release') {
    return { outcome: 'ALLOW', policyId: 'aegis.release', ruleId: 'release-allow-authorized-recovery', reason: 'Restoring the previous release is part of the approved plan', result };
  }
  return { outcome: 'ALLOW', policyId: 'aegis.release', ruleId: 'release-allow-read', reason: 'Reading changes nothing', result };
}

export function deny(ruleId: string, reason = 'denied by policy'): StubDecision {
  return { outcome: 'DENY', policyId: 'aegis.release', ruleId, reason, result: { policy_revision: POLICY_REVISION } };
}

export const PDP_DOWN: StubDecision = {
  outcome: 'DENY', reason: 'Policy decision unavailable (unreachable)', failure: { kind: 'unreachable', detail: 'connect ECONNREFUSED' },
};

export interface Harness {
  service: GovernedReleaseService;
  running: RunningFixture;
  /** Replace what the policy decision point answers. */
  policy: { decide: (path: string, input: any) => StubDecision };
  pdpCalls: { path: string; input: any }[];
  pdp: ReturnType<typeof stubPdp>;
  clock: { now: Date };
  adapter: { current: ReleaseAdapter };
  request: (overrides?: Partial<ReleaseRequestInput>, caller?: Caller) => ReturnType<GovernedReleaseService['request']>;
  close: () => Promise<void>;
}

let counter = 0;

export function seedRegistry(at: string): void {
  for (const [id, tenant] of [['alice', 'tenant-a'], ['bob', 'tenant-a'], ['mallory', 'tenant-b']] as const) {
    upsertPrincipal({ principalId: id, tenantId: tenant, kind: 'user', status: 'active', displayName: `${id} (synthetic)`, scopes: [], delegators: [],
      roles: ['operator', 'approver', 'assessor', 'admin'], synthetic: true }, at); // every role here; each test's token narrows it
  }
  upsertPrincipal({
    principalId: 'release-agent', tenantId: 'tenant-a', kind: 'agent', status: 'active', displayName: 'Release agent (synthetic)',
    scopes: ['release:deploy:billing-api:staging'], delegators: ['alice'], synthetic: true,
  }, at);
  upsertPrincipal({
    principalId: 'release-agent-b', tenantId: 'tenant-b', kind: 'agent', status: 'active', displayName: 'Tenant B agent (synthetic)',
    scopes: ['release:deploy:billing-api:staging'], delegators: ['mallory'], synthetic: true,
  }, at);
  for (const tenantId of ['tenant-a', 'tenant-b']) {
    upsertTarget({
      tenantId, project: 'payments', service: 'billing-api', environment: 'staging',
      owner: 'payments-team', accountableTeam: 'platform-engineering',
      adapterId: RELEASE_ADAPTER_ID, adapterVersion: RELEASE_ADAPTER_VERSION,
      allowedArtifacts: [ARTIFACTS.current, ARTIFACTS.next, ARTIFACTS.hotfix],
      dependencies: [
        { service: 'ledger-api', relation: 'calls', owner: 'ledger-team', observedAt: '2026-12-22T08:00:00.000Z' },
        { service: 'invoice-worker', relation: 'is called by', owner: 'billing-team', observedAt: '2026-12-01T08:00:00.000Z' },
        { service: 'tax-rates', relation: 'reads from', owner: 'finance-data', observedAt: null },
      ],
      synthetic: true,
    }, at);
  }
}

export async function startHarness(mode: FixtureMode = 'healthy', options: Partial<ReleaseServiceDeps> = {}): Promise<Harness> {
  const dbPath = join(tmpdir(), `aegis-release-test-${randomUUID()}.db`);
  process.env['DATABASE_PATH'] = dbPath;
  resetConfig();
  runMigrations();

  const running = await startFixture(mode, 4000);
  const clock = { now: new Date('2026-12-22T10:00:00.000Z') };
  seedRegistry(clock.now.toISOString());

  const policy = { decide: releasePolicy as (path: string, input: any) => StubDecision };
  const pdp = stubPdp((path, input) => policy.decide(path, input));
  const adapter = {
    current: new HttpReleaseServiceAdapter({ baseUrl: running.url, credential: () => running.token, readTimeoutMs: 800, writeTimeoutMs: 300 }) as ReleaseAdapter,
  };
  const service = new GovernedReleaseService({
    pdp,
    adapterFor: () => adapter.current,
    now: () => clock.now,
    sleep: async () => undefined,
    verification: { windowMs: 40, intervalMs: 10 },
    inFlightGraceMs: 0,
    ...options,
  });

  return {
    service, running, policy, pdpCalls: pdp.calls, pdp, clock, adapter,
    request: (overrides = {}, caller = ALICE) => service.request(caller, {
      service: 'billing-api', environment: 'staging', artifact: ARTIFACTS.next, agentId: 'release-agent',
      idempotencyKey: `release-test-${++counter}-${randomUUID().slice(0, 8)}`, ...overrides,
    }),
    close: async () => {
      await running.stop();
      closeDatabase();
      if (existsSync(dbPath)) unlinkSync(dbPath);
      delete process.env['DATABASE_PATH'];
      resetConfig();
    },
  };
}

export type { PdpDecision };
