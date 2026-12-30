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
