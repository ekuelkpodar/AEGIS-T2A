/**
 * Governed releases (Enterprise M1).
 */
export * from './adapter.js';
export * from './types.js';
export { planDigest, describePlan } from './plan.js';
export { checkDeployment, type DeploymentCheck, type DeploymentReader, type DeploymentReads } from './deployment-check.js';
export { redact, redactText, REDACTED } from './redact.js';
export { GovernedReleaseService, RELEASE_POLICY_PATH, type Caller, type ReleaseServiceDeps } from './service.js';
export {
  exportReleaseEvidence, verifyReleaseEvidence, evidenceDigest,
  type ReleaseEvidencePackage, type EvidenceVerification,
} from './evidence.js';
export {
  upsertPrincipal, upsertTarget, getPrincipal, setPrincipalStatus, findTargets,
  type GovernedPrincipal, type ReleaseTarget, type OutcomeCounts,
} from './store.js';
export {
  TenantRegistry, bootstrapTenant, setPrincipalRoles, setTenantStatus, PROPOSAL_TTL_MS, type RegistryProposal, getTenant, listRegistryEvents, checkRegistryChain,
  type Tenant, type RegistryEvent, type RegistryCaller,
} from './registry.js';
export { verifyAgentCredential, AGENT_CREDENTIAL_DEFAULT_TTL_MS, AGENT_CREDENTIAL_MAX_TTL_MS, type AgentCredentialRecord } from './agent-credentials.js';
export { getAgentRecord, agentStandingProblem, type AgentRecord } from './agent-records.js';
export { agentInventory, AgentInventorySchema, type AgentInventory, type AgentInventoryEntry, type AgentGap } from './agent-inventory.js';
export { RegistryBoundPolicy, registrySnapshot, REGISTRY_DATA_ROOT, REGISTRY_NOT_CURRENT_RULE, type RegistrySnapshot } from './registry-publication.js';
export { DelegationService, delegationAuthority, effectiveGrantScopes, MAX_DELEGATION_DEPTH, MAX_DELEGATION_TTL_MS, type DelegationGrant } from './delegation.js';
export { TenantPolicyService, getTenantPolicy, POLICY_CHANGE_TTL_MS, type TenantPolicy, type PolicyChange } from './tenant-policy.js';
