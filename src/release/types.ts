/**
 * Types for governed releases (Enterprise M1).
 */

import { z } from 'zod';
import { ArtifactSchema } from './adapter.js';
import type { DeploymentCheck } from './deployment-check.js';

/** States of a governed operation. Terminal: denied, simulated, verified, failed, recovered, manual_review, canceled. */
export const OPERATION_STATES = [
  'pending_review', // planned and simulated; waiting for an independent reviewer
  'approved', // a reviewer approved this exact plan; nothing has been sent
  'denied', // policy, a reviewer or a pre-dispatch check refused it; nothing was sent
  'simulated', // a simulation-only run; nothing is ever sent
  'running', // durable intent recorded; the write is being sent
  'uncertain', // a write was sent and its outcome is not known
  'reconciling', // asking the provider what happened
  'verifying', // the provider accepted the write; reading state back
  'verified', // the expected version is running and healthy
  'failed', // the provider refused the write, or it was unhealthy and recovery was not authorized
  'recovering', // restoring the previous release
  'recovered', // the previous release is running and healthy again
  'manual_review', // a person must decide: conflict, missing state or unsuccessful recovery
  'canceled',
] as const;
export type OperationState = (typeof OPERATION_STATES)[number];

export const TERMINAL_STATES: readonly OperationState[] = [
  'denied', 'simulated', 'verified', 'failed', 'recovered', 'manual_review', 'canceled',
];

/** Why an operation is in its state, or why a call was refused. Stable codes. */
export type ReasonCode =
  | 'policy_denied'
  | 'rejected_by_reviewer'
  | 'plan_expired'
  | 'approval_expired'
  | 'approval_mismatch'
  | 'principal_inactive'
  | 'delegation_missing'
  | 'role_missing'
  | 'agent_credential_revoked'
  | 'agent_not_governed'
  | 'agent_not_active'
  | 'agent_review_overdue'
  | 'autonomy_exceeded'
  | 'over_agent_budget'
  | 'adapter_changed'
  | 'policy_changed'
  | 'target_changed'
  | 'artifact_not_allowed'
  | 'over_cost_ceiling'
  | 'provider_refused'
  | 'provider_unavailable'
  | 'outcome_unknown'
  | 'verification_unavailable'
  | 'unhealthy_recovery_not_authorized'
  | 'concurrent_change'
  | 'deployment_differs'
  | 'recovery_not_permitted'
  | 'recovery_outcome_unknown'
  | 'recovery_unverified'
  | 'recovery_refused';

export const ReleaseRequestSchema = z.object({
  service: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  environment: z.enum(['development', 'staging', 'production']),
  project: z.string().min(1).max(64).optional(),
  artifact: ArtifactSchema,
  agentId: z.string().min(1).max(128),
  /** Names the logical operation. The same key with the same request returns the same operation. */
  idempotencyKey: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{7,127}$/),
  mode: z.enum(['live', 'simulated']).default('live'),
  /** Restore the previous release if the new one is not healthy. Part of what the reviewer approves. */
  authorizeRecovery: z.boolean().default(true),
  costCeilingMinor: z.number().int().min(0).max(1_000_000).default(0),
  note: z.string().max(500).optional(),
  /**
   * The agent's own credential, when the agent requires one. Proof that the agent takes part;
   * never stored, and not part of what makes two requests the same.
   */
  agentCredential: z.string().min(1).max(4096).optional(),
  /**
   * A deployment on the target's source host that the requester says belongs to this release. A claim to be
   * checked, not an authority: once the release is verified, the commit that deployment deployed is read from
   * the source host and compared with the commit the registry records for the artifact.
   */
  deploymentId: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
}).strict();
export type ReleaseRequest = z.infer<typeof ReleaseRequestSchema>;
export type ReleaseRequestInput = z.input<typeof ReleaseRequestSchema>;

export interface Money {
  amountMinor: number;
  currency: string;
}

/** The typed plan a reviewer approves. Its canonical JSON is what the digest covers. */
export interface ReleasePlan {
  schema: 'aegis.release-plan/v1';
  operationKind: 'release.deploy';
  revision: number;
  tenantId: string;
  project: string;
  target: { service: string; environment: string; owner: string; accountableTeam: string };
  requesterId: string;
  agentId: string;
  adapter: { id: string; version: string };
  artifact: { version: string; digest: string };
  /**
   * The source commit the tenant's registry records for the artifact, when it records one. Taken from the registry
   * when the plan is built, never from the request; absent when the registry has none.
   */
  sourceCommit?: string;
  /** Where the registry says the target's source lives, when it says so. From the registry, never from the request. */
  sourceRepository?: { provider: 'github'; owner: string; repo: string };
  /** The deployment the requester named, as given. From the request: what it deployed is read and compared, never assumed. */
  deploymentId?: number;
  preconditions: {
    currentVersion: string;
    currentDigest: string;
    currentRevision: number;
    observedAt: string;
  };
  expectedEffects: { field: string; before: string; after: string }[];
  verification: { expectedVersion: string; expectedDigest: string; expectedHealth: 'healthy'; windowMs: number; intervalMs: number };
  recovery: {
    authorized: boolean;
    strategy: 'restore_previous_release';
    restoreArtifact: { version: string; digest: string };
    feasible: boolean;
    limitations: string[];
  };
  riskFactors: string[];
  estimatedCost: Money & { basis: string };
  costCeiling: Money;
  policy: { policyId: string; revision: string };
  createdAt: string;
  expiresAt: string;
}

export interface PolicyRecord {
  outcome: 'ALLOW' | 'AWAIT_APPROVAL' | 'DENY';
  policyId: string | null;
  revision: string | null;
  ruleId: string;
  ruleIds: string[];
  reason: string;
  evaluatedAt: string;
}

export interface DependencyObservation {
  service: string;
  relation: string;
  owner: string;
  observedAt: string | null;
}

export interface SimulationRecord {
  schema: 'aegis.release-simulation/v1';
  /** Always 0: a simulation only reads. */
  providerWrites: 0;
  observed: { version: string; digest: string; revision: number; health: 'healthy' | 'unhealthy' | 'unknown'; observedAt: string };
  diff: string[];
  dependencies: (DependencyObservation & { freshness: 'fresh' | 'stale' | 'unknown'; ageHours: number | null })[];
  unknowns: string[];
  recoveryFeasibility: { feasible: boolean; reason: string };
  reviewRequired: { required: boolean; reason: string; ruleId: string };
  /**
   * What relies on the service, as the tenant's registry recorded it when the release was requested: taken once,
   * so everyone who looks at this release sees the same reading. Absent on a release requested before this was
   * recorded, and when the reading failed (`unknowns` then says so). A short list is not "nothing else is affected".
   */
  reach?: ServiceReachRecord;
}

export interface ServiceReachRecord {
  schema: 'aegis.service-reach/v1';
  direction: 'dependents';
  /** Digest of the tenant's graph for this environment as it was read. */
  graphDigest: string;
  readAt: string;
  maxDepth: number;
  maxNodes: number;
  freshHours: number;
  visited: {
    service: string; depth: number; registered: boolean; owners: string[]; relation: string; freshness: 'fresh' | 'stale' | 'never_observed'; reachedBy: number;
    /** As recorded on the tenant's targets; empty when none is, which is not "none". */
    businessServices: string[]; sensitivities: string[];
    /** Set when the link that led here was recorded by an outside source ("import:<source>"), not by the registry. */
    source?: string;
  }[];
  /** Groups of service names that depend on each other in a circle. */
  cycles: string[][];
  unknowns: string[];
  complete: boolean;
}

/** What the provider returned for a write, without anything secret. */
export interface ReceiptRecord {
  providerKey: string;
  kind: 'deploy' | 'restore';
  adapter: { id: string; version: string };
  artifact: { version: string; digest: string };
  previousVersion: string;
  resultingRevision: number;
  acceptedAt: string;
  replayed: boolean;
  /** How AEGIS learned of it: the write's own answer, or a later lookup by provider key. */
  source: 'response' | 'reconciliation';
}

export interface VerificationRecord {
  result: 'verified' | 'unhealthy' | 'wrong_version' | 'concurrent_change' | 'unavailable';
  expectedVersion: string;
  observedVersion: string | null;
  observedRevision: number | null;
  observedHealth: 'healthy' | 'unhealthy' | null;
  checks: number;
  windowMs: number;
  verifiedAt: string;
}

export interface RecoveryRecord {
  result: 'recovered' | 'not_authorized' | 'conflict' | 'refused' | 'unknown' | 'unverified';
  restoredVersion: string | null;
  receipt: ReceiptRecord | null;
  verification: VerificationRecord | null;
  detail: string;
}

export interface OperationEvent {
  seq: number;
  type: string;
  occurredAt: string;
  actor: { id: string; type: 'user' | 'agent' | 'system' };
  payload: Record<string, unknown>;
  prevHash: string;
  recordHash: string;
  signature: string;
}

export interface ApprovalRecord {
  approvalId: string;
  operationId: string;
  tenantId: string;
  reviewerId: string;
  requesterId: string;
  agentId: string;
  decision: 'approved' | 'rejected';
  reason: string | null;
  planRevision: number;
  planDigest: string;
  target: string;
  artifactDigest: string;
  adapterId: string;
  adapterVersion: string;
  policyRevision: string;
  decidedAt: string;
  expiresAt: string;
  signature: string;
}

export interface OperationView {
  operationId: string;
  tenantId: string;
  kind: 'release.deploy';
  mode: 'live' | 'simulated';
  state: OperationState;
  reasonCode: ReasonCode | null;
  reasonDetail: string | null;
  requesterId: string;
  agentId: string;
  intentId: string | null;
  planId: string | null;
  plan: ReleasePlan;
  planDigest: string;
  diff: string[];
  policy: PolicyRecord;
  simulation: SimulationRecord;
  approval: ApprovalRecord | null;
  receipt: ReceiptRecord | null;
  verification: VerificationRecord | null;
  recovery: RecoveryRecord | null;
  /** The comparison of the named deployment with the registry's commit, once made; null before that or when no deployment was named. */
  deploymentCheck: DeploymentCheck | null;
  /** What the caller may do next, given the state. */
  nextSteps: string[];
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

const REASON_CODES = [
  'policy_denied', 'rejected_by_reviewer', 'plan_expired', 'approval_expired', 'approval_mismatch', 'principal_inactive', 'delegation_missing',
  'role_missing', 'agent_credential_revoked', 'agent_not_governed', 'agent_not_active', 'agent_review_overdue', 'autonomy_exceeded',
  'over_agent_budget', 'adapter_changed', 'policy_changed', 'target_changed', 'artifact_not_allowed', 'over_cost_ceiling', 'provider_refused',
  'provider_unavailable', 'outcome_unknown', 'verification_unavailable', 'unhealthy_recovery_not_authorized', 'concurrent_change',
  'deployment_differs', 'recovery_not_permitted', 'recovery_outcome_unknown', 'recovery_unverified', 'recovery_refused',
] as const satisfies readonly ReasonCode[];

const artifactRef = z.object({ version: z.string(), digest: z.string() }).strict();
const adapterRef = z.object({ id: z.string(), version: z.string() }).strict();
const money = { amountMinor: z.number(), currency: z.string() };
const receiptSchema = z.object({
  providerKey: z.string(), kind: z.enum(['deploy', 'restore']), adapter: adapterRef, artifact: artifactRef, previousVersion: z.string(),
  resultingRevision: z.number(), acceptedAt: z.string(), replayed: z.boolean(), source: z.enum(['response', 'reconciliation']),
}).strict();
const verificationSchema = z.object({
  result: z.enum(['verified', 'unhealthy', 'wrong_version', 'concurrent_change', 'unavailable']), expectedVersion: z.string(),
  observedVersion: z.string().nullable(), observedRevision: z.number().nullable(), observedHealth: z.enum(['healthy', 'unhealthy']).nullable(),
  checks: z.number(), windowMs: z.number(), verifiedAt: z.string(),
}).strict();

/**
 * A release as the API sends it, for the API reference. A test parses the server's real answers with it for a
 * release waiting for review, a simulated one, a verified one and a recovered one. Not answered in that test,
 * and so described from the types alone: a `deploymentCheck` that is not null, and a `plan` that names a
 * source commit, a source repository or a deployment. No field is taken that is not named here.
 */
export const OperationViewSchema = z.object({
  operationId: z.string(),
  tenantId: z.string(),
  kind: z.literal('release.deploy'),
  mode: z.enum(['live', 'simulated']),
  state: z.enum(OPERATION_STATES),
  reasonCode: z.enum(REASON_CODES).nullable(),
  reasonDetail: z.string().nullable(),
  requesterId: z.string(),
  agentId: z.string(),
  intentId: z.string().nullable(),
  planId: z.string().nullable(),
  plan: z.object({
    schema: z.literal('aegis.release-plan/v1'),
    operationKind: z.literal('release.deploy'),
    revision: z.number(),
    tenantId: z.string(),
    project: z.string(),
    target: z.object({ service: z.string(), environment: z.string(), owner: z.string(), accountableTeam: z.string() }).strict(),
    requesterId: z.string(),
    agentId: z.string(),
    adapter: adapterRef,
    artifact: artifactRef,
    sourceCommit: z.string().optional(),
    sourceRepository: z.object({ provider: z.literal('github'), owner: z.string(), repo: z.string() }).strict().optional(),
    deploymentId: z.number().optional(),
    preconditions: z.object({ currentVersion: z.string(), currentDigest: z.string(), currentRevision: z.number(), observedAt: z.string() }).strict(),
    expectedEffects: z.array(z.object({ field: z.string(), before: z.string(), after: z.string() }).strict()),
    verification: z.object({ expectedVersion: z.string(), expectedDigest: z.string(), expectedHealth: z.literal('healthy'), windowMs: z.number(), intervalMs: z.number() }).strict(),
    recovery: z.object({
      authorized: z.boolean(), strategy: z.literal('restore_previous_release'), restoreArtifact: artifactRef, feasible: z.boolean(), limitations: z.array(z.string()),
    }).strict(),
    riskFactors: z.array(z.string()),
    estimatedCost: z.object({ ...money, basis: z.string() }).strict(),
    costCeiling: z.object(money).strict(),
    policy: z.object({ policyId: z.string(), revision: z.string() }).strict(),
    createdAt: z.string(),
    expiresAt: z.string(),
  }).strict(),
  planDigest: z.string(),
  diff: z.array(z.string()),
  policy: z.object({
    outcome: z.enum(['ALLOW', 'AWAIT_APPROVAL', 'DENY']), policyId: z.string().nullable(), revision: z.string().nullable(), ruleId: z.string(),
    ruleIds: z.array(z.string()), reason: z.string(), evaluatedAt: z.string(),
  }).strict(),
  simulation: z.object({
    schema: z.literal('aegis.release-simulation/v1'),
    providerWrites: z.literal(0),
    observed: z.object({ version: z.string(), digest: z.string(), revision: z.number(), health: z.enum(['healthy', 'unhealthy', 'unknown']), observedAt: z.string() }).strict(),
    diff: z.array(z.string()),
    dependencies: z.array(z.object({
      service: z.string(), relation: z.string(), owner: z.string(), observedAt: z.string().nullable(),
      freshness: z.enum(['fresh', 'stale', 'unknown']), ageHours: z.number().nullable(),
    }).strict()),
    unknowns: z.array(z.string()),
    recoveryFeasibility: z.object({ feasible: z.boolean(), reason: z.string() }).strict(),
    reviewRequired: z.object({ required: z.boolean(), reason: z.string(), ruleId: z.string() }).strict(),
    reach: z.object({
      schema: z.literal('aegis.service-reach/v1'), direction: z.literal('dependents'), graphDigest: z.string(), readAt: z.string(),
      maxDepth: z.number(), maxNodes: z.number(), freshHours: z.number(),
      visited: z.array(z.object({
        service: z.string(), depth: z.number(), registered: z.boolean(), owners: z.array(z.string()), relation: z.string(),
        freshness: z.enum(['fresh', 'stale', 'never_observed']), reachedBy: z.number(), businessServices: z.array(z.string()),
        sensitivities: z.array(z.string()), source: z.string().optional(),
      }).strict()),
      cycles: z.array(z.array(z.string())), unknowns: z.array(z.string()), complete: z.boolean(),
    }).strict().optional(),
  }).strict(),
  approval: z.object({
    approvalId: z.string(), operationId: z.string(), tenantId: z.string(), reviewerId: z.string(), requesterId: z.string(), agentId: z.string(),
    decision: z.enum(['approved', 'rejected']), reason: z.string().nullable(), planRevision: z.number(), planDigest: z.string(), target: z.string(),
    artifactDigest: z.string(), adapterId: z.string(), adapterVersion: z.string(), policyRevision: z.string(), decidedAt: z.string(),
    expiresAt: z.string(), signature: z.string(),
  }).strict().nullable(),
  receipt: receiptSchema.nullable(),
  verification: verificationSchema.nullable(),
  recovery: z.object({
    result: z.enum(['recovered', 'not_authorized', 'conflict', 'refused', 'unknown', 'unverified']), restoredVersion: z.string().nullable(),
    receipt: receiptSchema.nullable(), verification: verificationSchema.nullable(), detail: z.string(),
  }).strict().nullable(),
  deploymentCheck: z.union([
    z.object({
      outcome: z.enum(['matches', 'differs']), expectedCommit: z.string(), deployedCommit: z.string(), deploymentId: z.number(),
      environment: z.string().nullable(), latestStatus: z.object({ state: z.string(), at: z.string() }).strict().nullable(),
    }).strict(),
    z.object({ outcome: z.literal('not_checked'), reason: z.string(), code: z.string().optional() }).strict(),
  ]).nullable(),
  nextSteps: z.array(z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
  expiresAt: z.string(),
}).strict();

/**
 * What `GET /operations/outcomes` answers, for the API reference: one tenant's releases counted by how they
 * ended. A simulated release is counted as simulated and never as an outcome. A test parses the real answer.
 */
export const OutcomesAnswerSchema = z.object({
  outcomes: z.object({
    tenantId: z.string(),
    byState: z.array(z.object({ mode: z.enum(['live', 'simulated']), state: z.enum(OPERATION_STATES), count: z.number() }).strict()),
    liveOperations: z.number(),
    simulatedOperations: z.number(),
    verifiedLiveOutcomes: z.number(),
    recoveredLiveOutcomes: z.number(),
    failedLiveOutcomes: z.number(),
    unknownOutcomes: z.number(),
    countedOutcomes: z.number(),
  }).strict(),
}).strict();

export class ReleaseError extends Error {
  constructor(
    readonly code:
      | 'unknown_principal' | 'forbidden' | 'unknown_target' | 'ambiguous_target' | 'unknown_agent'
      | 'invalid_request' | 'idempotency_conflict' | 'not_found' | 'self_review' | 'digest_mismatch'
      | 'already_decided' | 'invalid_state' | 'simulation_only' | 'approval_required' | 'plan_expired'
      | 'policy_unavailable' | 'provider_unavailable' | 'evidence_unavailable' | 'capability_unavailable'
      | 'conflict' | 'agent_credential_invalid',
    readonly httpStatus: number,
    message: string,
  ) {
    super(message);
    this.name = 'ReleaseError';
  }
}
