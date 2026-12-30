/**
 * Storage for governed releases (Enterprise M1): principals, targets,
 * operations, approvals, write attempts and the signed event timeline.
 * Every read that returns tenant data takes the tenant as an argument.
 */

import { execute, queryAll, queryOne, transaction } from '../core/database.js';
import { canonicalJson, computePlanChecksum, sha256, sign, signObject } from '../core/crypto.js';
import { generateIntentId, generatePlanId, generateStepId } from '../core/ids.js';
import type { PlanManifest, PlanStep, TypedIntent } from '../core/types.js';
import { redact } from './redact.js';
import { RELEASE_ADAPTER_ID } from './adapter.js';
import type {
  ApprovalRecord, DependencyObservation, OperationEvent, OperationState, PolicyRecord, ReasonCode,
  ReceiptRecord, RecoveryRecord, ReleasePlan, SimulationRecord, VerificationRecord,
} from './types.js';

export const GENESIS_HASH = '0'.repeat(64);

export interface GovernedPrincipal {
  principalId: string;
  tenantId: string;
  kind: 'user' | 'agent';
  status: 'active' | 'suspended';
  displayName: string | null;
  /** Agents: what the agent may do. */
  scopes: string[];
  /** Agents: the users who may act through it. */
  delegators: string[];
  /** Agents: the user accountable for it. */
  ownerId?: string | null;
  /** Users: the roles the tenant grants. A role in a token counts only if it is also here. Always set when read. */
  roles?: string[];
  /** When the principal was retired. A retired principal is also suspended, for good. */
  retiredAt?: string | null;
  /** Agents: a release request through this agent must carry the agent's own credential. */
  credentialRequired?: boolean;
  synthetic: boolean;
}

export interface ReleaseTarget {
  tenantId: string;
  project: string;
  service: string;
  environment: string;
  owner: string;
  accountableTeam: string;
  adapterId: string;
  adapterVersion: string;
  /** `commit`: the source commit the artifact was built from, when the tenant recorded one. */
  allowedArtifacts: { version: string; digest: string; commit?: string | undefined }[];
  dependencies: DependencyObservation[];
  synthetic: boolean;
  /** Where the target's source lives, when the tenant recorded it. Set by an administrator in the registry. */
  sourceRepository?: SourceRepository | undefined;
  /** The business service this target is part of, when the tenant's administrator recorded one. */
  businessService?: string | undefined;
  /** The tenant's own sensitivity label for it, when recorded. Absent means not recorded, never "not sensitive". */
  sensitivity?: string | undefined;
}
export interface SourceRepository { provider: 'github'; owner: string; repo: string }
/** The stored column as a value: absent when nothing is recorded. */
export function sourceRepositoryOf(row: Record<string, unknown>): { sourceRepository?: SourceRepository; businessService?: string; sensitivity?: string } {
  const stored = row['source_repository'];
  const businessService = row['business_service'];
  const sensitivity = row['sensitivity'];
  return {
    ...(typeof stored === 'string' ? { sourceRepository: JSON.parse(stored) as SourceRepository } : {}),
    ...(typeof businessService === 'string' ? { businessService } : {}),
    ...(typeof sensitivity === 'string' ? { sensitivity } : {}),
  };
}

export interface OperationRow {
  operationId: string;
  tenantId: string;
  mode: 'live' | 'simulated';
  idempotencyKey: string;
  requestHash: string;
  requesterId: string;
  agentId: string;
  intentId: string | null;
  planId: string | null;
  planRevision: number;
  planDigest: string;
  plan: ReleasePlan;
  state: OperationState;
  reasonCode: ReasonCode | null;
  reasonDetail: string | null;
  policy: PolicyRecord;
  simulation: SimulationRecord;
  receipt: ReceiptRecord | null;
  verification: VerificationRecord | null;
  recovery: RecoveryRecord | null;
  outcomeCounted: boolean;
  rowVersion: number;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface AttemptRow {
  attemptId: number;
  operationId: string;
  kind: 'deploy' | 'restore';
  providerKey: string;
  status: 'intent_recorded' | 'accepted' | 'refused' | 'not_sent' | 'unknown';
  request: Record<string, unknown>;
  receipt: ReceiptRecord | null;
  createdAt: string;
  updatedAt: string;
}

const json = <T>(text: string | null): T | null => (text === null ? null : (JSON.parse(text) as T));

// ---------------------------------------------------------------------------
// Principals and targets
// ---------------------------------------------------------------------------

export function upsertPrincipal(p: GovernedPrincipal, at: string): void {
  execute(
    `INSERT INTO governed_principals
       (principal_id, tenant_id, kind, status, display_name, scopes, delegators, roles, synthetic, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(principal_id) DO UPDATE SET
       status = excluded.status, display_name = excluded.display_name, scopes = excluded.scopes,
       delegators = excluded.delegators, roles = excluded.roles, updated_at = excluded.updated_at
     WHERE governed_principals.tenant_id = excluded.tenant_id AND governed_principals.kind = excluded.kind
       AND governed_principals.retired_at IS NULL`,
    [p.principalId, p.tenantId, p.kind, p.status, p.displayName, JSON.stringify(p.scopes), JSON.stringify(p.delegators), JSON.stringify(p.kind === 'user' ? [...new Set(p.roles ?? [])].sort() : []), p.synthetic ? 1 : 0, at, at],
  );
}

export function getPrincipal(principalId: string): GovernedPrincipal | null {
  const row = queryOne<Record<string, unknown>>('SELECT * FROM governed_principals WHERE principal_id = ?', [principalId]);
  if (!row) return null;
  return {
    principalId: row['principal_id'] as string,
    tenantId: row['tenant_id'] as string,
    kind: row['kind'] as 'user' | 'agent',
    status: row['status'] as 'active' | 'suspended',
    displayName: (row['display_name'] as string | null) ?? null,
    scopes: JSON.parse(row['scopes'] as string) as string[],
    delegators: JSON.parse(row['delegators'] as string) as string[],
    ownerId: (row['owner_id'] as string | null | undefined) ?? null,
    roles: JSON.parse((row['roles'] as string | undefined) ?? '[]') as string[],
    retiredAt: (row['retired_at'] as string | null | undefined) ?? null,
    credentialRequired: row['credential_required'] === 1,
    synthetic: row['synthetic'] === 1,
  };
}

export const REGISTRY_ROLES = ['operator', 'approver', 'assessor', 'policy_author', 'admin'] as const;
export type RegistryRole = (typeof REGISTRY_ROLES)[number];

/**
 * Whether a principal holds a role in its tenant's registry. As with token
 * roles, `admin` stands for every role.
 */
export function holdsRole(principal: Pick<GovernedPrincipal, 'kind' | 'roles'> | null, role: RegistryRole): boolean {
  if (!principal || principal.kind !== 'user') return false;
  const roles = principal.roles ?? [];
  return roles.includes(role) || roles.includes('admin');
}

/** Suspend or reactivate a principal within its own tenant. Returns false when there is no such principal there. */
export function setPrincipalStatus(tenantId: string, principalId: string, status: 'active' | 'suspended', at: string): boolean {
  return execute(
    'UPDATE governed_principals SET status = ?, updated_at = ? WHERE principal_id = ? AND tenant_id = ? AND retired_at IS NULL',
    [status, at, principalId, tenantId],
  ).changes === 1;
}

export function upsertTarget(t: ReleaseTarget, at: string): void {
  execute(
    `INSERT INTO release_targets
       (tenant_id, project, service, environment, owner, accountable_team, adapter_id, adapter_version,
        allowed_artifacts, dependencies, synthetic, created_at, updated_at, source_repository, business_service, sensitivity)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(tenant_id, project, service, environment) DO UPDATE SET
       owner = excluded.owner, accountable_team = excluded.accountable_team, adapter_id = excluded.adapter_id,
       adapter_version = excluded.adapter_version, allowed_artifacts = excluded.allowed_artifacts,
       dependencies = excluded.dependencies, updated_at = excluded.updated_at, source_repository = excluded.source_repository,
       business_service = excluded.business_service, sensitivity = excluded.sensitivity`,
    [
      t.tenantId, t.project, t.service, t.environment, t.owner, t.accountableTeam, t.adapterId, t.adapterVersion,
      JSON.stringify(t.allowedArtifacts), JSON.stringify(t.dependencies), t.synthetic ? 1 : 0, at, at,
      t.sourceRepository ? JSON.stringify(t.sourceRepository) : null, t.businessService ?? null, t.sensitivity ?? null,
    ],
  );
}

/** Who owns and answers for each target of one tenant, with when the record last changed. */
export function listTargetOwnersOfTenant(tenantId: string, environment?: string): { service: string; environment: string; project: string; owner: string; accountableTeam: string; updatedAt: string }[] {
  return queryAll<Record<string, unknown>>(
    `SELECT service, environment, project, owner, accountable_team, updated_at FROM release_targets
      WHERE tenant_id = ? ${environment === undefined ? '' : 'AND environment = ?'} ORDER BY environment, service, project`,
    environment === undefined ? [tenantId] : [tenantId, environment],
  ).map((row) => ({
    service: row['service'] as string, environment: row['environment'] as string, project: row['project'] as string,
    owner: row['owner'] as string, accountableTeam: row['accountable_team'] as string, updatedAt: row['updated_at'] as string,
  }));
}

/** The principals of one tenant as far as ownership and standing delegation go. No credential and no scope is read. */
export function listPrincipalLinksOfTenant(tenantId: string): { principalId: string; kind: 'user' | 'agent'; status: 'active' | 'suspended'; retired: boolean; ownerId: string | null; delegators: string[]; updatedAt: string }[] {
  return queryAll<Record<string, unknown>>(
    'SELECT principal_id, kind, status, retired_at, owner_id, delegators, updated_at FROM governed_principals WHERE tenant_id = ? ORDER BY principal_id', [tenantId],
  ).map((row) => ({
    principalId: row['principal_id'] as string, kind: row['kind'] as 'user' | 'agent', status: row['status'] as 'active' | 'suspended',
    retired: typeof row['retired_at'] === 'string', ownerId: (row['owner_id'] as string | null) ?? null,
    delegators: JSON.parse(row['delegators'] as string) as string[], updatedAt: row['updated_at'] as string,
  }));
}

/** Every target of one tenant, in a fixed order. `environment` narrows it. */
export function listTargetsOfTenant(tenantId: string, environment?: string): ReleaseTarget[] {
  const rows = queryAll<Record<string, unknown>>(
    `SELECT * FROM release_targets WHERE tenant_id = ? ${environment === undefined ? '' : 'AND environment = ?'} ORDER BY environment, service, project`,
    environment === undefined ? [tenantId] : [tenantId, environment],
  );
  return rows.map((row) => ({
    tenantId: row['tenant_id'] as string, project: row['project'] as string, service: row['service'] as string,
    environment: row['environment'] as string, owner: row['owner'] as string, accountableTeam: row['accountable_team'] as string,
    adapterId: row['adapter_id'] as string, adapterVersion: row['adapter_version'] as string,
    allowedArtifacts: JSON.parse(row['allowed_artifacts'] as string) as ReleaseTarget['allowedArtifacts'],
    dependencies: JSON.parse(row['dependencies'] as string) as DependencyObservation[],
    synthetic: row['synthetic'] === 1,
    ...sourceRepositoryOf(row),
  }));
}

export function findTargets(tenantId: string, service: string, environment: string, project?: string): ReleaseTarget[] {
  const rows = queryAll<Record<string, unknown>>(
    `SELECT * FROM release_targets WHERE tenant_id = ? AND service = ? AND environment = ?
       ${project === undefined ? '' : 'AND project = ?'} ORDER BY project`,
    project === undefined ? [tenantId, service, environment] : [tenantId, service, environment, project],
  );
  return rows.map((row) => ({
    tenantId: row['tenant_id'] as string,
    project: row['project'] as string,
    service: row['service'] as string,
    environment: row['environment'] as string,
    owner: row['owner'] as string,
    accountableTeam: row['accountable_team'] as string,
    adapterId: row['adapter_id'] as string,
    adapterVersion: row['adapter_version'] as string,
    allowedArtifacts: JSON.parse(row['allowed_artifacts'] as string) as ReleaseTarget['allowedArtifacts'],
    dependencies: JSON.parse(row['dependencies'] as string) as DependencyObservation[],
    synthetic: row['synthetic'] === 1,
    ...sourceRepositoryOf(row),
  }));
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

function toOperation(row: Record<string, unknown>): OperationRow {
  return {
    operationId: row['operation_id'] as string,
    tenantId: row['tenant_id'] as string,
    mode: row['mode'] as 'live' | 'simulated',
    idempotencyKey: row['idempotency_key'] as string,
    requestHash: row['request_hash'] as string,
    requesterId: row['requester_id'] as string,
    agentId: row['agent_id'] as string,
    intentId: (row['intent_id'] as string | null) ?? null,
    planId: (row['plan_id'] as string | null) ?? null,
    planRevision: row['plan_revision'] as number,
    planDigest: row['plan_digest'] as string,
    plan: JSON.parse(row['plan'] as string) as ReleasePlan,
    state: row['state'] as OperationState,
    reasonCode: (row['reason_code'] as ReasonCode | null) ?? null,
    reasonDetail: (row['reason_detail'] as string | null) ?? null,
    policy: JSON.parse(row['policy'] as string) as PolicyRecord,
    simulation: JSON.parse(row['simulation'] as string) as SimulationRecord,
    receipt: json<ReceiptRecord>(row['receipt'] as string | null),
    verification: json<VerificationRecord>(row['verification'] as string | null),
    recovery: json<RecoveryRecord>(row['recovery'] as string | null),
    outcomeCounted: row['outcome_counted'] === 1,
    rowVersion: row['row_version'] as number,
    createdAt: row['created_at'] as string,
    updatedAt: row['updated_at'] as string,
    expiresAt: row['expires_at'] as string,
  };
}

/** An operation, only if it belongs to `tenantId`. */
export function getOperation(tenantId: string, operationId: string): OperationRow | null {
  const row = queryOne<Record<string, unknown>>(
    'SELECT * FROM governed_operations WHERE operation_id = ? AND tenant_id = ?', [operationId, tenantId],
  );
  return row ? toOperation(row) : null;
}

export function getOperationByIdempotencyKey(tenantId: string, key: string): OperationRow | null {
  const row = queryOne<Record<string, unknown>>(
    'SELECT * FROM governed_operations WHERE tenant_id = ? AND idempotency_key = ?', [tenantId, key],
  );
  return row ? toOperation(row) : null;
}

/** Whether a plan id belongs to a governed operation, in any tenant. Used to keep it away from the generic engine. */
export function isGovernedPlan(planId: string): boolean {
  return queryOne('SELECT 1 AS x FROM governed_operations WHERE plan_id = ?', [planId]) !== undefined;
}

export function getOperationByPlanId(tenantId: string, planId: string): OperationRow | null {
  const row = queryOne<Record<string, unknown>>(
    'SELECT * FROM governed_operations WHERE plan_id = ? AND tenant_id = ?', [planId, tenantId],
  );
  return row ? toOperation(row) : null;
}

export function listOperations(tenantId: string, filter: { states?: OperationState[]; limit?: number } = {}): OperationRow[] {
  const states = filter.states ?? [];
  const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
  const rows = queryAll<Record<string, unknown>>(
    `SELECT * FROM governed_operations WHERE tenant_id = ?
       ${states.length ? `AND state IN (${states.map(() => '?').join(',')})` : ''}
     ORDER BY created_at DESC, operation_id DESC LIMIT ?`,
    [tenantId, ...states, limit],
  );
  return rows.map(toOperation);
}

export interface NewOperation {
  operationId: string;
  tenantId: string;
  mode: 'live' | 'simulated';
  idempotencyKey: string;
  requestHash: string;
  requesterId: string;
  agentId: string;
  plan: ReleasePlan;
  planDigest: string;
  state: OperationState;
  reasonCode: ReasonCode | null;
  reasonDetail: string | null;
  policy: PolicyRecord;
  simulation: SimulationRecord;
  nlText: string;
  at: string;
}

export interface NewEvent {
  type: string;
  actor: { id: string; type: 'user' | 'agent' | 'system' };
  payload: Record<string, unknown>;
}

/**
 * Store a new operation with its intent and plan rows (so the existing
 * /intents and /plans reads show it) and its first events, in one transaction.
 */
export function insertOperation(op: NewOperation, events: NewEvent[]): { intentId: string; planId: string } {
  const intentId = generateIntentId();
  const planId = generatePlanId();
  const { plan } = op;

  const intent: TypedIntent = {
    intentId,
    userId: op.requesterId,
    timestamp: op.at,
    nlText: op.nlText,
    actionType: 'release.deploy',
    riskLevel: 'high',
    sensitivity: 'internal',
    budget: { currency: plan.costCeiling.currency, limit: Math.max(plan.costCeiling.amountMinor / 100, 0.01), spent: 0 },
    requiredCapabilities: [`release:deploy:${plan.target.service}:${plan.target.environment}`],
    sideEffect: op.mode === 'live',
    idempotencyKey: op.idempotencyKey,
    policyStatus: op.state === 'denied' ? 'denied' : 'pending',
    approvalRequired: true,
    confidence: 1,
    metadata: { parsingMethod: 'structured', governedOperationId: op.operationId, tenantId: op.tenantId, mode: op.mode },
  };

  const step = (sequenceNumber: number, action: string, description: string, sideEffect: boolean, parameters: Record<string, unknown>): PlanStep => ({
    stepId: generateStepId(),
    planId,
    sequenceNumber,
    action,
    description,
    toolAdapter: RELEASE_ADAPTER_ID,
    parameters,
    targetResource: `${plan.target.service}/${plan.target.environment}`,
    sideEffect,
    dependencies: [],
    requiredCapabilities: [],
    idempotencyKey: `${op.operationId}-${action}`,
    estimatedCost: 0,
    estimatedDuration: plan.verification.windowMs,
    riskLevel: sideEffect ? 'high' : 'low',
    approvalRequired: sideEffect,
    timeout: 60000,
  });
  const steps = [
    step(0, 'read_release', 'Check the service is still at the planned version and revision', false, { expectedRevision: plan.preconditions.currentRevision }),
    step(1, 'deploy_release', `Apply ${plan.artifact.version}`, true, { artifact: plan.artifact, expectedRevision: plan.preconditions.currentRevision }),
    step(2, 'verify_release', `Read back version ${plan.artifact.version} and healthy status`, false, { expectedVersion: plan.artifact.version }),
  ];
  steps[1]!.dependencies = [steps[0]!.stepId];
  steps[2]!.dependencies = [steps[1]!.stepId];
  if (plan.recovery.authorized) {
    steps[1]!.compensationAction = {
      action: 'restore_release',
      toolAdapter: RELEASE_ADAPTER_ID,
      parameters: { artifact: plan.recovery.restoreArtifact },
      idempotencyKey: `${op.operationId}-restore_release`,
    };
  }
  const manifest: PlanManifest = {
    planId, intentId, version: plan.revision, createdAt: op.at, updatedAt: op.at, steps,
    totalEstimatedCost: 0, totalEstimatedDuration: plan.verification.windowMs,
    riskLevel: 'high', approvalRequired: true, checksum: '', signature: undefined,
  };
  manifest.checksum = computePlanChecksum(manifest);
  manifest.signature = signObject(manifest);

  transaction(() => {
    execute(
      `INSERT INTO intents
         (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, policy_status, confidence, created_at, updated_at, tenant_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT tenant_id FROM governed_principals WHERE principal_id = ? AND kind = 'user'))`,
      [intentId, intent.userId, intent.nlText, JSON.stringify(intent), intent.riskLevel, intent.sensitivity,
        JSON.stringify(intent.budget), intent.policyStatus, intent.confidence, op.at, op.at, intent.userId],
    );
    execute(
      `INSERT INTO plans
         (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration,
          risk_level, approval_required, checksum, signature, created_at, updated_at, tenant_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT tenant_id FROM intents WHERE intent_id = ?))`,
      [planId, intentId, manifest.version, JSON.stringify(steps), 0, manifest.totalEstimatedDuration,
        'high', 1, manifest.checksum, manifest.signature ?? null, op.at, op.at, intentId],
    );
    execute(
      `INSERT INTO governed_operations
         (operation_id, tenant_id, kind, mode, idempotency_key, request_hash, requester_id, agent_id, intent_id, plan_id,
          plan_revision, plan_digest, plan, state, reason_code, reason_detail, policy, simulation,
          created_at, updated_at, expires_at)
       VALUES (?, ?, 'release.deploy', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [op.operationId, op.tenantId, op.mode, op.idempotencyKey, op.requestHash, op.requesterId, op.agentId, intentId, planId,
        plan.revision, op.planDigest, canonicalJson(plan), op.state, op.reasonCode, op.reasonDetail,
        JSON.stringify(op.policy), JSON.stringify(op.simulation), op.at, op.at, plan.expiresAt],
    );
    for (const event of events) appendEventInTransaction(op.operationId, op.tenantId, event, op.at);
  });
  return { intentId, planId };
}

export interface TransitionPatch {
  state: OperationState;
  reasonCode?: ReasonCode | null;
  reasonDetail?: string | null;
  receipt?: ReceiptRecord;
  verification?: VerificationRecord;
  recovery?: RecoveryRecord;
  /** Count this operation's outcome. Only the first such transition counts. */
  countOutcome?: boolean;
}

/**
 * Move an operation from one of `from` to `patch.state` and append `events`,
 * atomically. Returns null when the operation is no longer in one of `from`
 * (someone else moved it), in which case nothing is written.
 */
export function transitionOperation(
  tenantId: string, operationId: string, from: OperationState[], patch: TransitionPatch, events: NewEvent[], at: string,
  alsoInTransaction?: () => void,
): { counted: boolean } | null {
  return transaction(() => {
    const sets = ['state = ?', 'reason_code = ?', 'reason_detail = ?', 'row_version = row_version + 1', 'updated_at = ?'];
    const values: unknown[] = [patch.state, patch.reasonCode ?? null, patch.reasonDetail ?? null, at];
    for (const [column, value] of [['receipt', patch.receipt], ['verification', patch.verification], ['recovery', patch.recovery]] as const) {
      if (value !== undefined) {
        sets.push(`${column} = ?`);
        values.push(JSON.stringify(redact(value)));
      }
    }
    const moved = execute(
      `UPDATE governed_operations SET ${sets.join(', ')}
       WHERE operation_id = ? AND tenant_id = ? AND state IN (${from.map(() => '?').join(',')})`,
      [...values, operationId, tenantId, ...from],
    ).changes === 1;
    if (!moved) return null;
    let counted = false;
    if (patch.countOutcome) {
      counted = execute(
        'UPDATE governed_operations SET outcome_counted = 1 WHERE operation_id = ? AND outcome_counted = 0', [operationId],
      ).changes === 1;
    }
    alsoInTransaction?.();
    for (const event of events) appendEventInTransaction(operationId, tenantId, event, at);
    return { counted };
  });
}

// ---------------------------------------------------------------------------
// Approvals and attempts
// ---------------------------------------------------------------------------

/** The fields an approval's signature covers. */
export function approvalSigningPayload(a: Omit<ApprovalRecord, 'signature'>): Record<string, unknown> {
  return { ...a };
}

export function insertApprovalInTransaction(a: ApprovalRecord): void {
  execute(
    `INSERT INTO operation_approvals
       (approval_id, operation_id, tenant_id, reviewer_id, requester_id, agent_id, decision, reason, plan_revision,
        plan_digest, target, artifact_digest, adapter_id, adapter_version, policy_revision, decided_at, expires_at, signature)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [a.approvalId, a.operationId, a.tenantId, a.reviewerId, a.requesterId, a.agentId, a.decision, a.reason, a.planRevision,
      a.planDigest, a.target, a.artifactDigest, a.adapterId, a.adapterVersion, a.policyRevision, a.decidedAt, a.expiresAt, a.signature],
  );
}

export function getApproval(tenantId: string, operationId: string): ApprovalRecord | null {
  const row = queryOne<Record<string, unknown>>(
    'SELECT * FROM operation_approvals WHERE operation_id = ? AND tenant_id = ?', [operationId, tenantId],
  );
  if (!row) return null;
  return {
    approvalId: row['approval_id'] as string,
    operationId: row['operation_id'] as string,
    tenantId: row['tenant_id'] as string,
    reviewerId: row['reviewer_id'] as string,
    requesterId: row['requester_id'] as string,
    agentId: row['agent_id'] as string,
    decision: row['decision'] as 'approved' | 'rejected',
    reason: (row['reason'] as string | null) ?? null,
    planRevision: row['plan_revision'] as number,
    planDigest: row['plan_digest'] as string,
    target: row['target'] as string,
    artifactDigest: row['artifact_digest'] as string,
    adapterId: row['adapter_id'] as string,
    adapterVersion: row['adapter_version'] as string,
    policyRevision: row['policy_revision'] as string,
    decidedAt: row['decided_at'] as string,
    expiresAt: row['expires_at'] as string,
    signature: row['signature'] as string,
  };
}

export function insertAttemptInTransaction(
  operationId: string, tenantId: string, kind: 'deploy' | 'restore', providerKey: string, request: Record<string, unknown>, at: string,
): void {
  execute(
    `INSERT INTO operation_attempts (operation_id, tenant_id, kind, provider_key, status, request, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'intent_recorded', ?, ?, ?)`,
    [operationId, tenantId, kind, providerKey, JSON.stringify(redact(request)), at, at],
  );
}

/** Set the status of the newest attempt for a provider key. */
export function updateLatestAttempt(
  operationId: string, providerKey: string, status: AttemptRow['status'], receipt: ReceiptRecord | null, at: string,
): void {
  execute(
    `UPDATE operation_attempts SET status = ?, receipt = COALESCE(?, receipt), updated_at = ?
     WHERE attempt_id = (SELECT MAX(attempt_id) FROM operation_attempts WHERE operation_id = ? AND provider_key = ?)`,
    [status, receipt ? JSON.stringify(redact(receipt)) : null, at, operationId, providerKey],
  );
}

export function listAttempts(tenantId: string, operationId: string): AttemptRow[] {
  return queryAll<Record<string, unknown>>(
    'SELECT * FROM operation_attempts WHERE operation_id = ? AND tenant_id = ? ORDER BY attempt_id', [operationId, tenantId],
  ).map((row) => ({
    attemptId: row['attempt_id'] as number,
    operationId: row['operation_id'] as string,
    kind: row['kind'] as 'deploy' | 'restore',
    providerKey: row['provider_key'] as string,
    status: row['status'] as AttemptRow['status'],
    request: JSON.parse(row['request'] as string) as Record<string, unknown>,
    receipt: json<ReceiptRecord>(row['receipt'] as string | null),
    createdAt: row['created_at'] as string,
    updatedAt: row['updated_at'] as string,
  }));
}

// ---------------------------------------------------------------------------
// Event timeline
// ---------------------------------------------------------------------------

/** The hash of an event: SHA-256 over the canonical JSON of everything but the hash and signature. */
export function eventHash(e: {
  operationId: string; tenantId: string; seq: number; type: string; occurredAt: string;
  actor: OperationEvent['actor']; payload: Record<string, unknown>; prevHash: string;
}): string {
  return sha256(canonicalJson({
    operationId: e.operationId, tenantId: e.tenantId, seq: e.seq, type: e.type, occurredAt: e.occurredAt,
    actor: e.actor, payload: e.payload, prevHash: e.prevHash,
  }));
}

/** Must be called inside a transaction: reads the head, then inserts the next record. */
function appendEventInTransaction(operationId: string, tenantId: string, event: NewEvent, at: string): void {
  const head = queryOne<{ seq: number; record_hash: string }>(
    'SELECT seq, record_hash FROM operation_events WHERE operation_id = ? ORDER BY seq DESC LIMIT 1', [operationId],
  );
  const seq = (head?.seq ?? 0) + 1;
  const prevHash = head?.record_hash ?? GENESIS_HASH;
  const payload = redact(event.payload);
  const recordHash = eventHash({ operationId, tenantId, seq, type: event.type, occurredAt: at, actor: event.actor, payload, prevHash });
  execute(
    `INSERT INTO operation_events
       (operation_id, seq, tenant_id, type, occurred_at, actor_id, actor_type, payload, prev_hash, record_hash, signature)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [operationId, seq, tenantId, event.type, at, event.actor.id, event.actor.type, canonicalJson(payload), prevHash, recordHash, sign(recordHash)],
  );
}

export function appendEvents(operationId: string, tenantId: string, events: NewEvent[], at: string): void {
  transaction(() => {
    for (const event of events) appendEventInTransaction(operationId, tenantId, event, at);
  });
}

export function listEvents(tenantId: string, operationId: string): OperationEvent[] {
  return queryAll<Record<string, unknown>>(
    'SELECT * FROM operation_events WHERE operation_id = ? AND tenant_id = ? ORDER BY seq', [operationId, tenantId],
  ).map((row) => ({
    seq: row['seq'] as number,
    type: row['type'] as string,
    occurredAt: row['occurred_at'] as string,
    actor: { id: row['actor_id'] as string, type: row['actor_type'] as 'user' | 'agent' | 'system' },
    payload: JSON.parse(row['payload'] as string) as Record<string, unknown>,
    prevHash: row['prev_hash'] as string,
    recordHash: row['record_hash'] as string,
    signature: row['signature'] as string,
  }));
}

// ---------------------------------------------------------------------------
// Outcomes
// ---------------------------------------------------------------------------

export interface OutcomeCounts {
  tenantId: string;
  /** Operations by mode and state. */
  byState: { mode: 'live' | 'simulated'; state: OperationState; count: number }[];
  liveOperations: number;
  simulatedOperations: number;
  /** Live operations whose expected release was read back healthy. Simulations never count. */
  verifiedLiveOutcomes: number;
  recoveredLiveOutcomes: number;
  failedLiveOutcomes: number;
  /** Live operations whose outcome is still not known. */
  unknownOutcomes: number;
  countedOutcomes: number;
}

/** One tenant's operations whose record last changed in [fromInclusive, toExclusive), counted by mode and state. */
export function operationCountsBetween(tenantId: string, fromInclusive: string, toExclusive: string): { mode: 'live' | 'simulated'; state: OperationState; count: number }[] {
  return queryAll<{ mode: 'live' | 'simulated'; state: OperationState; count: number }>(
    `SELECT mode, state, COUNT(*) AS count FROM governed_operations
      WHERE tenant_id = ? AND updated_at >= ? AND updated_at < ? GROUP BY mode, state ORDER BY mode, state`,
    [tenantId, fromInclusive, toExclusive],
  );
}

export function outcomeCounts(tenantId: string): OutcomeCounts {
  const byState = queryAll<{ mode: 'live' | 'simulated'; state: OperationState; count: number }>(
    'SELECT mode, state, COUNT(*) AS count FROM governed_operations WHERE tenant_id = ? GROUP BY mode, state ORDER BY mode, state',
    [tenantId],
  );
  const live = (state: OperationState): number => byState.find((r) => r.mode === 'live' && r.state === state)?.count ?? 0;
  const counted = queryOne<{ n: number }>(
    'SELECT COUNT(*) AS n FROM governed_operations WHERE tenant_id = ? AND outcome_counted = 1', [tenantId],
  );
  return {
    tenantId,
    byState,
    liveOperations: byState.filter((r) => r.mode === 'live').reduce((n, r) => n + r.count, 0),
    simulatedOperations: byState.filter((r) => r.mode === 'simulated').reduce((n, r) => n + r.count, 0),
    verifiedLiveOutcomes: live('verified'),
    recoveredLiveOutcomes: live('recovered'),
    failedLiveOutcomes: live('failed'),
    unknownOutcomes: live('uncertain') + live('reconciling'),
    countedOutcomes: counted?.n ?? 0,
  };
}
