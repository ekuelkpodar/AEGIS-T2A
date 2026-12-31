/**
 * Governed release API (Enterprise M1), mounted at /api/v1.
 *
 * The caller is the verified token's subject. Tenant, requester and reviewer
 * are never read from the request: bodies are strict and an unknown field is
 * a 400.
 */
import { compareOptions, OptionsAnswerSchema } from '../graph/options.js';
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { EvidenceAnswerSchema, exportReleaseEvidence } from '../release/evidence.js';
import { getReleaseService } from '../release/runtime.js';
import { AgentAnswerSchema, AgentCredentialsAnswerSchema, AgentRecordAnswerSchema, CredentialIssuedAnswerSchema, CredentialRevokedAnswerSchema, TargetPutAnswerSchema, AgentPutAnswerSchema, AgentSchema, OnePrincipalAnswerSchema, RetiredAnswerSchema, ProposalConfirmedAnswerSchema, ProposalRejectedAnswerSchema, ProposalsAnswerSchema, RolesSetAnswerSchema, RegistryEventsAnswerSchema, ApproveAgentSchema, PrincipalsAnswerSchema, TargetsAnswerSchema, IssueCredentialSchema, NewUserSchema, ReasonSchema, RolesSchema, TargetSchema, TenantRegistry } from '../release/registry.js';
import { DelegationService, GrantSchema, GrantsAnswerSchema, OneGrantAnswerSchema, ReasonSchema as DelegationReasonSchema } from '../release/delegation.js';
import { AgentInventorySchema } from '../release/agent-inventory.js';
import { ChangeApprovedAnswerSchema, ChangeSchema, OneChangeAnswerSchema, PolicyChangesAnswerSchema, ReasonSchema as PolicyReasonSchema, TenantPolicyAnswerSchema, TenantPolicyService } from '../release/tenant-policy.js';
import { getPrincipal } from '../release/store.js';
import { DeclaredOperationsAnswerSchema, describeDeclaredOperations } from '../executor/named-operations.js';
import { ModelUsageAnswerSchema, readModelUsage } from '../providers/llm/usage.js';
import { UsageCostAnswerSchema, priceUsage } from '../providers/llm/rate-card.js';
import { ModelCallsAnswerSchema, ModelCallQueryError, readModelCalls } from '../providers/llm/calls.js';
import { outcomeCost, periodOf, PeriodError, OutcomeCostAnswerSchema } from '../release/outcome-cost.js';
import { OPERATION_STATES, OperationViewSchema, OutcomesAnswerSchema, ReleaseError, ReleaseRequestSchema, type OperationState } from '../release/types.js';
import { principalOf, requireRole } from './auth.js';
import { accepts, answers, readsNothing } from './openapi.js';

const DecisionSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  planDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  reason: z.string().max(500).optional(),
}).strict();

/** A release, as every route that answers with one sends it. */
const OneOperationSchema = z.object({ operation: OperationViewSchema }).strict();
/** The answer to a release request: 201 with `created` true, or 200 with `created` false when the same request was made before. */
const ReleaseRequestedSchema = z.object({ operation: OperationViewSchema, created: z.boolean() }).strict();

/**
 * What `GET /approvals/inbox` answers: the releases waiting for review that the caller could decide, and the
 * caller's own requests among those waiting, which someone else must review. A test parses the server's real
 * answer with it for a reviewer and for the requester.
 */
const InboxAnswerSchema = z.object({
  reviewable: z.array(OperationViewSchema),
  ownRequests: z.array(z.object({ operationId: z.string(), reason: z.string() }).strict()),
}).strict();

const ListQuerySchema = z.object({
  state: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
}).strict();

const NoBody = z.object({}).strict();

// Example requests for the API reference. Synthetic values only; a test parses each with its route's schema.
const EXAMPLE_DIGEST = `sha256:${'0123456789abcdef'.repeat(4)}`;
const EXAMPLES = {
  release: { service: 'billing-api', environment: 'staging', artifact: { version: '2.4.1', digest: EXAMPLE_DIGEST }, agentId: 'release-agent', idempotencyKey: 'example-release-0001', note: 'Synthetic example' },
  decision: { decision: 'approved', planDigest: EXAMPLE_DIGEST, reason: 'Reviewed the plan and its simulation' },
  grant: { agentId: 'release-agent', granteeId: 'example.operator', scopes: ['release:deploy:billing-api:staging'], reason: 'Covers the on-call rota' },
  policyChange: { releaseFreeze: true, reason: 'Freeze for the quarter-end close' },
  user: { principalId: 'example.operator', displayName: 'Example Operator', roles: ['operator'] },
  agent: { principalId: 'release-agent', displayName: 'Release agent', ownerId: 'example.operator', scopes: ['release:deploy:billing-api:staging'], delegators: ['example.operator'], purpose: 'Releases the billing service to staging' },
  target: { project: 'payments', service: 'billing-api', environment: 'staging', owner: 'Payments team', accountableTeam: 'Platform', allowedArtifacts: [{ version: '2.4.1', digest: EXAMPLE_DIGEST }] },
  reason: { reason: 'No longer needed' },
  nothing: {},
  rejectChange: { reason: 'Not agreed for this quarter' },
  roles: { roles: ['operator', 'approver'], reason: 'Joins the approvers for staging releases' },
  suspend: { reason: 'On leave until the next review' },
  reactivate: { reason: 'Back from leave' },
  retire: { reason: 'Left the team' },
  rejectProposal: { reason: 'Not the change that was meant' },
  approveAgent: { reason: 'Reviewed its scopes and its owner', nextReviewAt: '2030-01-01T00:00:00.000Z' },
  activateAgent: { reason: 'Approved and ready to run' },
  issue: { ttlMinutes: 60 },
  revokeIssued: { reason: 'Replaced after the review' },
} as const;

// Queries of the period reads. A parameter the schema does not name is not an error and decides nothing.
const dayText = (which: 'from' | 'to') => {
  const message = `${which} must be a day written as YYYY-MM-DD`;
  return z.string({ error: message }).regex(/^\d{4}-\d{2}-\d{2}$/, message).optional();
};
const PeriodQuerySchema = z.object({ from: dayText('from'), to: dayText('to') });
const INTENT_ID_MESSAGE = 'intentId must be an intent id';
const MAX_CALLS_MESSAGE = 'maxCalls must be a whole number from 1 to 500';
const ModelCallsQuerySchema = PeriodQuerySchema.extend({
  intentId: z.string({ error: INTENT_ID_MESSAGE }).regex(/^[A-Za-z0-9_-]{1,80}$/, INTENT_ID_MESSAGE).optional(),
  // Digits only, as before: "1e2" and " 5" are not whole numbers written plainly.
  maxCalls: z.preprocess(
    (raw) => (typeof raw === 'string' && /^\d{1,4}$/.test(raw) ? Number(raw) : Number.NaN),
    z.number({ error: MAX_CALLS_MESSAGE }).int(MAX_CALLS_MESSAGE).min(1, MAX_CALLS_MESSAGE).max(500, MAX_CALLS_MESSAGE),
  ).optional(),
});

/**
 * A query read with its schema. When it does not fit, the refusal is the first one in the order these routes have
 * always given them (the end of the period, its start, then anything else), and `value` holds the days that did fit,
 * so that a period that is not one can still be named before a bad limit.
 */
function readQuery<S extends z.ZodType<{ from?: string | undefined; to?: string | undefined }>>(schema: S, raw: unknown):
  { value: z.output<S> } | { refusal: string; field: 'to' | 'from' | 'other'; value: { from?: string | undefined; to?: string | undefined } } {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return { value: parsed.data };
  const of = (name: string) => parsed.error.issues.find((issue) => issue.path[0] === name);
  const first = of('to') ?? of('from') ?? of('intentId') ?? parsed.error.issues[0]!;
  const field = first.path[0] === 'to' ? 'to' : first.path[0] === 'from' ? 'from' : 'other';
  const days = PeriodQuerySchema.safeParse(raw);
  return { refusal: first.message, field, value: days.success ? days.data : {} };
}

/** The wrapped function is kept on the handler as `inner`, so that a test can read what the route really does. */
function handle(fn: (req: Request, res: Response) => Promise<void> | void): RequestHandler {
  const wrapped: RequestHandler = async (req: Request, res: Response, next: NextFunction) => {
    try {
      await fn(req, res);
    } catch (error) {
      if (error instanceof ReleaseError) {
        res.status(error.httpStatus).json({ error: error.message, code: error.code, requestId: req.headers['x-request-id'] });
        return;
      }
      if (error instanceof z.ZodError) {
        res.status(400).json({
          error: 'Validation error', code: 'invalid_request',
          details: error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`),
          requestId: req.headers['x-request-id'],
        });
        return;
      }
      next(error);
    }
  };
  return Object.assign(wrapped, { inner: fn });
}

export function createReleaseRouter(): Router {
  const router = Router();
  const anyRole = requireRole('operator', 'approver', 'assessor');

  router.post('/operations/releases', requireRole('operator'), accepts({ body: ReleaseRequestSchema, example: EXAMPLES.release }), answers(ReleaseRequestedSchema, [201, 200]), handle(async (req, res) => {
    const { operation, created } = await getReleaseService().request(principalOf(res), req.body);
    res.status(created ? 201 : 200).json({ operation, created });
  }));

  router.get('/operations', anyRole, accepts({ query: ListQuerySchema }), answers(z.object({ operations: z.array(OperationViewSchema) }).strict()), handle((req, res) => {
    const query = ListQuerySchema.parse(req.query);
    const states = query.state?.split(',').map((s) => s.trim()).filter(Boolean);
    const unknown = states?.filter((s) => !(OPERATION_STATES as readonly string[]).includes(s)) ?? [];
    if (unknown.length > 0) throw new ReleaseError('invalid_request', 400, `Unknown state: ${unknown.join(', ')}`);
    res.json({ operations: getReleaseService().list(principalOf(res), { states: states as OperationState[] | undefined, limit: query.limit }) });
  }));

  // The tenant's priced model cost over its verified live releases in a period, or why no figure can be given.
  router.get('/operations/outcomes/cost', anyRole, accepts({ query: PeriodQuerySchema }), answers(OutcomeCostAnswerSchema), handle((req, res) => {
    const query = readQuery(PeriodQuerySchema, req.query);
    if ('refusal' in query && query.field !== 'other') { res.status(400).json({ error: query.refusal, code: 'validation_error' }); return; }
    let period;
    try { period = periodOf(query.value.from, query.value.to); } catch (error) {
      if (error instanceof PeriodError) { res.status(400).json({ error: error.message, code: 'validation_error' }); return; }
      throw error;
    }
    // The tenant is the caller's own, resolved as for the plain counts.
    res.json(outcomeCost(getReleaseService().outcomes(principalOf(res)).tenantId, period));
  }));
  router.get('/operations/outcomes', anyRole, readsNothing(), answers(OutcomesAnswerSchema), handle((_req, res) => {
    res.json({ outcomes: getReleaseService().outcomes(principalOf(res)) });
  }));

  /** Plans waiting for a decision that the caller could give: pending, and not their own request. */
  router.get('/approvals/inbox', requireRole('approver'), readsNothing(), answers(InboxAnswerSchema), handle((_req, res) => {
    const caller = principalOf(res);
    const pending = getReleaseService().list(caller, { states: ['pending_review'] });
    res.json({
      reviewable: pending.filter((o) => o.requesterId !== caller.sub),
      ownRequests: pending.filter((o) => o.requesterId === caller.sub).map((o) => ({
        operationId: o.operationId, reason: 'You requested this release, so someone else must review it',
      })),
    });
  }));

  router.get('/operations/:operationId', anyRole, readsNothing(), answers(OneOperationSchema), handle((req, res) => {
    res.json({ operation: getReleaseService().get(principalOf(res), req.params['operationId']!) });
  }));

  router.post('/operations/:operationId/decision', requireRole('approver'), accepts({ body: DecisionSchema, example: EXAMPLES.decision }), answers(OneOperationSchema), handle(async (req, res) => {
    const body = DecisionSchema.parse(req.body);
    res.json({ operation: await getReleaseService().decide(principalOf(res), req.params['operationId']!, body) });
  }));

  router.post('/operations/:operationId/execute', requireRole('operator'), accepts({ body: NoBody, example: EXAMPLES.nothing }), answers(OneOperationSchema), handle(async (req, res) => {
    NoBody.parse(req.body ?? {});
    res.json({ operation: await getReleaseService().execute(principalOf(res), req.params['operationId']!) });
  }));

  router.post('/operations/:operationId/reconcile', requireRole('operator'), accepts({ body: NoBody, example: EXAMPLES.nothing }), answers(OneOperationSchema), handle(async (req, res) => {
    NoBody.parse(req.body ?? {});
    res.json({ operation: await getReleaseService().reconcile(principalOf(res), req.params['operationId']!) });
  }));

  // Release, defer and staged rollout set out from the one reading recorded with the release. Reads only.
  router.get('/operations/:operationId/options', anyRole, readsNothing(), answers(OptionsAnswerSchema), handle((req, res) => {
    const op = getReleaseService().get(principalOf(res), req.params['operationId']!);
    res.json({ operationId: op.operationId, planDigest: op.planDigest, comparison: compareOptions(op.plan, op.simulation) });
  }));

  router.get('/operations/:operationId/evidence', anyRole, readsNothing(), answers(EvidenceAnswerSchema), handle((req, res) => {
    const caller = principalOf(res);
    getReleaseService(); // capability check
    // Tenant from the registry; the same 404 for "no such operation" and "another tenant's".
    const tenantId = getPrincipal(caller.sub)?.tenantId;
    const pkg = tenantId ? exportReleaseEvidence(tenantId, req.params['operationId']!, new Date().toISOString()) : null;
    if (!pkg) throw new ReleaseError('not_found', 404, 'Operation not found');
    res.json({ evidence: pkg });
  }));

  // ---- Delegation grants (Enterprise M2): pass on, for a while, part of what you may do through an agent. ----
  const delegation = new DelegationService();
  router.post('/delegations', requireRole('operator'), accepts({ body: GrantSchema, example: EXAMPLES.grant }), answers(OneGrantAnswerSchema, [201]), handle((req, res) => {
    getReleaseService();
    res.status(201).json({ grant: delegation.grant(principalOf(res), req.body) });
  }));
  router.get('/delegations', anyRole, readsNothing(), answers(GrantsAnswerSchema), handle((_req, res) => {
    getReleaseService();
    res.json({ grants: delegation.list(principalOf(res)) });
  }));
  router.post('/delegations/:grantId/revoke', anyRole, accepts({ body: DelegationReasonSchema, example: EXAMPLES.reason }), answers(OneGrantAnswerSchema), handle((req, res) => {
    getReleaseService();
    res.json({ grant: delegation.revoke(principalOf(res), req.params['grantId']!, req.body) });
  }));

  // ---- The tenant's own release policy (Enterprise M2): proposed by a policy author, approved by someone else. ----
  const tenantPolicy = new TenantPolicyService();
  const member = requireRole('operator', 'approver', 'assessor', 'policy_author');
  router.get('/tenant/policy', member, readsNothing(), answers(TenantPolicyAnswerSchema), handle((_req, res) => {
    getReleaseService();
    res.json({ policy: tenantPolicy.current(principalOf(res)) });
  }));
  // Measured model usage for the caller's own tenant: calls a model answered and the token counts providers reported.
  router.get('/tenant/model-usage', member, readsNothing(), answers(ModelUsageAnswerSchema), handle((_req, res) => {
    getReleaseService();
    res.json({ usage: readModelUsage(tenantPolicy.current(principalOf(res)).tenantId) });
  }));
  // The same measured usage with its cost under the installation's recorded rate cards. A missing price is unknown, not zero.
  router.get('/tenant/model-usage/cost', member, readsNothing(), answers(UsageCostAnswerSchema), handle((_req, res) => {
    getReleaseService();
    res.json(priceUsage(readModelUsage(tenantPolicy.current(principalOf(res)).tenantId)));
  }));
  // The tenant's own model calls in a period, one row per request sent, each with its cost where one can be worked out.
  router.get('/tenant/model-calls', member, accepts({ query: ModelCallsQuerySchema }), answers(ModelCallsAnswerSchema), handle((req, res) => {
    getReleaseService();
    const query = readQuery(ModelCallsQuerySchema, req.query);
    try {
      // A day that is not written as one is refused first; then a period that is not one; then the rest.
      if ('refusal' in query && query.field !== 'other') throw new PeriodError(query.refusal);
      const period = periodOf(query.value.from, query.value.to);
      if ('refusal' in query) throw new ModelCallQueryError(query.refusal);
      const { intentId, maxCalls } = query.value;
      res.json(readModelCalls(tenantPolicy.current(principalOf(res)).tenantId, { from: period.from, to: period.to }, { intentId, maxCalls }));
    } catch (error) {
      if (error instanceof PeriodError || error instanceof ModelCallQueryError) { res.status(400).json({ error: error.message, code: 'validation_error' }); return; }
      throw error;
    }
  }));
  // What the installation declares, for the people who decide what their tenant enables.
  router.get('/tenant/operations', member, readsNothing(), answers(DeclaredOperationsAnswerSchema), handle((_req, res) => {
    getReleaseService();
    const policy = tenantPolicy.current(principalOf(res));
    res.json({
      operations: describeDeclaredOperations().map((op) => ({
        ...op,
        enabled: policy.enabledOperations.includes(op.id),
        // False when the declaration is not the one this tenant reviewed: its plans cannot use it until it is enabled again.
        reviewed: policy.enabledOperationDigests[op.id] === op.digest,
      })),
    });
  }));
  router.get('/tenant/policy/changes', member, readsNothing(), answers(PolicyChangesAnswerSchema), handle((_req, res) => {
    getReleaseService();
    res.json({ changes: tenantPolicy.list(principalOf(res)) });
  }));
  router.post('/tenant/policy/changes', requireRole('policy_author'), accepts({ body: ChangeSchema, example: EXAMPLES.policyChange }), answers(OneChangeAnswerSchema, [201]), handle((req, res) => {
    getReleaseService();
    res.status(201).json({ change: tenantPolicy.propose(principalOf(res), req.body) });
  }));
  router.post('/tenant/policy/changes/:changeId/approve', requireRole('admin'), readsNothing(), answers(ChangeApprovedAnswerSchema), handle((req, res) => {
    getReleaseService();
    res.json(tenantPolicy.approve(principalOf(res), req.params['changeId']!));
  }));
  router.post('/tenant/policy/changes/:changeId/reject', member, accepts({ body: PolicyReasonSchema, example: EXAMPLES.rejectChange }), answers(OneChangeAnswerSchema), handle((req, res) => {
    getReleaseService();
    res.json({ change: tenantPolicy.reject(principalOf(res), req.params['changeId']!, req.body) });
  }));

  // ---- Tenant registry (Enterprise M2). The admin role, and only within the caller's own tenant. ----
  const registry = new TenantRegistry();
  const admin = requireRole('admin');
  const enabled = (): void => { getReleaseService(); }; // same capability switch as the release routes

  router.get('/tenant/principals', admin, readsNothing(), answers(PrincipalsAnswerSchema), handle((_req, res) => {
    enabled();
    res.json({ principals: registry.listPrincipals(principalOf(res)) });
  }));
  router.post('/tenant/users', admin, accepts({ body: NewUserSchema, example: EXAMPLES.user }), answers(OnePrincipalAnswerSchema, [201]), handle((req, res) => {
    enabled();
    res.status(201).json({ principal: registry.registerUser(principalOf(res), req.body) });
  }));
  router.put('/tenant/agents', admin, accepts({ body: AgentSchema, example: EXAMPLES.agent }), answers(AgentPutAnswerSchema, [201, 200]), handle((req, res) => {
    enabled();
    const { agent, created, record } = registry.putAgent(principalOf(res), req.body);
    res.status(created ? 201 : 200).json({ principal: agent, created, record });
  }));
  for (const [action, status] of [['suspend', 'suspended'], ['reactivate', 'active']] as const) {
    router.post(`/tenant/principals/:principalId/${action}`, admin, accepts({ body: ReasonSchema, example: EXAMPLES[action] }), answers(OnePrincipalAnswerSchema), handle((req, res) => {
      enabled();
      res.json({ principal: registry.setStatus(principalOf(res), req.params['principalId']!, status, req.body) });
    }));
  }
  router.put('/tenant/principals/:principalId/roles', admin, accepts({ body: RolesSchema, example: EXAMPLES.roles }), answers(RolesSetAnswerSchema, [200, 202]), handle((req, res) => {
    enabled();
    const { principal, proposal } = registry.setRoles(principalOf(res), req.params['principalId']!, req.body);
    // 202: recorded, but nothing changes until a second administrator confirms.
    res.status(proposal ? 202 : 200).json({ principal, proposal });
  }));
  router.post('/tenant/principals/:principalId/retire', admin, accepts({ body: ReasonSchema, example: EXAMPLES.retire }), answers(RetiredAnswerSchema, [200, 202]), handle((req, res) => {
    enabled();
    const { principal, proposal } = registry.retire(principalOf(res), req.params['principalId']!, req.body);
    res.status(proposal ? 202 : 200).json({ principal, proposal });
  }));
  router.get('/tenant/proposals', admin, readsNothing(), answers(ProposalsAnswerSchema), handle((_req, res) => {
    enabled();
    res.json({ proposals: registry.listProposals(principalOf(res)) });
  }));
  router.post('/tenant/proposals/:proposalId/confirm', admin, readsNothing(), answers(ProposalConfirmedAnswerSchema), handle((req, res) => {
    enabled();
    res.json(registry.confirmProposal(principalOf(res), req.params['proposalId']!));
  }));
  router.post('/tenant/proposals/:proposalId/reject', admin, accepts({ body: ReasonSchema, example: EXAMPLES.rejectProposal }), answers(ProposalRejectedAnswerSchema), handle((req, res) => {
    enabled();
    res.json({ proposal: registry.rejectProposal(principalOf(res), req.params['proposalId']!, req.body) });
  }));
  // The tenant's agents with their records, and what is not recorded about each. Reads only.
  router.get('/tenant/agents', admin, readsNothing(), answers(AgentInventorySchema), handle((_req, res) => {
    enabled();
    res.json(registry.listAgents(principalOf(res)));
  }));
  router.get('/tenant/agents/:agentId', admin, readsNothing(), answers(AgentAnswerSchema), handle((req, res) => {
    enabled();
    const { agent, record } = registry.getAgent(principalOf(res), req.params['agentId']!);
    res.json({ principal: agent, record });
  }));
  router.post('/tenant/agents/:agentId/approve', admin, accepts({ body: ApproveAgentSchema, example: EXAMPLES.approveAgent }), answers(AgentRecordAnswerSchema), handle((req, res) => {
    enabled();
    res.json({ record: registry.approveAgent(principalOf(res), req.params['agentId']!, req.body) });
  }));
  router.post('/tenant/agents/:agentId/activate', admin, accepts({ body: ReasonSchema, example: EXAMPLES.activateAgent }), answers(AgentRecordAnswerSchema), handle((req, res) => {
    enabled();
    res.json({ record: registry.activateAgent(principalOf(res), req.params['agentId']!, req.body) });
  }));
  router.post('/tenant/agents/:agentId/credentials', admin, accepts({ body: IssueCredentialSchema, example: EXAMPLES.issue }), answers(CredentialIssuedAnswerSchema, [201]), handle((req, res) => {
    enabled();
    // The only time the credential is ever sent. Not cached by anything in between.
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json(registry.issueAgentCredential(principalOf(res), req.params['agentId']!, req.body));
  }));
  router.get('/tenant/agents/:agentId/credentials', admin, readsNothing(), answers(AgentCredentialsAnswerSchema), handle((req, res) => {
    enabled();
    res.json({ credentials: registry.listAgentCredentials(principalOf(res), req.params['agentId']!) });
  }));
  router.post('/tenant/agents/:agentId/credentials/:credentialId/revoke', admin, accepts({ body: ReasonSchema, example: EXAMPLES.revokeIssued }), answers(CredentialRevokedAnswerSchema), handle((req, res) => {
    enabled();
    res.json({ credential: registry.revokeAgentCredential(principalOf(res), req.params['agentId']!, req.params['credentialId']!, req.body) });
  }));
  router.get('/tenant/targets', admin, readsNothing(), answers(TargetsAnswerSchema), handle((_req, res) => {
    enabled();
    res.json({ targets: registry.listTargets(principalOf(res)) });
  }));
  router.put('/tenant/targets', admin, accepts({ body: TargetSchema, example: EXAMPLES.target }), answers(TargetPutAnswerSchema), handle((req, res) => {
    enabled();
    res.json({ target: registry.putTarget(principalOf(res), req.body) });
  }));
  router.get('/tenant/registry-events', admin, readsNothing(), answers(RegistryEventsAnswerSchema), handle((_req, res) => {
    enabled();
    res.json({ events: registry.events(principalOf(res)) });
  }));

  return router;
}
