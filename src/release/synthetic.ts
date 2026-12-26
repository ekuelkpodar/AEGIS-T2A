/**
 * Synthetic registry data for the governed release demonstration and its
 * end-to-end test: two people, one agent and one staging target in a made-up
 * tenant. Nothing here describes a real person, system or artifact.
 */
import { RELEASE_ADAPTER_ID, RELEASE_ADAPTER_VERSION } from './adapter.js';
import { upsertPrincipal, upsertTarget } from './store.js';

const digest = (c: string): string => `sha256:${c.repeat(64)}`;

export const SYNTHETIC = {
  tenantId: 'acme-synthetic',
  requester: 'riley.requester',
  reviewer: 'sam.reviewer',
  agent: 'release-agent',
  readOnlyAgent: 'readonly-agent',
  project: 'payments',
  service: 'billing-api',
  environment: 'staging',
  artifacts: {
    current: { version: '1.4.2', digest: digest('a') },
    next: { version: '1.5.0', digest: digest('b') },
    hotfix: { version: '1.4.3', digest: digest('c') },
  },
} as const;

/** Refuses to run in production: this is test data. */
export function seedSyntheticReleaseRegistry(at: string): void {
  if (process.env['NODE_ENV'] === 'production') {
    throw new Error('Synthetic release data is never seeded in production');
  }
  const { tenantId } = SYNTHETIC;
  const user = { tenantId, kind: 'user' as const, status: 'active' as const, scopes: [], delegators: [], synthetic: true };
  upsertPrincipal({ ...user, principalId: SYNTHETIC.requester, displayName: 'Riley Requester (synthetic)', roles: ['operator', 'approver'] }, at);
  upsertPrincipal({ ...user, principalId: SYNTHETIC.reviewer, displayName: 'Sam Reviewer (synthetic)', roles: ['approver'] }, at);
  const agent = { tenantId, kind: 'agent' as const, status: 'active' as const, delegators: [SYNTHETIC.requester], synthetic: true };
  upsertPrincipal({
    ...agent, principalId: SYNTHETIC.agent, displayName: 'Release agent (synthetic)',
    scopes: [`release:deploy:${SYNTHETIC.service}:${SYNTHETIC.environment}`],
  }, at);
  upsertPrincipal({
    ...agent, principalId: SYNTHETIC.readOnlyAgent, displayName: 'Read-only agent (synthetic)',
    scopes: [`release:read:${SYNTHETIC.service}:${SYNTHETIC.environment}`],
  }, at);
  upsertTarget({
    tenantId, project: SYNTHETIC.project, service: SYNTHETIC.service, environment: SYNTHETIC.environment,
    owner: 'payments-team', accountableTeam: 'platform-engineering',
    adapterId: RELEASE_ADAPTER_ID, adapterVersion: RELEASE_ADAPTER_VERSION,
    allowedArtifacts: Object.values(SYNTHETIC.artifacts).map((a) => ({ ...a })),
    dependencies: [
      { service: 'ledger-api', relation: 'calls', owner: 'ledger-team', observedAt: at },
      { service: 'invoice-worker', relation: 'is called by', owner: 'billing-team', observedAt: null },
    ],
    synthetic: true,
  }, at);
}
