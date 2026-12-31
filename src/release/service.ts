/**
 * Governed release service (Enterprise M1).
 *
 * One logical operation: deploy an already approved artifact to a registered
 * staging service, verify it, and restore the previous release if it is not
 * healthy. The path is:
 *
 *   request -> typed plan + digest -> policy -> simulation (reads only)
 *     -> independent approval bound to the plan
 *     -> pre-dispatch recheck -> durable intent -> one provider write
 *     -> independent verification -> reconcile / recover -> evidence
 *
 * Tenant, identity and scope come from the principal and target registries,
 * never from request fields. Every state change is written with its timeline
 * events in one transaction, and the intent to write is recorded before the
 * adapter is called. HTTP acceptance alone never completes an operation.
 */

import { generateId } from '../core/ids.js';
import { canonicalJson, sha256, signObject } from '../core/crypto.js';
import { componentLogger } from '../core/logger.js';
import type { PdpDecision, PolicyDecisionPoint } from '../core/pdp.js';
import { getMetricsRegistry } from '../observability/metrics.js';

/** Count a release event in the installation's total and in the tenant's own series. */
function countRelease(total: string, event: string, tenantId: string): void {
  const metrics = getMetricsRegistry();
  metrics.inc(total, 1);
  metrics.incLabelled('aegis_release_events_by_tenant_total', { tenant: tenantId, event }, 1);
}
import { ReleaseAdapterError, type ReleaseAdapter, type ReleaseState } from './adapter.js';
import { checkDeployment, type DeploymentCheck, type DeploymentReader } from './deployment-check.js';
import { describePlan, planDigest } from './plan.js';
import { redactText } from './redact.js';
import { tenantIsActive } from './registry.js';
import { RegistryBoundPolicy } from './registry-publication.js';
import { getAgentCredential, verifyAgentCredential } from './agent-credentials.js';
import { agentStandingProblem, type StandingProblem } from './agent-records.js';
import { delegationAuthority } from './delegation.js';
import { GRAPH_SOURCE, graphDigest, readTenantGraph, serviceNodeId, traverse } from '../graph/index.js';
import * as store from './store.js';
import type { GovernedPrincipal, NewEvent, OperationRow, ReleaseTarget } from './store.js';
import {
  ReleaseError, ReleaseRequestSchema, TERMINAL_STATES,
  type ApprovalRecord, type OperationState, type OperationView, type PolicyRecord, type ReasonCode,
  type ReceiptRecord, type RecoveryRecord, type ReleasePlan, type ReleaseRequest, type SimulationRecord,
  type VerificationRecord,
} from './types.js';
import type { ServiceReachRecord } from './types.js';

const logger = componentLogger('release');

export const RELEASE_POLICY_PATH = 'aegis.release.decision';
const SYSTEM = { id: 'aegis-release-service', type: 'system' as const };

/** The authenticated caller: `sub` and `roles` from the verified token. */
export interface Caller {
  sub: string;
  roles: readonly string[];
}

export interface ReleaseServiceDeps {
  pdp: PolicyDecisionPoint;
  /** The adapter for a target, or a ReleaseError('capability_unavailable') when none is configured. */
  adapterFor: (target: ReleaseTarget) => ReleaseAdapter;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  planTtlMs?: number;
  approvalTtlMs?: number;
  verification?: { windowMs: number; intervalMs: number };
  /** A dependency observation older than this is reported as stale. */
  dependencyFreshHours?: number;
  /** How long an in-flight operation must be idle before reconcile will take it over. */
  inFlightGraceMs?: number;
  /** Reads a named deployment from the target's source host. Without it a named deployment is recorded as not checked. */
  readDeployment?: DeploymentReader;
}

/**
 * A caller holds a role only when two sources agree: the verified token (how
 * they signed in) and the tenant registry (what the tenant grants them now).
 * Taking the role away in the registry ends it at once, whatever a token
 * issued earlier still says.
 */
const has = (caller: Caller, principal: GovernedPrincipal, role: store.RegistryRole): boolean =>
  (caller.roles.includes(role) || caller.roles.includes('admin')) && store.holdsRole(principal, role);

export class GovernedReleaseService {
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly planTtlMs: number;
  private readonly approvalTtlMs: number;
  private readonly verification: { windowMs: number; intervalMs: number };
  private readonly dependencyFreshHours: number;
  private readonly inFlightGraceMs: number;
  private readonly policy: RegistryBoundPolicy;

  constructor(private readonly deps: ReleaseServiceDeps) {
    this.policy = new RegistryBoundPolicy(deps.pdp, () => this.now());
    this.now = deps.now ?? (() => new Date());
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.planTtlMs = deps.planTtlMs ?? 60 * 60 * 1000;
    this.approvalTtlMs = deps.approvalTtlMs ?? 15 * 60 * 1000;
    this.verification = deps.verification ?? { windowMs: 5000, intervalMs: 250 };
    this.dependencyFreshHours = deps.dependencyFreshHours ?? 24;
    this.inFlightGraceMs = deps.inFlightGraceMs ?? 30_000;
  }

  // -------------------------------------------------------------------------
  // Identity and scope, from server state
  // -------------------------------------------------------------------------

  /** The caller's registered user record. An unregistered caller has no tenant and can do nothing. */
  private user(caller: Caller, role: 'operator' | 'approver' | null): GovernedPrincipal {
    const principal = store.getPrincipal(caller.sub);
    if (!principal || principal.kind !== 'user') {
      throw new ReleaseError('unknown_principal', 403, 'The caller is not a registered principal of any tenant');
    }
    if (principal.status !== 'active') {
      throw new ReleaseError('forbidden', 403, 'The caller is suspended');
    }
    if (!tenantIsActive(principal.tenantId)) {
      throw new ReleaseError('forbidden', 403, 'The caller\'s tenant is suspended');
    }
    if (role && !has(caller, principal, role)) {
      throw new ReleaseError('forbidden', 403, `The ${role} role is required`);
    }
    return principal;
  }

  private operationFor(tenantId: string, operationId: string): OperationRow {
    const op = store.getOperation(tenantId, operationId);
    // Same answer whether it does not exist or belongs to another tenant.
    if (!op) throw new ReleaseError('not_found', 404, 'Operation not found');
    return op;
  }

  private targetOf(plan: ReleasePlan): ReleaseTarget | null {
    const found = store.findTargets(plan.tenantId, plan.target.service, plan.target.environment, plan.project);
    return found.length === 1 ? found[0]! : null;
  }

  /**
   * What the policy is told: ids and the plan. Who the requester and agent
   * are, what the agent may do and what the target allows are looked up by
   * the policy in the published registry, not stated here.
   */
  private policyInput(
    action: 'deploy_release' | 'restore_release' | 'read_release',
    plan: ReleasePlan, artifact: { version: string; digest: string },
  ): Record<string, unknown> {
    return {
      action,
      requester_id: plan.requesterId,
      agent_id: plan.agentId,
      target: { project: plan.project, service: plan.target.service, environment: plan.target.environment },
      artifact: { version: artifact.version, digest: artifact.digest },
      plan: {
        estimated_cost_minor: plan.estimatedCost.amountMinor,
        cost_ceiling_minor: plan.costCeiling.amountMinor,
        recovery_authorized: plan.recovery.authorized,
      },
    };
  }

  private askPolicy(action: 'deploy_release' | 'restore_release' | 'read_release', plan: ReleasePlan, artifact: { version: string; digest: string }): Promise<PdpDecision> {
    return this.policy.decide(RELEASE_POLICY_PATH, plan.tenantId, this.policyInput(action, plan, artifact));
  }

  private policyRecord(decision: PdpDecision): PolicyRecord {
    const revision = decision.result?.['policy_revision'];
    return {
      outcome: decision.outcome,
      policyId: decision.policyId,
      revision: typeof revision === 'string' ? revision : null,
      ruleId: decision.ruleId,
      ruleIds: decision.ruleIds,
      reason: decision.reason,
      evaluatedAt: this.now().toISOString(),
    };
  }

  // -------------------------------------------------------------------------
  // Views
  // -------------------------------------------------------------------------

  private view(op: OperationRow): OperationView {
    return {
      operationId: op.operationId,
      tenantId: op.tenantId,
      kind: 'release.deploy',
      mode: op.mode,
      state: op.state,
      reasonCode: op.reasonCode,
      reasonDetail: op.reasonDetail,
      requesterId: op.requesterId,
      agentId: op.agentId,
      intentId: op.intentId,
      planId: op.planId,
      plan: op.plan,
      planDigest: op.planDigest,
      diff: describePlan(op.plan),
      policy: op.policy,
      simulation: op.simulation,
      approval: store.getApproval(op.tenantId, op.operationId),
      receipt: op.receipt,
      verification: op.verification,
      recovery: op.recovery,
      deploymentCheck: this.recordedDeploymentCheck(op),
      nextSteps: nextSteps(op.state),
      createdAt: op.createdAt,
      updatedAt: op.updatedAt,
      expiresAt: op.expiresAt,
    };
  }

  private reload(op: OperationRow): OperationRow {
    return this.operationFor(op.tenantId, op.operationId);
  }

  get(caller: Caller, operationId: string): OperationView {
    return this.view(this.operationFor(this.user(caller, null).tenantId, operationId));
  }

  list(caller: Caller, filter: { states?: OperationState[]; limit?: number } = {}): OperationView[] {
    return store.listOperations(this.user(caller, null).tenantId, filter).map((op) => this.view(op));
  }

  outcomes(caller: Caller): store.OutcomeCounts {
    return store.outcomeCounts(this.user(caller, null).tenantId);
  }

  /** Whether a plan belongs to a governed operation and so must not run on the generic engine. */
  isGovernedPlan(planId: string): boolean {
    return store.isGovernedPlan(planId);
  }

  getByPlanId(caller: Caller, planId: string): OperationView {
    const op = store.getOperationByPlanId(this.user(caller, null).tenantId, planId);
    if (!op) throw new ReleaseError('not_found', 404, 'Operation not found');
    return this.view(op);
  }

  // -------------------------------------------------------------------------
  // 1-3. Request: resolve, plan, policy, simulation
  // -------------------------------------------------------------------------

  async request(caller: Caller, input: unknown): Promise<{ operation: OperationView; created: boolean }> {
    // The credential is taken out here and goes no further than its check: not into the plan, an event or a hash.
    const { agentCredential, ...req }: ReleaseRequest = ReleaseRequestSchema.parse(input);
    const requester = this.user(caller, 'operator');
    const tenantId = requester.tenantId;

    const agent = store.getPrincipal(req.agentId);
    if (!agent || agent.kind !== 'agent' || agent.tenantId !== tenantId) {
      throw new ReleaseError('unknown_agent', 404, 'No such registered agent in the caller\'s tenant');
    }
    // Proof that the agent itself takes part, where the agent requires it. A credential that is offered is always checked.
    let agentCredentialId: string | null = null;
    if (agentCredential !== undefined || agent.credentialRequired) {
      agentCredentialId = verifyAgentCredential(agentCredential, tenantId, agent.principalId, this.now());
      if (!agentCredentialId) {
        countRelease('aegis_release_agent_credential_refused_total', 'agent_credential_refused', tenantId);
        throw new ReleaseError('agent_credential_invalid', 403, agentCredential === undefined
          ? 'This agent requires its own credential with every request'
          : 'The agent credential is not valid for this agent');
      }
    }
    const targets = store.findTargets(tenantId, req.service, req.environment, req.project);
    if (targets.length === 0) {
      throw new ReleaseError('unknown_target', 404, 'No such release target in the caller\'s tenant');
    }
    if (targets.length > 1) {
      throw new ReleaseError('ambiguous_target', 409, `${req.service}/${req.environment} exists in more than one project; name the project`);
    }
    const target = targets[0]!;

    const requestHash = sha256(canonicalJson({ ...req, requesterId: requester.principalId, project: target.project }));
    const existing = store.getOperationByIdempotencyKey(tenantId, req.idempotencyKey);
    if (existing) {
      if (existing.requestHash !== requestHash) {
        throw new ReleaseError('idempotency_conflict', 409, 'This idempotency key was already used for a different request');
      }
      return { operation: this.view(existing), created: false };
    }

    const adapter = this.deps.adapterFor(target);
    if (adapter.id !== target.adapterId || adapter.version !== target.adapterVersion) {
      throw new ReleaseError('capability_unavailable', 503, 'The configured adapter is not the one registered for this target');
    }

    let observed: ReleaseState;
    try {
      observed = await adapter.readRelease(target.service);
    } catch (error) {
      throw new ReleaseError('provider_unavailable', 503, `The current release could not be read: ${describe(error)}`);
    }
    const health = await adapter.readHealth(target.service).then((h) => h.status, () => 'unknown' as const);

    const at = this.now();
    const observedAt = at.toISOString();
    const previous = { version: observed.version, digest: observed.digest };
    const restoreFeasible = target.allowedArtifacts.some((a) => a.version === previous.version && a.digest === previous.digest);
    const riskFactors = ['Changes the running version of a service'];
    if (health !== 'healthy') riskFactors.push(`The service is ${health} before the change`);
    if (!restoreFeasible) riskFactors.push('The running artifact is not on the allowlist, so it cannot be restored');
    if (!req.authorizeRecovery) riskFactors.push('Automatic restore is not authorized');

    // The commit comes from the registry's entry for this artifact, if the artifact is allowlisted and has one.
    const registeredCommit = target.allowedArtifacts.find((a) => a.version === req.artifact.version && a.digest === req.artifact.digest)?.commit;
    const plan: ReleasePlan = {
      schema: 'aegis.release-plan/v1',
      operationKind: 'release.deploy',
      revision: 1,
      tenantId,
      project: target.project,
      target: { service: target.service, environment: target.environment, owner: target.owner, accountableTeam: target.accountableTeam },
      requesterId: requester.principalId,
      agentId: agent.principalId,
      adapter: { id: adapter.id, version: adapter.version },
      artifact: { version: req.artifact.version, digest: req.artifact.digest },
      ...(registeredCommit !== undefined ? { sourceCommit: registeredCommit } : {}),
      ...(target.sourceRepository ? { sourceRepository: { provider: target.sourceRepository.provider, owner: target.sourceRepository.owner, repo: target.sourceRepository.repo } } : {}),
      ...(req.deploymentId !== undefined ? { deploymentId: req.deploymentId } : {}),
      preconditions: {
        currentVersion: observed.version, currentDigest: observed.digest, currentRevision: observed.revision, observedAt,
      },
      expectedEffects: [
        { field: 'version', before: observed.version, after: req.artifact.version },
        { field: 'artifact digest', before: observed.digest, after: req.artifact.digest },
        { field: 'revision', before: String(observed.revision), after: String(observed.revision + 1) },
      ],
      verification: {
        expectedVersion: req.artifact.version, expectedDigest: req.artifact.digest, expectedHealth: 'healthy',
        windowMs: this.verification.windowMs, intervalMs: this.verification.intervalMs,
      },
      recovery: {
        authorized: req.authorizeRecovery,
        strategy: 'restore_previous_release',
        restoreArtifact: previous,
        feasible: restoreFeasible,
        limitations: [
          'Restores the artifact version only; data or schema changes made by the new version are not reverted',
          'Runs only if nobody else has released to the service since this deploy',
        ],
      },
      riskFactors,
      estimatedCost: { amountMinor: 0, currency: 'USD', basis: 'local release-service fixture; no charge' },
      costCeiling: { amountMinor: req.costCeilingMinor, currency: 'USD' },
      policy: { policyId: 'aegis.release', revision: 'unknown' },
      createdAt: observedAt,
      expiresAt: new Date(at.getTime() + this.planTtlMs).toISOString(),
    };

    const decision = await this.askPolicy('deploy_release', plan, plan.artifact);
    const policy = this.policyRecord(decision);
    if (decision.failure || !policy.revision || !policy.policyId) {
      // No decision, no plan: nothing is stored and nothing can be approved.
      throw new ReleaseError('policy_unavailable', 503, 'The release policy could not be evaluated, so no plan was created');
    }
    plan.policy = { policyId: policy.policyId, revision: policy.revision };

    // Checks in code as well as in policy: a policy mistake must not open these.
    // By what right the requester uses this agent here: as one of its delegators, or under a live grant.
    const authority = delegationAuthority(agent, requester.principalId, `release:deploy:${target.service}:${target.environment}`, at);
    let denial: { code: ReasonCode; detail: string } | null = null;
    let standing: StandingProblem | null;
    if (agent.status !== 'active') denial = { code: 'principal_inactive', detail: 'The agent is suspended' };
    else if (!authority) denial = { code: 'delegation_missing', detail: 'The requester may not act through this agent for this target' };
    else if ((standing = agentStandingProblem(agent, at, { mode: req.mode, costCeilingMinor: req.costCeilingMinor }))) denial = standing;
    else if (!target.allowedArtifacts.some((a) => a.version === req.artifact.version && a.digest === req.artifact.digest)) {
      denial = { code: 'artifact_not_allowed', detail: 'The artifact is not on the target\'s allowlist' };
    } else if (policy.outcome === 'DENY') denial = { code: 'policy_denied', detail: `${policy.ruleId}: ${policy.reason}` };

    const simulation = this.simulate(plan, target, observed, health, policy, at);
    const digest = planDigest(plan);
    const state: OperationState = denial ? 'denied' : req.mode === 'simulated' ? 'simulated' : 'pending_review';
    const operationId = `op_${generateId()}`;
    const actor = { id: requester.principalId, type: 'user' as const };

    const events: NewEvent[] = [
      { type: 'release_requested', actor, payload: {
        mode: req.mode, service: target.service, environment: target.environment, project: target.project,
        artifact: plan.artifact, agentId: agent.principalId, note: req.note ? redactText(req.note) : null,
        // The id of the credential that vouched for the agent (never the credential), or null when none was needed.
        // Named "proof" because the redactor blanks any field whose name contains "credential".
        agentProofId: agentCredentialId,
        // The delegation grant relied on, or null when the requester is one of the agent's delegators.
        delegationGrantId: authority && authority.via !== 'direct' ? authority.via : null,
      } },
      { type: 'plan_built', actor: SYSTEM, payload: { planRevision: plan.revision, planDigest: digest, diff: describePlan(plan) } },
      { type: 'policy_evaluated', actor: SYSTEM, payload: { action: 'deploy_release', ...policy } },
      { type: 'simulation_completed', actor: SYSTEM, payload: {
        providerWrites: 0, unknowns: simulation.unknowns, recoveryFeasible: simulation.recoveryFeasibility.feasible,
        reviewRequired: simulation.reviewRequired,
      } },
    ];
    if (denial) events.push({ type: 'request_denied', actor: SYSTEM, payload: { reasonCode: denial.code, detail: denial.detail } });
    else if (state === 'simulated') events.push({ type: 'simulation_only', actor: SYSTEM, payload: { note: 'Simulation only. Nothing was or will be sent to the provider.' } });
    else events.push({ type: 'review_requested', actor: SYSTEM, payload: { planDigest: digest, expiresAt: plan.expiresAt, reason: simulation.reviewRequired.reason } });

    try {
      store.insertOperation({
        operationId, tenantId, mode: req.mode, idempotencyKey: req.idempotencyKey, requestHash,
        requesterId: requester.principalId, agentId: agent.principalId, plan, planDigest: digest, state,
        reasonCode: denial?.code ?? null, reasonDetail: denial?.detail ?? null, policy, simulation,
        nlText: `Deploy the approved artifact ${plan.artifact.version} for ${target.service} to ${target.environment}, verify it is healthy, and restore ${previous.version} if it is not.`,
        at: observedAt,
      }, events);
    } catch (error) {
      // A concurrent request with the same key won the unique constraint.
      const raced = store.getOperationByIdempotencyKey(tenantId, req.idempotencyKey);
      if (raced && raced.requestHash === requestHash) return { operation: this.view(raced), created: false };
      if (raced) throw new ReleaseError('idempotency_conflict', 409, 'This idempotency key was already used for a different request');
      throw error;
    }
    countRelease('aegis_release_operations_requested_total', 'requested', tenantId);
    return { operation: this.view(this.operationFor(tenantId, operationId)), created: true };
  }

  private simulate(
    plan: ReleasePlan, target: ReleaseTarget, observed: ReleaseState, health: 'healthy' | 'unhealthy' | 'unknown',
    policy: PolicyRecord, at: Date,
  ): SimulationRecord {
    const unknowns: string[] = [];
    if (health === 'unknown') unknowns.push('The service\'s current health could not be read');
    const dependencies = target.dependencies.map((d) => {
      const ageHours = d.observedAt ? Math.round(((at.getTime() - Date.parse(d.observedAt)) / 3_600_000) * 10) / 10 : null;
      const freshness = ageHours === null ? 'unknown' as const : ageHours > this.dependencyFreshHours ? 'stale' as const : 'fresh' as const;
      if (freshness === 'unknown') unknowns.push(`Dependency ${d.service} (${d.relation}) has never been observed`);
      if (freshness === 'stale') unknowns.push(`Dependency ${d.service} (${d.relation}) was last observed ${ageHours} hours ago`);
      return { ...d, freshness, ageHours };
    });
    if (target.dependencies.length === 0) unknowns.push('No dependencies are recorded for this service; that is not evidence that it has none');
    unknowns.push('Whether the new version will be healthy is not known until it runs');

    // What relies on this service, read once here so the reviewer, the page and the evidence all carry one reading.
    let reach: ServiceReachRecord | undefined;
    try {
      const graph = readTenantGraph(target.tenantId, target.environment, at);
      const walk = traverse(graph, serviceNodeId(target.environment, target.service), { direction: 'dependents', freshHours: this.dependencyFreshHours, now: at });
      const nameOf = (id: string): string => graph.nodes.get(id)?.service ?? id;
      reach = {
        schema: 'aegis.service-reach/v1', direction: 'dependents', graphDigest: graphDigest(graph), readAt: at.toISOString(),
        maxDepth: walk.limits.maxDepth, maxNodes: walk.limits.maxNodes, freshHours: this.dependencyFreshHours,
        visited: walk.visited.map((v) => ({ service: v.service, depth: v.depth, registered: v.registered, owners: [...v.owners], relation: v.via.relation, freshness: v.via.freshness, reachedBy: v.reachedBy, businessServices: [...v.businessServices], sensitivities: [...v.sensitivities], ...(v.via.source !== GRAPH_SOURCE ? { source: v.via.source } : {}) })),
        cycles: walk.cycles.map((group) => group.map(nameOf)), unknowns: [...walk.unknowns], complete: walk.complete,
      };
    } catch {
      unknowns.push('What relies on this service could not be read from the registry; treat it as unknown');
    }

    const feasible = plan.recovery.authorized && plan.recovery.feasible;
    return {
      schema: 'aegis.release-simulation/v1',
      providerWrites: 0,
      observed: { version: observed.version, digest: observed.digest, revision: observed.revision, health, observedAt: at.toISOString() },
      diff: describePlan(plan),
      dependencies,
      unknowns,
      recoveryFeasibility: {
        feasible,
        reason: !plan.recovery.authorized
          ? 'Automatic restore was not requested'
          : plan.recovery.feasible
            ? `The previous artifact ${plan.recovery.restoreArtifact.version} is allowlisted and the adapter can re-apply it`
            : 'The running artifact is not allowlisted, so the provider would refuse to re-apply it',
      },
      reviewRequired: {
        required: policy.outcome !== 'DENY',
        ruleId: policy.ruleId,
        reason: policy.outcome === 'ALLOW'
          ? 'Every governed release needs a reviewer other than the requester'
          : policy.reason,
      },
      ...(reach ? { reach } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // 4. Approval, bound to the plan
  // -------------------------------------------------------------------------

  async decide(
    caller: Caller, operationId: string,
    input: { decision: 'approved' | 'rejected'; planDigest: string; reason?: string },
  ): Promise<OperationView> {
    const reviewer = this.user(caller, 'approver');
    const op = this.operationFor(reviewer.tenantId, operationId);
    const actor = { id: reviewer.principalId, type: 'user' as const };
    const at = this.now();
    const atIso = at.toISOString();

    // A decision that is tried and not taken is written on the operation with who tried, as the two refusals
    // further down always were. Only the reason: nothing the caller sent is kept for these.
    const notTaken = (reasonCode: string) => store.appendEvents(op.operationId, op.tenantId, [{
      type: 'approval_refused', actor, payload: { reasonCode, decision: input.decision === 'rejected' ? 'rejected' : 'approved', state: op.state },
    }], atIso);
    if (op.state === 'simulated') {
      notTaken('simulation_only');
      throw new ReleaseError('simulation_only', 409, 'A simulation cannot be approved or executed');
    }
    if (store.getApproval(op.tenantId, op.operationId)) {
      notTaken('already_decided');
      throw new ReleaseError('already_decided', 409, 'This operation already has a decision; a decision cannot be replaced or reused');
    }
    if (op.state !== 'pending_review') {
      notTaken('invalid_state');
      throw new ReleaseError('invalid_state', 409, `The operation is ${op.state}, not pending review`);
    }
    if (Date.parse(op.plan.expiresAt) <= at.getTime()) {
      store.transitionOperation(op.tenantId, op.operationId, ['pending_review'],
        { state: 'denied', reasonCode: 'plan_expired', reasonDetail: `The plan expired at ${op.plan.expiresAt}` },
        [{ type: 'plan_expired', actor: SYSTEM, payload: { expiresAt: op.plan.expiresAt } }], atIso);
      throw new ReleaseError('plan_expired', 409, 'The plan has expired; request a new one');
    }
    if (input.planDigest !== op.planDigest) {
      store.appendEvents(op.operationId, op.tenantId, [{
        type: 'approval_refused', actor, payload: { reasonCode: 'digest_mismatch', presentedDigest: String(input.planDigest).slice(0, 80) },
      }], atIso);
      throw new ReleaseError('digest_mismatch', 409, 'The decision names a different plan digest than the one on record');
    }
    if (input.decision === 'approved' && reviewer.principalId === op.requesterId) {
      store.appendEvents(op.operationId, op.tenantId, [{
        type: 'approval_refused', actor, payload: { reasonCode: 'self_review', detail: 'The reviewer is the requester' },
      }], atIso);
      throw new ReleaseError('self_review', 403, 'The reviewer must not be the requester');
    }

    const unsigned: Omit<ApprovalRecord, 'signature'> = {
      approvalId: `apv_${generateId()}`,
      operationId: op.operationId,
      tenantId: op.tenantId,
      reviewerId: reviewer.principalId,
      requesterId: op.requesterId,
      agentId: op.agentId,
      decision: input.decision,
      reason: input.reason ? redactText(input.reason).slice(0, 500) : null,
      planRevision: op.planRevision,
      planDigest: op.planDigest,
      target: `${op.plan.tenantId}/${op.plan.project}/${op.plan.target.service}/${op.plan.target.environment}`,
      artifactDigest: op.plan.artifact.digest,
      adapterId: op.plan.adapter.id,
      adapterVersion: op.plan.adapter.version,
      policyRevision: op.plan.policy.revision,
      decidedAt: atIso,
      expiresAt: new Date(Math.min(at.getTime() + this.approvalTtlMs, Date.parse(op.plan.expiresAt))).toISOString(),
    };
    const approval: ApprovalRecord = { ...unsigned, signature: signObject(store.approvalSigningPayload(unsigned)) };

    const approved = input.decision === 'approved';
    let moved: { counted: boolean } | null;
    try {
      moved = store.transitionOperation(
        op.tenantId, op.operationId, ['pending_review'],
        approved
          ? { state: 'approved' }
          : { state: 'denied', reasonCode: 'rejected_by_reviewer', reasonDetail: approval.reason ?? 'Rejected by the reviewer' },
        [{
          type: approved ? 'approval_granted' : 'approval_rejected', actor,
          payload: {
            approvalId: approval.approvalId, planDigest: approval.planDigest, planRevision: approval.planRevision,
            target: approval.target, artifactDigest: approval.artifactDigest,
            adapter: `${approval.adapterId}@${approval.adapterVersion}`, policyRevision: approval.policyRevision,
            expiresAt: approval.expiresAt, reason: approval.reason,
          },
        }],
        atIso,
        () => store.insertApprovalInTransaction(approval),
      );
    } catch {
      // The unique index on operation_id: another reviewer decided first.
      throw new ReleaseError('already_decided', 409, 'This operation already has a decision');
    }
    if (!moved) throw new ReleaseError('already_decided', 409, 'This operation was decided or changed by someone else');
    return this.view(this.reload(op));
  }

  // -------------------------------------------------------------------------
  // 5-7. Execute: recheck, durable intent, one write, verify, recover
  // -------------------------------------------------------------------------

  async execute(caller: Caller, operationId: string): Promise<OperationView> {
    const operator = this.user(caller, 'operator');
    let op = this.operationFor(operator.tenantId, operationId);
    // An execution that is asked for and refused is written on the operation with who asked.
    const refusedTo = (reasonCode: string) => store.appendEvents(op.operationId, op.tenantId, [{
      type: 'execution_refused', actor: { id: operator.principalId, type: 'user' as const }, payload: { reasonCode, state: op.state, providerWrites: 0 },
    }], this.now().toISOString());
    if (operator.principalId !== op.requesterId) {
      refusedTo('not_requester');
      throw new ReleaseError('forbidden', 403, 'Only the requester may execute this operation');
    }
    if (op.state === 'simulated') {
      refusedTo('simulation_only');
      throw new ReleaseError('simulation_only', 409, 'A simulation cannot be executed; nothing was sent');
    }
    if (op.state === 'pending_review') {
      refusedTo('approval_required');
      throw new ReleaseError('approval_required', 409, 'The plan has not been approved');
    }
    if (TERMINAL_STATES.includes(op.state)) return this.view(op); // the same logical operation: no second effect
    if (op.state === 'uncertain') return this.reconcileInternal(op); // ask the provider; never dispatch again blindly
    if (op.state !== 'approved') return this.view(op); // in flight: another attempt of this operation is working on it

    const blocked = await this.preDispatchChecks(op);
    if (blocked) return this.view(this.reload(op));

    const target = this.targetOf(op.plan)!;
    const adapter = this.deps.adapterFor(target);
    const providerKey = deployKey(op);
    const request = { kind: 'deploy' as const, artifact: op.plan.artifact, expectedRevision: op.plan.preconditions.currentRevision };
    const actor = { id: op.agentId, type: 'agent' as const };

    // Durable intent: state, attempt and event in one transaction, before the adapter is called.
    let claimed: { counted: boolean } | null;
    try {
      claimed = store.transitionOperation(op.tenantId, op.operationId, ['approved'], { state: 'running' }, [{
        type: 'dispatch_intent', actor,
        payload: { providerKey, adapter: `${adapter.id}@${adapter.version}`, request, onBehalfOf: op.requesterId },
      }], this.now().toISOString(), () => store.insertAttemptInTransaction(op.operationId, op.tenantId, 'deploy', providerKey, request, this.now().toISOString()));
    } catch (error) {
      logger.error({ operationId: op.operationId, error: describe(error) }, 'Could not record dispatch intent; nothing was sent');
      throw new ReleaseError('evidence_unavailable', 503, 'The intent to write could not be recorded, so nothing was sent');
    }
    if (!claimed) return this.view(this.reload(op)); // another attempt of this operation got there first

    try {
      const receipt = await adapter.apply(target.service, providerKey, request);
      const record = receiptRecord(providerKey, 'deploy', adapter, receipt.operation, receipt.replayed, 'response');
      store.updateLatestAttempt(op.operationId, providerKey, 'accepted', record, this.now().toISOString());
      store.transitionOperation(op.tenantId, op.operationId, ['running'], { state: 'verifying', receipt: record },
        [{ type: 'provider_accepted', actor: SYSTEM, payload: { receipt: record, httpStatus: receipt.httpStatus } }], this.now().toISOString());
    } catch (error) {
      if (!(error instanceof ReleaseAdapterError)) throw error;
      return this.afterFailedDispatch(op, providerKey, error);
    }
    op = this.reload(op);
    if (op.state !== 'verifying') return this.view(op);
    return this.verifyAndFinish(op, adapter, target);
  }

  /** Returns true when the operation was stopped. Transient failures throw and leave it approved. */
  private async preDispatchChecks(op: OperationRow): Promise<boolean> {
    const at = this.now();
    const atIso = at.toISOString();
    const stop = (code: ReasonCode, detail: string): boolean => {
      store.transitionOperation(op.tenantId, op.operationId, ['approved'], { state: 'denied', reasonCode: code, reasonDetail: detail },
        [{ type: 'dispatch_blocked', actor: SYSTEM, payload: { reasonCode: code, detail, providerWrites: 0 } }], atIso);
      countRelease('aegis_release_dispatch_blocked_total', 'dispatch_blocked', op.tenantId);
      return true;
    };
    const { plan } = op;

    // Approval: present, approving, for exactly this plan, and still valid.
    const approval = store.getApproval(op.tenantId, op.operationId);
    const targetKey = `${plan.tenantId}/${plan.project}/${plan.target.service}/${plan.target.environment}`;
    if (
      !approval || approval.decision !== 'approved' || approval.reviewerId === op.requesterId ||
      approval.tenantId !== op.tenantId || approval.requesterId !== op.requesterId || approval.agentId !== op.agentId ||
      approval.planRevision !== op.planRevision || approval.planDigest !== op.planDigest || planDigest(plan) !== op.planDigest ||
      approval.target !== targetKey || approval.artifactDigest !== plan.artifact.digest ||
      approval.adapterId !== plan.adapter.id || approval.adapterVersion !== plan.adapter.version ||
      approval.policyRevision !== plan.policy.revision
    ) {
      return stop('approval_mismatch', 'The approval on record does not match this plan');
    }
    if (Date.parse(approval.expiresAt) <= at.getTime()) return stop('approval_expired', `The approval expired at ${approval.expiresAt}`);
    if (Date.parse(plan.expiresAt) <= at.getTime()) return stop('plan_expired', `The plan expired at ${plan.expiresAt}`);

    if (!tenantIsActive(op.tenantId)) return stop('principal_inactive', 'The tenant is suspended');

    // Identity, suspension and delegation, as they are now.
    const requester = store.getPrincipal(op.requesterId);
    const agent = store.getPrincipal(op.agentId);
    const reviewer = store.getPrincipal(approval.reviewerId);
    if (!requester || requester.status !== 'active' || requester.tenantId !== op.tenantId) return stop('principal_inactive', 'The requester is suspended or no longer registered');
    if (!agent || agent.status !== 'active' || agent.tenantId !== op.tenantId) return stop('principal_inactive', 'The agent is suspended or no longer registered');
    if (!reviewer || reviewer.status !== 'active' || reviewer.tenantId !== op.tenantId) return stop('principal_inactive', 'The reviewer is suspended or no longer registered');
    if (!delegationAuthority(agent, requester.principalId, `release:deploy:${plan.target.service}:${plan.target.environment}`, at)) {
      return stop('delegation_missing', 'The requester may no longer act through this agent for this target');
    }
    // The agent's own standing, as recorded now: still governed, active and within its review date.
    const standing = agentStandingProblem(agent, at);
    if (standing) return stop(standing.code, standing.detail);
    // If the agent vouched for this request with a credential that has since been revoked, the request is no longer trusted.
    const requested = store.listEvents(op.tenantId, op.operationId).find((e) => e.type === 'release_requested');
    const credentialId = requested?.payload['agentProofId'];
    if (typeof credentialId === 'string' && getAgentCredential(op.tenantId, credentialId)?.revokedAt) {
      return stop('agent_credential_revoked', 'The agent credential this request was made with has been revoked');
    }
    // Roles, as the registry holds them now: the approval was given by an approver for an operator.
    if (!store.holdsRole(requester, 'operator')) return stop('role_missing', 'The requester no longer holds the operator role');
    if (!store.holdsRole(reviewer, 'approver')) return stop('role_missing', 'The reviewer no longer holds the approver role');

    // Target and adapter, as registered now.
    const target = this.targetOf(plan);
    if (!target) return stop('target_changed', 'The release target is no longer registered');
    if (!target.allowedArtifacts.some((a) => a.version === plan.artifact.version && a.digest === plan.artifact.digest)) {
      return stop('artifact_not_allowed', 'The artifact is no longer on the target\'s allowlist');
    }
    // The commit the reviewer saw is the one the registry records now, or neither has one.
    if (target.allowedArtifacts.find((a) => a.version === plan.artifact.version && a.digest === plan.artifact.digest)?.commit !== plan.sourceCommit) {
      return stop('target_changed', 'The source commit the registry records for the artifact changed after the plan was built');
    }
    const [was, is] = [plan.sourceRepository, target.sourceRepository];
    if (was?.provider !== is?.provider || was?.owner !== is?.owner || was?.repo !== is?.repo) {
      return stop('target_changed', 'The source repository the registry records for the target changed after the plan was built');
    }
    const adapter = this.deps.adapterFor(target);
    if (adapter.id !== plan.adapter.id || adapter.version !== plan.adapter.version || target.adapterId !== plan.adapter.id || target.adapterVersion !== plan.adapter.version) {
      return stop('adapter_changed', `The plan was approved for ${plan.adapter.id}@${plan.adapter.version}; the adapter in use is ${adapter.id}@${adapter.version}`);
    }
    if (plan.estimatedCost.amountMinor > plan.costCeiling.amountMinor) return stop('over_cost_ceiling', 'The estimated cost exceeds the ceiling');

    // Policy, as it is now. A deny wins over the approval; a different revision needs a new review.
    const decision = await this.askPolicy('deploy_release', plan, plan.artifact);
    const policy = this.policyRecord(decision);
    if (decision.failure || !policy.revision) {
      store.appendEvents(op.operationId, op.tenantId, [{
        type: 'dispatch_deferred', actor: SYSTEM, payload: { reasonCode: 'policy_unavailable', providerWrites: 0 },
      }], atIso);
      throw new ReleaseError('policy_unavailable', 503, 'The release policy could not be evaluated, so nothing was sent. The operation is still approved.');
    }
    if (policy.outcome === 'DENY') return stop('policy_denied', `${policy.ruleId}: ${policy.reason}`);
    if (policy.revision !== plan.policy.revision) {
      return stop('policy_changed', `The plan was reviewed under policy revision ${plan.policy.revision}; it is now ${policy.revision}`);
    }

    // The target's actual state, read now.
    let current: ReleaseState;
    try {
      current = await adapter.readRelease(target.service);
    } catch (error) {
      store.appendEvents(op.operationId, op.tenantId, [{
        type: 'dispatch_deferred', actor: SYSTEM, payload: { reasonCode: 'provider_unavailable', providerWrites: 0 },
      }], atIso);
      throw new ReleaseError('provider_unavailable', 503, `The target could not be read before dispatch, so nothing was sent: ${describe(error)}`);
    }
    const pre = plan.preconditions;
    if (current.version !== pre.currentVersion || current.digest !== pre.currentDigest || current.revision !== pre.currentRevision) {
      return stop('target_changed', `The plan expected version ${pre.currentVersion} at revision ${pre.currentRevision}; the service is at ${current.version}, revision ${current.revision}`);
    }

    store.appendEvents(op.operationId, op.tenantId, [{
      type: 'pre_dispatch_checks_passed', actor: SYSTEM,
      payload: { approvalId: approval.approvalId, policy: { ruleId: policy.ruleId, revision: policy.revision, outcome: policy.outcome }, targetRevision: current.revision },
    }], atIso);
    return false;
  }

  private async afterFailedDispatch(op: OperationRow, providerKey: string, error: ReleaseAdapterError): Promise<OperationView> {
    const atIso = this.now().toISOString();
    const kind = error.kind;
    const detail = describe(error);
    if (kind === 'unavailable') {
      // The request never reached the provider. Nothing changed; the approved plan may be tried again.
      store.updateLatestAttempt(op.operationId, providerKey, 'not_sent', null, atIso);
      store.transitionOperation(op.tenantId, op.operationId, ['running'], { state: 'approved' },
        [{ type: 'dispatch_not_sent', actor: SYSTEM, payload: { detail, providerWrites: 0 } }], atIso);
      throw new ReleaseError('provider_unavailable', 503, `The provider could not be reached, so nothing was sent: ${detail}`);
    }
    if (kind === 'unknown_outcome') {
      store.updateLatestAttempt(op.operationId, providerKey, 'unknown', null, atIso);
      store.transitionOperation(op.tenantId, op.operationId, ['running'],
        { state: 'uncertain', reasonCode: 'outcome_unknown', reasonDetail: detail },
        [{ type: 'outcome_unknown', actor: SYSTEM, payload: { providerKey, detail } }], atIso);
      countRelease('aegis_release_unknown_outcomes_total', 'unknown_outcome', op.tenantId);
      // Ask the provider what happened before anything else. Never a blind retry.
      return this.reconcileInternal(this.reload(op));
    }
    // The provider answered and refused: nothing was applied.
    const code: ReasonCode = kind === 'conflict' && error.details.providerCode === 'revision_conflict'
      ? 'target_changed' : 'provider_refused';
    store.updateLatestAttempt(op.operationId, providerKey, 'refused', null, atIso);
    const moved = store.transitionOperation(op.tenantId, op.operationId, ['running'],
      { state: 'failed', reasonCode: code, reasonDetail: detail, countOutcome: true },
      [{ type: 'provider_refused', actor: SYSTEM, payload: { providerKey, kind, detail, providerWrites: 0 } }], atIso);
    if (moved?.counted) countRelease('aegis_release_outcomes_failed_total', 'failed', op.tenantId);
    return this.view(this.reload(op));
  }

  /** Read the release back and decide: verified, recover, or escalate. */
  private async verifyAndFinish(op: OperationRow, adapter: ReleaseAdapter, target: ReleaseTarget): Promise<OperationView> {
    const receipt = op.receipt;
    if (!receipt) return this.escalate(op, [op.state], 'outcome_unknown', 'The operation is being verified but has no provider receipt on record');
    const verification = await this.observe(adapter, target.service, op.plan.verification.expectedVersion, op.plan.verification.expectedDigest, receipt.resultingRevision, op.plan.verification);
    const atIso = this.now().toISOString();

    if (verification.result === 'verified') {
      // The release is running and healthy. If the requester named a deployment, what it deployed is read now
      // and compared with the commit the registry records. No database lock is held while the reads are made.
      const check = await this.compareDeployment(op);
      const at = this.now().toISOString();
      const passed: NewEvent[] = [
        { type: 'verification_passed', actor: SYSTEM, payload: { verification } },
        ...(check ? [{ type: 'deployment_checked', actor: SYSTEM, payload: { check } }] : []),
      ];
      if (check?.outcome === 'differs') {
        const detail = `The release is running and healthy, but deployment ${check.deploymentId} deployed commit ${check.deployedCommit}, not ${check.expectedCommit}, the commit recorded for the approved artifact. Nothing was restored.`;
        const moved = store.transitionOperation(op.tenantId, op.operationId, ['verifying'],
          { state: 'manual_review', reasonCode: 'deployment_differs', reasonDetail: detail, verification, countOutcome: true },
          [...passed, { type: 'escalated_to_manual_review', actor: SYSTEM, payload: { reasonCode: 'deployment_differs', detail } }], at);
        if (moved?.counted) countRelease('aegis_release_outcomes_manual_review_total', 'manual_review', op.tenantId);
        return this.view(this.reload(op));
      }
      const moved = store.transitionOperation(op.tenantId, op.operationId, ['verifying'],
        { state: 'verified', verification, countOutcome: true }, passed, at);
      if (moved?.counted) countRelease('aegis_release_outcomes_verified_total', 'verified', op.tenantId);
      return this.view(this.reload(op));
    }
    if (verification.result === 'unavailable') {
      store.transitionOperation(op.tenantId, op.operationId, ['verifying'],
        { state: 'uncertain', reasonCode: 'verification_unavailable', reasonDetail: 'The provider accepted the write, but the release could not be read back', verification },
        [{ type: 'verification_unavailable', actor: SYSTEM, payload: { verification } }], atIso);
      return this.view(this.reload(op));
    }
    if (verification.result === 'concurrent_change') {
      return this.escalate(op, ['verifying'], 'concurrent_change',
        `Someone else released after this deploy: expected revision ${receipt.resultingRevision}, observed ${verification.observedRevision}. Nothing was restored.`, { verification });
    }
    store.appendEvents(op.operationId, op.tenantId, [{ type: 'verification_failed', actor: SYSTEM, payload: { verification } }], atIso);
    return this.recover(op, adapter, target, verification);
  }

  /**
   * The named deployment compared with the registry's commit, or null when the request named none. The
   * deployment id is the requester's claim; the commit and the repository are the registry's, as the plan
   * holds them under its digest. Anything short of two readable answers is `not_checked`, never a match.
   */
  private async compareDeployment(op: OperationRow): Promise<DeploymentCheck | null> {
    const { deploymentId, sourceCommit, sourceRepository } = op.plan;
    if (deploymentId === undefined) return null;
    if (sourceCommit === undefined) return { outcome: 'not_checked', reason: 'no_source_commit' };
    if (sourceRepository === undefined) return { outcome: 'not_checked', reason: 'no_source_repository' };
    if (!this.deps.readDeployment) return { outcome: 'not_checked', reason: 'reader_not_configured' };
    try {
      const reads = await this.deps.readDeployment(op.tenantId, op.operationId);
      if ('failed' in reads) return { outcome: 'not_checked', reason: reads.failed, code: /^[a-z][a-z0-9_]{0,63}$/.test(reads.code) ? reads.code : 'unknown' };
      return checkDeployment(sourceCommit, deploymentId, reads.deployment, reads.statuses);
    } catch (error) {
      logger.warn({ operationId: op.operationId, error: describe(error) }, 'The deployment reads failed');
      return { outcome: 'not_checked', reason: 'read_failed', code: 'reader_error' };
    }
  }

  /** The comparison as the operation's own signed record holds it. */
  private recordedDeploymentCheck(op: OperationRow): DeploymentCheck | null {
    if (op.plan.deploymentId === undefined) return null;
    const recorded = store.listEvents(op.tenantId, op.operationId).filter((e) => e.type === 'deployment_checked').pop();
    return (recorded?.payload['check'] as DeploymentCheck | undefined) ?? null;
  }

  private async observe(
    adapter: ReleaseAdapter, service: string, expectedVersion: string, expectedDigest: string, expectedRevision: number,
    window: { windowMs: number; intervalMs: number },
  ): Promise<VerificationRecord> {
    const maxChecks = Math.max(1, Math.floor(window.windowMs / Math.max(window.intervalMs, 1)) + 1);
    let last: Omit<VerificationRecord, 'checks' | 'windowMs' | 'verifiedAt' | 'expectedVersion'> = {
      result: 'unavailable', observedVersion: null, observedRevision: null, observedHealth: null,
    };
    let checks = 0;
    for (; checks < maxChecks;) {
      checks += 1;
      try {
        const release = await adapter.readRelease(service);
        const health = await adapter.readHealth(service);
        const observed = { observedVersion: release.version, observedRevision: release.revision, observedHealth: health.status };
        if (release.revision !== expectedRevision) {
          last = { result: 'concurrent_change', ...observed };
          break; // a later release will not un-happen by waiting
        }
        if (release.version !== expectedVersion || release.digest !== expectedDigest || health.version !== expectedVersion) {
          last = { result: 'wrong_version', ...observed };
        } else if (health.status !== 'healthy') {
          last = { result: 'unhealthy', ...observed };
        } else {
          last = { result: 'verified', ...observed };
          break;
        }
      } catch {
        last = { result: 'unavailable', observedVersion: null, observedRevision: null, observedHealth: null };
      }
      if (checks < maxChecks) await this.sleep(window.intervalMs);
    }
    return { ...last, expectedVersion, checks, windowMs: window.windowMs, verifiedAt: this.now().toISOString() };
  }

  private escalate(
    op: OperationRow, from: OperationState[], code: ReasonCode, detail: string,
    extra: { verification?: VerificationRecord; recovery?: RecoveryRecord } = {},
  ): OperationView {
    const moved = store.transitionOperation(op.tenantId, op.operationId, from,
      { state: 'manual_review', reasonCode: code, reasonDetail: detail, ...extra, countOutcome: true },
      [{ type: 'escalated_to_manual_review', actor: SYSTEM, payload: { reasonCode: code, detail } }], this.now().toISOString());
    if (moved?.counted) countRelease('aegis_release_outcomes_manual_review_total', 'manual_review', op.tenantId);
    return this.view(this.reload(op));
  }

  /** The deploy is applied but not healthy. Restore the previous release only if authorized, supported and still safe. */
  private async recover(op: OperationRow, adapter: ReleaseAdapter, target: ReleaseTarget, verification: VerificationRecord): Promise<OperationView> {
    const { plan } = op;
    const receipt = op.receipt!;
    const atIso = this.now().toISOString();
    const none = (result: RecoveryRecord['result'], detail: string): RecoveryRecord =>
      ({ result, restoredVersion: null, receipt: null, verification: null, detail });

    if (!plan.recovery.authorized || !plan.recovery.feasible) {
      const detail = plan.recovery.authorized
        ? 'The new release is not healthy and the previous artifact cannot be restored'
        : 'The new release is not healthy and automatic restore was not authorized';
      const moved = store.transitionOperation(op.tenantId, op.operationId, ['verifying'],
        { state: 'failed', reasonCode: 'unhealthy_recovery_not_authorized', reasonDetail: detail, verification, recovery: none('not_authorized', detail), countOutcome: true },
        [{ type: 'release_failed', actor: SYSTEM, payload: { detail, runningVersion: verification.observedVersion } }], atIso);
      if (moved?.counted) countRelease('aegis_release_outcomes_failed_total', 'failed', op.tenantId);
      return this.view(this.reload(op));
    }

    // Authority for the restore, as it is now.
    const decision = await this.askPolicy('restore_release', plan, plan.recovery.restoreArtifact);
    if (decision.outcome !== 'ALLOW') {
      const detail = decision.failure
        ? 'The release is unhealthy, and the policy for restoring it could not be evaluated'
        : `The release is unhealthy, and policy does not permit the restore (${decision.ruleId})`;
      return this.escalate(op, ['verifying'], 'recovery_not_permitted', detail, { verification, recovery: none('refused', detail) });
    }

    // Still safe? Only if the service is exactly where this deploy left it.
    let current: ReleaseState;
    try {
      current = await adapter.readRelease(target.service);
    } catch (error) {
      const detail = `The release is unhealthy, and the service could not be read before restoring: ${describe(error)}`;
      return this.escalate(op, ['verifying'], 'recovery_not_permitted', detail, { verification, recovery: none('refused', detail) });
    }
    if (current.revision !== receipt.resultingRevision || current.version !== plan.artifact.version) {
      const detail = `Someone else released after this deploy (revision ${current.revision}, version ${current.version}). Restoring would undo their change, so nothing was restored.`;
      return this.escalate(op, ['verifying'], 'concurrent_change', detail, { verification, recovery: none('conflict', detail) });
    }

    const providerKey = restoreKey(op);
    const request = { kind: 'restore' as const, artifact: plan.recovery.restoreArtifact, expectedRevision: receipt.resultingRevision };
    try {
      const claimed = store.transitionOperation(op.tenantId, op.operationId, ['verifying'], { state: 'recovering', verification }, [{
        type: 'recovery_intent', actor: { id: op.agentId, type: 'agent' },
        payload: { providerKey, request, policyRuleId: decision.ruleId, authorizedByApproval: store.getApproval(op.tenantId, op.operationId)?.approvalId ?? null },
      }], atIso, () => store.insertAttemptInTransaction(op.operationId, op.tenantId, 'restore', providerKey, request, atIso));
      if (!claimed) return this.view(this.reload(op));
    } catch (error) {
      const detail = `The release is unhealthy, and the intent to restore could not be recorded, so nothing was sent: ${describe(error)}`;
      return this.escalate(op, ['verifying'], 'recovery_not_permitted', detail, { verification, recovery: none('refused', detail) });
    }
    return this.sendRestore(this.reload(op), adapter, target, providerKey, request);
  }

  private async sendRestore(
    op: OperationRow, adapter: ReleaseAdapter, target: ReleaseTarget, providerKey: string,
    request: { kind: 'restore'; artifact: { version: string; digest: string }; expectedRevision: number },
  ): Promise<OperationView> {
    let record: ReceiptRecord;
    try {
      const receipt = await adapter.apply(target.service, providerKey, request);
      record = receiptRecord(providerKey, 'restore', adapter, receipt.operation, receipt.replayed, 'response');
    } catch (error) {
      const kind = error instanceof ReleaseAdapterError ? error.kind : 'unknown_outcome';
      if (kind === 'unknown_outcome' || kind === 'unavailable') {
        // Ask once whether it was applied; if that cannot be answered, a person decides.
        const found = await adapter.getOperation(target.service, providerKey).catch(() => undefined);
        if (found) {
          record = receiptRecord(providerKey, 'restore', adapter, found, false, 'reconciliation');
        } else {
          store.updateLatestAttempt(op.operationId, providerKey, found === null ? 'not_sent' : 'unknown', null, this.now().toISOString());
          const detail = found === null
            ? `The restore was not applied: ${describe(error)}`
            : `Whether the restore was applied is not known: ${describe(error)}`;
          return this.escalate(op, ['recovering'], found === null ? 'recovery_refused' : 'recovery_outcome_unknown', detail,
            { recovery: { result: found === null ? 'refused' : 'unknown', restoredVersion: null, receipt: null, verification: null, detail } });
        }
      } else {
        store.updateLatestAttempt(op.operationId, providerKey, 'refused', null, this.now().toISOString());
        const conflict = kind === 'conflict';
        const detail = `The provider refused the restore: ${describe(error)}`;
        return this.escalate(op, ['recovering'], conflict ? 'concurrent_change' : 'recovery_refused', detail,
          { recovery: { result: conflict ? 'conflict' : 'refused', restoredVersion: null, receipt: null, verification: null, detail } });
      }
    }
    store.updateLatestAttempt(op.operationId, providerKey, 'accepted', record, this.now().toISOString());
    store.appendEvents(op.operationId, op.tenantId, [{ type: 'recovery_accepted', actor: SYSTEM, payload: { receipt: record } }], this.now().toISOString());

    const restore = op.plan.recovery.restoreArtifact;
    const verification = await this.observe(adapter, target.service, restore.version, restore.digest, record.resultingRevision, op.plan.verification);
    if (verification.result !== 'verified') {
      const detail = `The restore was applied but ${restore.version} was not read back healthy (${verification.result})`;
      return this.escalate(op, ['recovering'], verification.result === 'concurrent_change' ? 'concurrent_change' : 'recovery_unverified', detail,
        { recovery: { result: 'unverified', restoredVersion: verification.observedVersion, receipt: record, verification, detail } });
    }
    const recovery: RecoveryRecord = {
      result: 'recovered', restoredVersion: restore.version, receipt: record, verification,
      detail: `${op.plan.artifact.version} was not healthy; ${restore.version} was restored and read back healthy`,
    };
    const moved = store.transitionOperation(op.tenantId, op.operationId, ['recovering'],
      { state: 'recovered', reasonCode: null, reasonDetail: recovery.detail, recovery, countOutcome: true },
      [{ type: 'recovery_verified', actor: SYSTEM, payload: { recovery } }], this.now().toISOString());
    if (moved?.counted) countRelease('aegis_release_outcomes_recovered_total', 'recovered', op.tenantId);
    return this.view(this.reload(op));
  }

  // -------------------------------------------------------------------------
  // Reconciliation
  // -------------------------------------------------------------------------

  /** Find out what the provider did for an operation that is in flight or uncertain. */
  async reconcile(caller: Caller, operationId: string): Promise<OperationView> {
    const user = this.user(caller, 'operator');
    const op = this.operationFor(user.tenantId, operationId);
    if (user.principalId !== op.requesterId && !has(caller, user, 'admin')) {
      store.appendEvents(op.operationId, op.tenantId, [{
        type: 'reconcile_refused', actor: { id: user.principalId, type: 'user' as const }, payload: { reasonCode: 'not_requester_or_admin', state: op.state },
      }], this.now().toISOString());
      throw new ReleaseError('forbidden', 403, 'Only the requester or an administrator may reconcile this operation');
    }
    if (TERMINAL_STATES.includes(op.state) || op.state === 'pending_review' || op.state === 'approved') return this.view(op);
    // An operation that moved recently is probably still being worked on; leave it alone.
    const idleMs = this.now().getTime() - Date.parse(op.updatedAt);
    if (op.state !== 'uncertain' && idleMs < this.inFlightGraceMs) return this.view(op);
    return this.reconcileInternal(op);
  }

  private async reconcileInternal(op: OperationRow): Promise<OperationView> {
    const target = this.targetOf(op.plan);
    if (!target) return this.escalate(op, [op.state], 'target_changed', 'The release target is no longer registered, so the operation cannot be reconciled');
    const adapter = this.deps.adapterFor(target);
    const atIso = this.now().toISOString();

    if (op.state === 'recovering') {
      const key = restoreKey(op);
      const found = await adapter.getOperation(target.service, key).catch(() => undefined);
      if (found === undefined) return this.view(op); // provider unreachable: still recovering, still visible
      if (found === null) {
        return this.escalate(op, ['recovering'], 'recovery_refused', 'The restore was recorded as intended but the provider has no record of it',
          { recovery: { result: 'refused', restoredVersion: null, receipt: null, verification: null, detail: 'The provider has no record of the restore' } });
      }
      return this.sendRestore(op, adapter, target, key, { kind: 'restore', artifact: op.plan.recovery.restoreArtifact, expectedRevision: found.expectedRevision });
    }

    if (op.state === 'verifying') return this.verifyAndFinish(op, adapter, target);

    if (op.state === 'uncertain' && op.reasonCode === 'verification_unavailable' && op.receipt) {
      const moved = store.transitionOperation(op.tenantId, op.operationId, ['uncertain'], { state: 'verifying' },
        [{ type: 'reconciliation_started', actor: SYSTEM, payload: { reason: 'verification_unavailable' } }], atIso);
      return moved ? this.verifyAndFinish(this.reload(op), adapter, target) : this.view(this.reload(op));
    }

    // running or uncertain: a write was intended and its outcome is not on record.
    const key = deployKey(op);
    const claimed = store.transitionOperation(op.tenantId, op.operationId, ['running', 'uncertain', 'reconciling'],
      { state: 'reconciling', reasonCode: 'outcome_unknown', reasonDetail: op.reasonDetail },
      [{ type: 'reconciliation_started', actor: SYSTEM, payload: { providerKey: key } }], atIso);
    if (!claimed) return this.view(this.reload(op));

    let found;
    try {
      found = await adapter.getOperation(target.service, key);
    } catch (error) {
      store.transitionOperation(op.tenantId, op.operationId, ['reconciling'],
        { state: 'uncertain', reasonCode: 'outcome_unknown', reasonDetail: `The provider could not be asked what happened: ${describe(error)}` },
        [{ type: 'reconciliation_unavailable', actor: SYSTEM, payload: { providerKey: key, detail: describe(error) } }], this.now().toISOString());
      return this.view(this.reload(op));
    }

    if (found) {
      const record = receiptRecord(key, 'deploy', adapter, found, false, 'reconciliation');
      store.updateLatestAttempt(op.operationId, key, 'accepted', record, this.now().toISOString());
      store.transitionOperation(op.tenantId, op.operationId, ['reconciling'], { state: 'verifying', receipt: record },
        [{ type: 'reconciled_applied', actor: SYSTEM, payload: { receipt: record } }], this.now().toISOString());
      return this.verifyAndFinish(this.reload(op), adapter, target);
    }

    // The provider has no such operation: the write was not applied. The plan is
    // still approved, and a new attempt goes through every pre-dispatch check again.
    store.updateLatestAttempt(op.operationId, key, 'not_sent', null, this.now().toISOString());
    store.transitionOperation(op.tenantId, op.operationId, ['reconciling'], { state: 'approved' },
      [{ type: 'reconciled_not_applied', actor: SYSTEM, payload: { providerKey: key, providerWrites: 0 } }], this.now().toISOString());
    return this.view(this.reload(op));
  }
}

function deployKey(op: OperationRow): string {
  return `aegis-${op.operationId}-deploy`;
}

function restoreKey(op: OperationRow): string {
  return `aegis-${op.operationId}-restore`;
}

function receiptRecord(
  providerKey: string, kind: 'deploy' | 'restore', adapter: ReleaseAdapter,
  operation: { artifact: { version: string; digest: string }; previousVersion: string; resultingRevision: number; acceptedAt: string },
  replayed: boolean, source: 'response' | 'reconciliation',
): ReceiptRecord {
  return {
    providerKey, kind,
    adapter: { id: adapter.id, version: adapter.version },
    artifact: { version: operation.artifact.version, digest: operation.artifact.digest },
    previousVersion: operation.previousVersion,
    resultingRevision: operation.resultingRevision,
    acceptedAt: operation.acceptedAt,
    replayed, source,
  };
}

function describe(error: unknown): string {
  return redactText(error instanceof Error ? error.message : String(error)).slice(0, 300);
}

function nextSteps(state: OperationState): string[] {
  switch (state) {
    case 'pending_review': return ['A reviewer other than the requester approves or rejects this exact plan digest'];
    case 'approved': return ['The requester executes the operation before the approval expires'];
    case 'running': case 'reconciling': case 'verifying': case 'recovering': return ['Wait, or reconcile if the worker stopped'];
    case 'uncertain': return ['Reconcile: ask the provider whether the write was applied'];
    case 'manual_review': return ['A person inspects the service and decides; AEGIS will not write again for this operation'];
    case 'denied': return ['Request a new plan if the release is still wanted'];
    case 'simulated': return ['Request the same release in live mode to have it reviewed'];
    default: return [];
  }
}
