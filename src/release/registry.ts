/**
 * Tenant registry (Enterprise M2, first slice): who exists in a tenant, which
 * agents may act for whom, and where releases may go.
 *
 * Authority comes from two things the server holds, never from a request
 * field: the verified token's `admin` role, and the caller's own registration
 * as an active user of the tenant being changed. An administrator of one
 * tenant has no reach into another. Every change is written with a
 * hash-linked, signed registry event in the same transaction; if the event
 * cannot be written, the change is not made.
 *
 * Creating a tenant and its first administrator is a host operation
 * (`aegis tenant bootstrap`), not an API call.
 */
import { agentInventory, type AgentInventory } from './agent-inventory.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { execute, queryAll, queryOne, transaction } from '../core/database.js';
import { canonicalJson, sha256, sign } from '../core/crypto.js';
import { ArtifactSchema, RELEASE_ADAPTER_ID, RELEASE_ADAPTER_VERSION } from './adapter.js';
import {
  AGENT_CREDENTIAL_DEFAULT_TTL_MS, AGENT_CREDENTIAL_MAX_TTL_MS, getAgentCredential, issueAgentCredential, listAgentCredentials,
  revokeAgentCredential, type AgentCredentialRecord,
} from './agent-credentials.js';
import {
  AUTONOMY_CEILINGS, DATA_CLASSES, DEFAULT_REVIEW_DAYS, MAX_REVIEW_DAYS, getAgentRecord, putAgentRecord, widens, type AgentRecord,
} from './agent-records.js';
import { redact } from './redact.js';
import {
  GENESIS_HASH, REGISTRY_ROLES, getPrincipal, holdsRole, upsertPrincipal, upsertTarget,
  type GovernedPrincipal, type ReleaseTarget,
  sourceRepositoryOf,
} from './store.js';
import { ReleaseError } from './types.js';

const ID = /^[a-z0-9][a-z0-9._-]{1,62}[a-z0-9]$/;
const SCOPE = /^release:(deploy|read):[a-z0-9][a-z0-9-]{0,62}:(development|staging|production)$/;
const idSchema = z.string().regex(ID, 'lowercase letters, digits, ".", "_" or "-", 3 to 64 characters');
const name = z.string().min(1).max(120);

const rolesSchema = z.array(z.enum(REGISTRY_ROLES)).max(REGISTRY_ROLES.length);
export const NewUserSchema = z.object({ principalId: idSchema, displayName: name, roles: rolesSchema.default([]) }).strict();
export const RolesSchema = z.object({ roles: rolesSchema, reason: z.string().min(3).max(300) }).strict();
export const AgentSchema = z.object({
  principalId: idSchema,
  displayName: name,
  ownerId: idSchema,
  scopes: z.array(z.string().regex(SCOPE, 'release:<deploy|read>:<service>:<environment>')).max(50),
  delegators: z.array(idSchema).max(50),
  /** When true, a release request through this agent must carry the agent's own credential. */
  credentialRequired: z.boolean().optional(),
  // The agent's record. Left as it is when an update does not say.
  purpose: z.string().max(300).optional(),
  accountableTeam: z.string().max(120).optional(),
  approvedModels: z.array(z.string().min(1).max(100)).max(20).optional(),
  dataClasses: z.array(z.enum(DATA_CLASSES)).max(DATA_CLASSES.length).optional(),
  autonomyCeiling: z.enum(AUTONOMY_CEILINGS).optional(),
  budgetMinor: z.number().int().min(0).max(1_000_000).nullable().optional(),
  governance: z.enum(['governed', 'inventory_only']).optional(),
}).strict();
export const ApproveAgentSchema = z.object({
  reason: z.string().min(3).max(300),
  /** When the agent must be reviewed again. Default 180 days from now; at most 366. */
  nextReviewAt: z.string().datetime().optional(),
}).strict();
export const IssueCredentialSchema = z.object({
  ttlMinutes: z.number().int().min(1).max(AGENT_CREDENTIAL_MAX_TTL_MS / 60_000).optional(),
}).strict();
/**
 * An artifact a target accepts. `commit` is the source commit it was built from, when the tenant records one:
 * it is what a deployment read from a source host can be compared with. It is set here, by an administrator,
 * and never taken from a release request.
 */
export const AllowedArtifactSchema = ArtifactSchema.extend({ commit: z.string().regex(/^[0-9a-f]{40}$/, 'must be a full 40-character lower-case commit id').optional() }).strict();
export const TargetSchema = z.object({
  project: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  service: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  environment: z.enum(['development', 'staging', 'production']),
  owner: name,
  accountableTeam: name,
  allowedArtifacts: z.array(AllowedArtifactSchema).max(200),
  /** The business service this target is part of, in the tenant's own words. */
  businessService: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._&/-]{0,79}$/).optional(),
  /** The tenant's own sensitivity label ("internal", "CUI", ...). Which labels exist is the tenant's to decide; nothing here ranks them. */
  sensitivity: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/).optional(),
  /** Where the target's source lives. The owner and name follow GitHub's own limits; nothing is read from it here. */
  sourceRepository: z.object({
    provider: z.literal('github'),
    owner: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/),
    repo: z.string().regex(/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/),
  }).strict().optional(),
  dependencies: z.array(z.object({
    service: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/), relation: z.string().min(1).max(40), owner: name,
    observedAt: z.string().datetime().nullable(),
  }).strict()).max(100).default([]),
}).strict();
export const ReasonSchema = z.object({ reason: z.string().min(3).max(300) }).strict();

export interface Tenant {
  tenantId: string;
  displayName: string;
  status: 'active' | 'suspended';
}

const principalSchema = z.object({
  principalId: z.string(),
  tenantId: z.string(),
  kind: z.enum(['user', 'agent']),
  status: z.enum(['active', 'suspended']),
  displayName: z.string().nullable(),
  scopes: z.array(z.string()),
  delegators: z.array(z.string()),
  ownerId: z.string().nullable(),
  roles: z.array(z.string()),
  retiredAt: z.string().nullable(),
  credentialRequired: z.boolean(),
  synthetic: z.boolean(),
}).strict();

/** What `GET /tenant/principals` answers, for the API reference. A test parses the server's real answer with it. */
export const PrincipalsAnswerSchema = z.object({ principals: z.array(principalSchema) }).strict();

const agentRecordSchema = z.object({
    tenantId: z.string(), agentId: z.string(), purpose: z.string(), accountableTeam: z.string(), approvedModels: z.array(z.string()),
    dataClasses: z.array(z.string()), autonomyCeiling: z.enum(['read_only', 'propose', 'act_with_approval']), budgetMinor: z.number().nullable(),
    governance: z.enum(['governed', 'inventory_only']), lifecycle: z.enum(['registered', 'approved', 'active']), registeredBy: z.string(),
    approvedBy: z.string().nullable(), approvedAt: z.string().nullable(), lastReviewAt: z.string().nullable(), nextReviewAt: z.string().nullable(),
    version: z.number(),
  }).strict();

/**
 * What `GET /tenant/agents/:agentId` answers, for the API reference: the agent and its record, which is null for
 * an agent registered before records existed. A test parses the server's real answer with it for each.
 */
export const AgentAnswerSchema = z.object({
  principal: principalSchema,
  record: agentRecordSchema.nullable(),
}).strict();

const proposalSchema = z.object({
  proposalId: z.string(),
  tenantId: z.string(),
  type: z.enum(['remove_admin_role', 'retire_user']),
  subject: z.string(),
  payload: z.record(z.string(), z.unknown()),
  reason: z.string(),
  proposedBy: z.string(),
  proposedAt: z.string(),
  expiresAt: z.string(),
  status: z.enum(['pending', 'confirmed', 'rejected', 'expired']),
  decidedBy: z.string().nullable(),
  decidedAt: z.string().nullable(),
}).strict();

/**
 * What `GET /tenant/proposals` answers, for the API reference: changes that wait for a second administrator.
 * A proposal's payload is described only as an object. A test parses the server's real answer with it.
 */
export const ProposalsAnswerSchema = z.object({ proposals: z.array(proposalSchema) }).strict();

/** What registering a user (201), suspending a principal and reactivating one answer: the principal as it now stands. */
export const OnePrincipalAnswerSchema = z.object({ principal: principalSchema }).strict();
/** What registering or changing an agent answers: 201 with `created` true for a new agent, 200 with `created` false for a change. */
export const AgentPutAnswerSchema = AgentAnswerSchema.extend({ created: z.boolean() }).strict();
/**
 * What retiring a principal answers. 200, for an agent: it is retired and `proposal` is null. 202, for a user:
 * nothing has changed; the principal is as it was and `proposal` is the retirement that waits for a second
 * administrator.
 */
export const RetiredAnswerSchema = z.object({ principal: principalSchema, proposal: proposalSchema.nullable() }).strict();

/** What confirming a proposal answers: the principal as the change left it, and the proposal, now confirmed. */
export const ProposalConfirmedAnswerSchema = z.object({ principal: principalSchema, proposal: proposalSchema }).strict();
/** What turning a proposal down answers: the proposal, now rejected. Nothing else changed. */
export const ProposalRejectedAnswerSchema = z.object({ proposal: proposalSchema }).strict();

/**
 * What setting a user's roles answers. 200: the roles were changed and `proposal` is null. 202: nothing has
 * changed; the principal is as it was and `proposal` is the change that waits for a second administrator.
 */
export const RolesSetAnswerSchema = z.object({ principal: principalSchema, proposal: proposalSchema.nullable() }).strict();

/**
 * What `GET /tenant/registry-events` answers, for the API reference: the tenant's registry records in order,
 * each linked to the one before and signed. A record's payload is described only as an object.
 * A test parses the server's real answer with it.
 */
export const RegistryEventsAnswerSchema = z.object({
  events: z.array(z.object({
    tenantId: z.string(), seq: z.number(), type: z.string(), occurredAt: z.string(),
    actor: z.object({ id: z.string(), type: z.enum(['user', 'host']) }).strict(),
    subject: z.string(), payload: z.record(z.string(), z.unknown()), prevHash: z.string(), recordHash: z.string(), signature: z.string(),
  }).strict()),
}).strict();

const credentialRowSchema = z.object({
    credentialId: z.string(), tenantId: z.string(), agentId: z.string(), issuedBy: z.string(), issuedAt: z.string(), expiresAt: z.string(),
    revokedAt: z.string().nullable(), revokedBy: z.string().nullable(),
  }).strict();

/**
 * What `GET /tenant/agents/:agentId/credentials` answers, for the API reference: what was issued, by whom and
 * until when. The row is strict and has no field for a credential or a digest of one. A test parses the
 * server's real answer with it and checks that an issued credential is not in it.
 */
export const AgentCredentialsAnswerSchema = z.object({ credentials: z.array(credentialRowSchema) }).strict();

const targetSchema = z.object({
    tenantId: z.string(),
    project: z.string(),
    service: z.string(),
    environment: z.string(),
    owner: z.string(),
    accountableTeam: z.string(),
    adapterId: z.string(),
    adapterVersion: z.string(),
    allowedArtifacts: z.array(z.object({ version: z.string(), digest: z.string(), commit: z.string().optional() }).strict()),
    dependencies: z.array(z.object({ service: z.string(), relation: z.string(), owner: z.string(), observedAt: z.string().nullable() }).strict()),
    synthetic: z.boolean(),
    sourceRepository: z.object({ provider: z.literal('github'), owner: z.string(), repo: z.string() }).strict().optional(),
    businessService: z.string().optional(),
    sensitivity: z.string().optional(),
}).strict();

/**
 * What `GET /tenant/targets` answers, for the API reference. A source repository, a business service and a
 * sensitivity are present only when the tenant recorded one; absent never means "none". A test parses the
 * server's real answer with it, for a target that records them and one that does not.
 */
export const TargetsAnswerSchema = z.object({ targets: z.array(targetSchema) }).strict();

/** What recording a target answers: the target as it now stands. */
export const TargetPutAnswerSchema = z.object({ target: targetSchema }).strict();
/** What approving an agent and activating one answer: the agent's record as it now stands. */
export const AgentRecordAnswerSchema = z.object({ record: agentRecordSchema }).strict();
/**
 * What issuing an agent credential answers (201): the credential itself, sent this once and never again, and the
 * row that every later read shows in its place.
 */
export const CredentialIssuedAnswerSchema = z.object({ credential: z.string(), record: credentialRowSchema }).strict();
/** What revoking an agent credential answers: its row, now revoked. No credential. */
export const CredentialRevokedAnswerSchema = z.object({ credential: credentialRowSchema }).strict();

export interface RegistryEvent {
  tenantId: string;
  seq: number;
  type: string;
  occurredAt: string;
  actor: { id: string; type: 'user' | 'host' };
  subject: string;
  payload: Record<string, unknown>;
  prevHash: string;
  recordHash: string;
  signature: string;
}

/** A change that takes effect only when a second administrator confirms it. */
export interface RegistryProposal {
  proposalId: string;
  tenantId: string;
  type: 'remove_admin_role' | 'retire_user';
  subject: string;
  payload: Record<string, unknown>;
  reason: string;
  proposedBy: string;
  proposedAt: string;
  expiresAt: string;
  status: 'pending' | 'confirmed' | 'rejected' | 'expired';
  decidedBy: string | null;
  decidedAt: string | null;
}

/** How long a proposal waits for a second administrator. */
export const PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;

function toProposal(row: Record<string, unknown>): RegistryProposal {
  return {
    proposalId: row['proposal_id'] as string, tenantId: row['tenant_id'] as string, type: row['type'] as RegistryProposal['type'],
    subject: row['subject'] as string, payload: JSON.parse(row['payload'] as string) as Record<string, unknown>,
    reason: row['reason'] as string, proposedBy: row['proposed_by'] as string, proposedAt: row['proposed_at'] as string,
    expiresAt: row['expires_at'] as string, status: row['status'] as RegistryProposal['status'],
    decidedBy: (row['decided_by'] as string | null) ?? null, decidedAt: (row['decided_at'] as string | null) ?? null,
  };
}

export interface RegistryCaller {
  sub: string;
  roles: readonly string[];
}

export function getTenant(tenantId: string): Tenant | null {
  const row = queryOne<Record<string, unknown>>('SELECT * FROM tenants WHERE tenant_id = ?', [tenantId]);
  return row ? { tenantId: row['tenant_id'] as string, displayName: row['display_name'] as string, status: row['status'] as Tenant['status'] } : null;
}

/** A tenant with no row predates the registry (M1 seed data) and is treated as active. */
export function tenantIsActive(tenantId: string): boolean {
  return (getTenant(tenantId)?.status ?? 'active') === 'active';
}

export function registryEventHash(e: Omit<RegistryEvent, 'recordHash' | 'signature'>): string {
  return sha256(canonicalJson({
    tenantId: e.tenantId, seq: e.seq, type: e.type, occurredAt: e.occurredAt, actor: e.actor,
    subject: e.subject, payload: e.payload, prevHash: e.prevHash,
  }));
}

/** For other registry modules (delegation). Must run inside a transaction with the change it records. */
export function recordRegistryEvent(tenantId: string, type: string, actor: RegistryEvent['actor'], subject: string, payload: Record<string, unknown>, at: string): void {
  record(tenantId, type, actor, subject, payload, at);
}

/** Must run inside a transaction with the change it records. */
/**
 * A refusal that is written to the registry's events: the same person would be on both sides of a change, or
 * someone tried to pass on more than they hold. Answered to the caller as any other refusal of its code.
 */
export class RecordedRefusal extends ReleaseError {
  constructor(readonly reasonCode: string, message: string, code: 'forbidden' | 'invalid_request' = 'forbidden', httpStatus: number = 403) {
    super(code, httpStatus, message);
  }
}

/**
 * Runs a change. A RecordedRefusal thrown inside it is written to the registry's events, with who tried, once the
 * change's own transaction has rolled back; then it is thrown on as it was. The refusal stands if that record
 * cannot be written. Only the action and the code are kept: nothing the caller typed.
 */
export function recordingRefusals<T>(me: { tenantId: string; principalId: string }, action: string, subject: string, now: () => Date, run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof RecordedRefusal) {
      const reasonCode = error.reasonCode;
      try {
        transaction(() => record(me.tenantId, 'change_refused', { id: me.principalId, type: 'user' }, subject, { action, reasonCode }, now().toISOString()));
      } catch { /* the refusal stands */ }
    }
    throw error;
  }
}

function record(tenantId: string, type: string, actor: RegistryEvent['actor'], subject: string, payload: Record<string, unknown>, at: string): void {
  const head = queryOne<{ seq: number; record_hash: string }>(
    'SELECT seq, record_hash FROM registry_events WHERE tenant_id = ? ORDER BY seq DESC LIMIT 1', [tenantId],
  );
  const seq = (head?.seq ?? 0) + 1;
  const prevHash = head?.record_hash ?? GENESIS_HASH;
  const clean = redact(payload);
  const recordHash = registryEventHash({ tenantId, seq, type, occurredAt: at, actor, subject, payload: clean, prevHash });
  execute(
    `INSERT INTO registry_events (tenant_id, seq, type, occurred_at, actor_id, actor_type, subject, payload, prev_hash, record_hash, signature)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [tenantId, seq, type, at, actor.id, actor.type, subject, canonicalJson(clean), prevHash, recordHash, sign(recordHash)],
  );
}

function toPrincipal(row: Record<string, unknown>): GovernedPrincipal {
  return {
    principalId: row['principal_id'] as string, tenantId: row['tenant_id'] as string,
    kind: row['kind'] as 'user' | 'agent', status: row['status'] as 'active' | 'suspended',
    displayName: (row['display_name'] as string | null) ?? null,
    scopes: JSON.parse(row['scopes'] as string) as string[], delegators: JSON.parse(row['delegators'] as string) as string[],
    credentialRequired: row['credential_required'] === 1,
    ownerId: (row['owner_id'] as string | null) ?? null, retiredAt: (row['retired_at'] as string | null | undefined) ?? null, roles: JSON.parse((row['roles'] as string | undefined) ?? '[]') as string[],
    synthetic: row['synthetic'] === 1,
  };
}

// ---------------------------------------------------------------------------
// Host operations (CLI on the machine that holds the database)
// ---------------------------------------------------------------------------

const HOST = { id: 'host-operator', type: 'host' as const };

export function bootstrapTenant(input: { tenantId: string; displayName: string; adminId: string; adminName: string }, at: string): Tenant {
  const tenantId = idSchema.parse(input.tenantId);
  const adminId = idSchema.parse(input.adminId);
  return transaction(() => {
    if (getTenant(tenantId)) throw new ReleaseError('conflict', 409, 'This tenant already exists');
    if (queryOne('SELECT 1 AS x FROM governed_principals WHERE tenant_id = ? LIMIT 1', [tenantId])) {
      throw new ReleaseError('conflict', 409, 'Principals already exist under this tenant id');
    }
    if (getPrincipal(adminId)) throw new ReleaseError('conflict', 409, 'This principal id is not available');
    execute('INSERT INTO tenants (tenant_id, display_name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      [tenantId, name.parse(input.displayName), 'active', at, at]);
    upsertPrincipal({ principalId: adminId, tenantId, kind: 'user', status: 'active', displayName: name.parse(input.adminName), scopes: [], delegators: [], roles: ['admin'], synthetic: false }, at);
    record(tenantId, 'tenant_created', HOST, tenantId, { displayName: input.displayName }, at);
    record(tenantId, 'user_registered', HOST, adminId, { displayName: input.adminName, roles: ['admin'], firstAdministrator: true }, at);
    return getTenant(tenantId)!;
  });
}

export function setTenantStatus(tenantId: string, status: Tenant['status'], reason: string, at: string): Tenant {
  const { reason: why } = ReasonSchema.parse({ reason });
  return transaction(() => {
    const tenant = getTenant(tenantId);
    if (!tenant) throw new ReleaseError('not_found', 404, 'No such tenant');
    if (tenant.status === status) return tenant;
    execute('UPDATE tenants SET status = ?, updated_at = ? WHERE tenant_id = ?', [status, at, tenantId]);
    record(tenantId, status === 'suspended' ? 'tenant_suspended' : 'tenant_reactivated', HOST, tenantId, { reason: why }, at);
    return getTenant(tenantId)!;
  });
}

/** Host operation: set a user's roles, e.g. to restore an administrator. */
export function setPrincipalRoles(tenantId: string, principalId: string, roles: readonly string[], reason: string, at: string): GovernedPrincipal {
  const parsed = RolesSchema.parse({ roles, reason });
  return transaction(() => {
    const target = getPrincipal(principalId);
    if (!target || target.tenantId !== tenantId) throw new ReleaseError('not_found', 404, 'No such principal in that tenant');
    if (target.kind !== 'user') throw new ReleaseError('invalid_request', 400, 'Only users hold roles; an agent has scopes');
    return writeRoles(target, parsed.roles, parsed.reason, HOST, at);
  });
}

/** Must run inside a transaction. Retirement is final: the principal stays suspended and its id is never reused. */
function retire(target: GovernedPrincipal, reason: string, actor: RegistryEvent['actor'], at: string, extra: Record<string, unknown> = {}): GovernedPrincipal {
  if (target.retiredAt) return target;
  execute("UPDATE governed_principals SET status = 'suspended', retired_at = ?, updated_at = ? WHERE principal_id = ? AND tenant_id = ?",
    [at, at, target.principalId, target.tenantId]);
  record(target.tenantId, 'principal_retired', actor, target.principalId, { kind: target.kind, reason, ...extra }, at);
  return getPrincipal(target.principalId)!;
}

/** Must run inside a transaction. */
function writeRoles(
  target: GovernedPrincipal, roles: readonly string[], reason: string, actor: RegistryEvent['actor'], at: string,
  extra: Record<string, unknown> = {},
): GovernedPrincipal {
  if (target.retiredAt) throw new ReleaseError('conflict', 409, 'This principal is retired');
  const next = [...new Set(roles)].sort();
  const before = [...(target.roles ?? [])].sort();
  if (canonicalJson(next) === canonicalJson(before)) return target;
  execute('UPDATE governed_principals SET roles = ?, updated_at = ? WHERE principal_id = ? AND tenant_id = ?',
    [JSON.stringify(next), at, target.principalId, target.tenantId]);
  record(target.tenantId, 'roles_changed', actor, target.principalId, { roles: next, before, reason, ...extra }, at);
  return getPrincipal(target.principalId)!;
}

// ---------------------------------------------------------------------------
// Tenant administration (API)
// ---------------------------------------------------------------------------

export class TenantRegistry {
  constructor(private readonly now: () => Date = () => new Date()) {}

  /** The caller as an active administrator of their own active tenant. */
  private admin(caller: RegistryCaller): GovernedPrincipal {
    const me = this.member(caller);
    // Both must agree: the token says the caller signed in as an administrator, the registry says the tenant made them one.
    if (!caller.roles.includes('admin') || !holdsRole(me, 'admin')) throw new ReleaseError('forbidden', 403, 'The admin role is required');
    return me;
  }

  private member(caller: RegistryCaller): GovernedPrincipal {
    const me = getPrincipal(caller.sub);
    if (!me || me.kind !== 'user') throw new ReleaseError('unknown_principal', 403, 'The caller is not a registered principal of any tenant');
    if (me.status !== 'active' || !tenantIsActive(me.tenantId)) throw new ReleaseError('forbidden', 403, 'The caller or their tenant is suspended');
    return me;
  }

  /** A principal of the caller's tenant; the same answer for "missing" and "another tenant's". */
  private inTenant(tenantId: string, principalId: string): GovernedPrincipal {
    const p = getPrincipal(principalId);
    if (!p || p.tenantId !== tenantId) throw new ReleaseError('not_found', 404, 'No such principal in your tenant');
    return p;
  }

  private activeUsers(tenantId: string, ids: string[], what: string): void {
    for (const id of ids) {
      const p = getPrincipal(id);
      if (!p || p.tenantId !== tenantId || p.kind !== 'user' || p.status !== 'active') {
        throw new ReleaseError('invalid_request', 400, `${what} "${id}" is not an active user of your tenant`);
      }
    }
  }

  listPrincipals(caller: RegistryCaller): GovernedPrincipal[] {
    const me = this.admin(caller);
    return queryAll<Record<string, unknown>>('SELECT * FROM governed_principals WHERE tenant_id = ? ORDER BY kind, principal_id', [me.tenantId]).map(toPrincipal);
  }

  registerUser(caller: RegistryCaller, input: unknown): GovernedPrincipal {
    const me = this.admin(caller);
    const user = NewUserSchema.parse(input);
    const at = this.now().toISOString();
    return transaction(() => {
      // One answer whether the id is taken here or in another tenant.
      if (getPrincipal(user.principalId)) throw new ReleaseError('conflict', 409, 'This principal id is not available');
      upsertPrincipal({ principalId: user.principalId, tenantId: me.tenantId, kind: 'user', status: 'active', displayName: user.displayName, scopes: [], delegators: [], roles: user.roles, synthetic: false }, at);
      record(me.tenantId, 'user_registered', { id: me.principalId, type: 'user' }, user.principalId, { displayName: user.displayName, roles: [...new Set(user.roles)].sort() }, at);
      return getPrincipal(user.principalId)!;
    });
  }

  /** Create an agent, or replace an existing agent's owner, scopes and delegators. */
  putAgent(caller: RegistryCaller, input: unknown): { agent: GovernedPrincipal; created: boolean; record: AgentRecord } {
    const me = this.admin(caller);
    const agent = AgentSchema.parse(input);
    const at = this.now().toISOString();
    return transaction(() => {
      const existing = getPrincipal(agent.principalId);
      if (existing && (existing.tenantId !== me.tenantId || existing.kind !== 'agent')) {
        throw new ReleaseError('conflict', 409, 'This principal id is not available');
      }
      if (existing?.retiredAt) throw new ReleaseError('conflict', 409, 'This agent is retired');
      this.activeUsers(me.tenantId, [agent.ownerId], 'Owner');
      this.activeUsers(me.tenantId, agent.delegators, 'Delegator');
      const scopes = [...new Set(agent.scopes)].sort();
      const delegators = [...new Set(agent.delegators)].sort();
      // Left as it is when the request does not say: an update that omits it must not switch the requirement off.
      const credentialRequired = agent.credentialRequired ?? existing?.credentialRequired ?? false;

      const before = existing ? getAgentRecord(me.tenantId, agent.principalId) : null;
      const next = {
        purpose: agent.purpose ?? before?.purpose ?? '',
        accountableTeam: agent.accountableTeam ?? before?.accountableTeam ?? '',
        approvedModels: [...new Set(agent.approvedModels ?? before?.approvedModels ?? [])].sort(),
        dataClasses: [...new Set(agent.dataClasses ?? before?.dataClasses ?? [])].sort(),
        autonomyCeiling: agent.autonomyCeiling ?? before?.autonomyCeiling ?? 'act_with_approval' as const,
        budgetMinor: agent.budgetMinor !== undefined ? agent.budgetMinor : before?.budgetMinor ?? null,
        governance: agent.governance ?? before?.governance ?? 'governed' as const,
      };
      // A new agent starts as registered and cannot act. An agent that existed before records were kept
      // carries on as active. Either way, a change that lets it do more than was approved needs approval again.
      const needsApproval = !existing || widens(
        { scopes, delegators, credentialRequired, record: next },
        { scopes: existing.scopes, delegators: existing.delegators, credentialRequired: existing.credentialRequired ?? false, record: before },
      );
      const lifecycle = needsApproval ? 'registered' as const : before?.lifecycle ?? 'active' as const;
      const agentRecord: AgentRecord = {
        tenantId: me.tenantId, agentId: agent.principalId, ...next, lifecycle,
        registeredBy: before?.registeredBy ?? me.principalId,
        approvedBy: needsApproval ? null : before?.approvedBy ?? null, approvedAt: needsApproval ? null : before?.approvedAt ?? null,
        lastReviewAt: before?.lastReviewAt ?? null, nextReviewAt: needsApproval ? null : before?.nextReviewAt ?? null,
        version: (before?.version ?? 0) + 1,
      };

      upsertPrincipal({
        principalId: agent.principalId, tenantId: me.tenantId, kind: 'agent', status: existing?.status ?? 'active',
        displayName: agent.displayName, scopes, delegators, synthetic: existing?.synthetic ?? false,
      }, at);
      execute('UPDATE governed_principals SET owner_id = ?, credential_required = ? WHERE principal_id = ? AND tenant_id = ?',
        [agent.ownerId, credentialRequired ? 1 : 0, agent.principalId, me.tenantId]);
      putAgentRecord(agentRecord, at);
      record(me.tenantId, existing ? 'agent_updated' : 'agent_registered', { id: me.principalId, type: 'user' }, agent.principalId, {
        ownerId: agent.ownerId, scopes, delegators, credentialRequired, ...next, lifecycle, version: agentRecord.version,
        ...(existing && needsApproval ? { approvalWithdrawn: 'the change lets the agent do more than was approved' } : {}),
        ...(existing ? { before: { ownerId: existing.ownerId ?? null, scopes: existing.scopes, delegators: existing.delegators, credentialRequired: existing.credentialRequired ?? false } } : {}),
      }, at);
      return { agent: getPrincipal(agent.principalId)!, created: !existing, record: agentRecord };
    });
  }

  /** An agent and its record. A seeded agent that was never registered here has no record. */
  /** The tenant's agents with their records and what is not recorded about each. A read; nothing is written. */
  listAgents(caller: RegistryCaller): AgentInventory {
    return agentInventory(this.admin(caller).tenantId, this.now());
  }

  getAgent(caller: RegistryCaller, agentId: string): { agent: GovernedPrincipal; record: AgentRecord | null } {
    const me = this.admin(caller);
    const agent = this.agent(me.tenantId, agentId);
    return { agent, record: getAgentRecord(me.tenantId, agent.principalId) };
  }

  /**
   * Approve an agent's record, or review an active agent again. Not by the
   * agent's owner: the person accountable for an agent does not approve it.
   * A registered agent becomes approved; an active one stays active with a
   * new review date.
   */
  private refusable<T>(me: GovernedPrincipal, action: string, subject: string, run: () => T): T {
    return recordingRefusals(me, action, subject, () => this.now(), run);
  }

  approveAgent(caller: RegistryCaller, agentId: string, input: unknown): AgentRecord {
    const me = this.admin(caller);
    const { reason, nextReviewAt } = ApproveAgentSchema.parse(input);
    const now = this.now();
    const at = now.toISOString();
    const due = nextReviewAt ?? new Date(now.getTime() + DEFAULT_REVIEW_DAYS * 86_400_000).toISOString();
    if (Date.parse(due) <= now.getTime() || Date.parse(due) > now.getTime() + MAX_REVIEW_DAYS * 86_400_000) {
      throw new ReleaseError('invalid_request', 400, `The next review must be in the future and within ${MAX_REVIEW_DAYS} days`);
    }
    return this.refusable(me, 'approve_agent', agentId, () => transaction(() => {
      const agent = this.agent(me.tenantId, agentId);
      if (agent.retiredAt) throw new ReleaseError('conflict', 409, 'This agent is retired');
      if (agent.ownerId === me.principalId) throw new RecordedRefusal('owner_approval', 'An agent\'s owner cannot approve it; another administrator must');
      const current = getAgentRecord(me.tenantId, agent.principalId);
      if (!current) throw new ReleaseError('conflict', 409, 'This agent has no record yet; register it through the registry first');
      if (current.governance !== 'governed') throw new ReleaseError('conflict', 409, 'An inventory-only agent cannot be approved to act');
      const reviewed = current.lifecycle === 'active';
      const next: AgentRecord = {
        ...current, lifecycle: reviewed ? 'active' : 'approved', approvedBy: me.principalId, approvedAt: at, lastReviewAt: at, nextReviewAt: due,
      };
      putAgentRecord(next, at);
      record(me.tenantId, reviewed ? 'agent_reviewed' : 'agent_approved', { id: me.principalId, type: 'user' }, agent.principalId,
        { reason, recordVersion: current.version, nextReviewAt: due }, at);
      return next;
    }));
  }

  /** Switch an approved agent on. */
  activateAgent(caller: RegistryCaller, agentId: string, input: unknown): AgentRecord {
    const me = this.admin(caller);
    const { reason } = ReasonSchema.parse(input);
    const at = this.now().toISOString();
    return transaction(() => {
      const agent = this.agent(me.tenantId, agentId);
      if (agent.retiredAt) throw new ReleaseError('conflict', 409, 'This agent is retired');
      const current = getAgentRecord(me.tenantId, agent.principalId);
      if (!current || current.lifecycle === 'registered') throw new ReleaseError('conflict', 409, 'This agent has not been approved');
      if (current.lifecycle === 'active') return current;
      const next: AgentRecord = { ...current, lifecycle: 'active' };
      putAgentRecord(next, at);
      record(me.tenantId, 'agent_activated', { id: me.principalId, type: 'user' }, agent.principalId, { reason, recordVersion: current.version }, at);
      return next;
    });
  }

  setStatus(caller: RegistryCaller, principalId: string, status: 'active' | 'suspended', input: unknown): GovernedPrincipal {
    const me = this.admin(caller);
    const { reason } = ReasonSchema.parse(input);
    const at = this.now().toISOString();
    return this.refusable(me, 'set_status', principalId, () => transaction(() => {
      const target = this.inTenant(me.tenantId, principalId);
      if (target.principalId === me.principalId) {
        throw new RecordedRefusal('self_status_change', 'You cannot suspend or reactivate yourself; another administrator must');
      }
      if (target.retiredAt) throw new ReleaseError('conflict', 409, 'This principal is retired; retirement cannot be undone');
      if (target.status === status) return target;
      execute('UPDATE governed_principals SET status = ?, updated_at = ? WHERE principal_id = ? AND tenant_id = ?', [status, at, principalId, me.tenantId]);
      record(me.tenantId, status === 'suspended' ? 'principal_suspended' : 'principal_reactivated',
        { id: me.principalId, type: 'user' }, principalId, { kind: target.kind, reason }, at);
      return getPrincipal(principalId)!;
    }));
  }

  /**
   * Replace the roles a user holds in the caller's tenant. Taking the admin
   * role away needs a second administrator: the change is recorded as a
   * proposal and nothing changes until someone else confirms it.
   */
  setRoles(caller: RegistryCaller, principalId: string, input: unknown): { principal: GovernedPrincipal; proposal: RegistryProposal | null } {
    const me = this.admin(caller);
    const { roles, reason } = RolesSchema.parse(input);
    const at = this.now().toISOString();
    return this.refusable(me, 'set_roles', principalId, () => transaction(() => {
      const target = this.inTenant(me.tenantId, principalId);
      if (target.kind !== 'user') throw new ReleaseError('invalid_request', 400, 'Only users hold roles; an agent has scopes');
      if (target.retiredAt) throw new ReleaseError('conflict', 409, 'This principal is retired');
      if (target.principalId === me.principalId) {
        throw new RecordedRefusal('self_role_change', 'You cannot change your own roles; another administrator must');
      }
      const next = [...new Set(roles)].sort();
      if ((target.roles ?? []).includes('admin') && !next.includes('admin')) {
        const before = [...(target.roles ?? [])].sort();
        return { principal: target, proposal: this.propose(me, 'remove_admin_role', target.principalId, { roles: next, before }, reason, at) };
      }
      return { principal: writeRoles(target, next, reason, { id: me.principalId, type: 'user' }, at), proposal: null };
    }));
  }

  /**
   * Retire a principal for good. An agent is retired at once. Retiring a user
   * needs a second administrator, as removing the admin role does.
   */
  retire(caller: RegistryCaller, principalId: string, input: unknown): { principal: GovernedPrincipal; proposal: RegistryProposal | null } {
    const me = this.admin(caller);
    const { reason } = ReasonSchema.parse(input);
    const at = this.now().toISOString();
    return this.refusable(me, 'retire', principalId, () => transaction(() => {
      const target = this.inTenant(me.tenantId, principalId);
      if (target.principalId === me.principalId) throw new RecordedRefusal('self_retirement', 'You cannot retire yourself; another administrator must');
      if (target.retiredAt) return { principal: target, proposal: null };
      if (target.kind === 'user') {
        return { principal: target, proposal: this.propose(me, 'retire_user', target.principalId, {}, reason, at) };
      }
      return { principal: retire(target, reason, { id: me.principalId, type: 'user' }, at), proposal: null };
    }));
  }

  /** Must run inside a transaction. */
  private propose(me: GovernedPrincipal, type: RegistryProposal['type'], subject: string, payload: Record<string, unknown>, reason: string, at: string): RegistryProposal {
    this.expireProposals(me.tenantId, at);
    if (queryOne("SELECT 1 AS x FROM registry_proposals WHERE tenant_id = ? AND type = ? AND subject = ? AND status = 'pending'", [me.tenantId, type, subject])) {
      throw new ReleaseError('conflict', 409, 'The same change is already waiting for a second administrator');
    }
    const proposalId = `prop_${randomUUID()}`;
    const expiresAt = new Date(Date.parse(at) + PROPOSAL_TTL_MS).toISOString();
    execute(
      `INSERT INTO registry_proposals (proposal_id, tenant_id, type, subject, payload, reason, proposed_by, proposed_at, expires_at, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
      [proposalId, me.tenantId, type, subject, canonicalJson(payload), reason, me.principalId, at, expiresAt],
    );
    record(me.tenantId, 'change_proposed', { id: me.principalId, type: 'user' }, subject, { proposalId, change: type, ...payload, reason, expiresAt }, at);
    return this.proposal(me.tenantId, proposalId);
  }

  /** Must run inside a transaction. A proposal nobody confirmed in time can no longer be confirmed. */
  private expireProposals(tenantId: string, at: string): void {
    for (const row of queryAll<Record<string, unknown>>(
      "SELECT * FROM registry_proposals WHERE tenant_id = ? AND status = 'pending' AND expires_at <= ? ORDER BY proposed_at, rowid", [tenantId, at],
    )) {
      const p = toProposal(row);
      execute("UPDATE registry_proposals SET status = 'expired', decided_at = ? WHERE proposal_id = ? AND status = 'pending'", [at, p.proposalId]);
      record(tenantId, 'change_expired', { id: 'aegis-registry', type: 'host' }, p.subject, { proposalId: p.proposalId, change: p.type }, at);
    }
  }

  /** The same answer for a proposal that does not exist and one of another tenant. */
  private proposal(tenantId: string, proposalId: string): RegistryProposal {
    const row = queryOne<Record<string, unknown>>('SELECT * FROM registry_proposals WHERE proposal_id = ? AND tenant_id = ?', [proposalId, tenantId]);
    if (!row) throw new ReleaseError('not_found', 404, 'No such proposal in your tenant');
    return toProposal(row);
  }

  listProposals(caller: RegistryCaller): RegistryProposal[] {
    const me = this.admin(caller);
    const at = this.now().toISOString();
    return transaction(() => {
      this.expireProposals(me.tenantId, at);
      return queryAll<Record<string, unknown>>('SELECT * FROM registry_proposals WHERE tenant_id = ? ORDER BY proposed_at, rowid', [me.tenantId]).map(toProposal);
    });
  }

  /** The second administrator's yes. Not the proposer, and not the person the change is about. */
  confirmProposal(caller: RegistryCaller, proposalId: string): { principal: GovernedPrincipal; proposal: RegistryProposal } {
    const me = this.admin(caller);
    const at = this.now().toISOString();
    // Expiry is committed on its own, so it stands even when the confirmation below is refused.
    transaction(() => this.expireProposals(me.tenantId, at));
    return this.refusable(me, 'confirm_proposal', proposalId, () => transaction(() => {
      const p = this.proposal(me.tenantId, proposalId);
      if (p.status !== 'pending') throw new ReleaseError('conflict', 409, `This proposal is ${p.status}; it cannot be confirmed`);
      if (p.proposedBy === me.principalId) throw new RecordedRefusal('confirmation_by_proposer', 'A different administrator must confirm what you proposed');
      if (p.subject === me.principalId) throw new RecordedRefusal('confirmation_of_own_change', 'You cannot confirm a change to yourself');
      const target = this.inTenant(me.tenantId, p.subject);
      const who = { proposalId: p.proposalId, proposedBy: p.proposedBy, confirmedBy: me.principalId };
      let principal: GovernedPrincipal;
      if (p.type === 'remove_admin_role') {
        // Confirm exactly what was proposed: if the roles moved since, a new proposal is needed.
        if (canonicalJson([...(target.roles ?? [])].sort()) !== canonicalJson(p.payload['before'])) {
          throw new ReleaseError('conflict', 409, 'The user\'s roles changed after this was proposed; propose it again');
        }
        principal = writeRoles(target, p.payload['roles'] as string[], p.reason, { id: me.principalId, type: 'user' }, at, who);
      } else {
        principal = retire(target, p.reason, { id: me.principalId, type: 'user' }, at, who);
      }
      execute("UPDATE registry_proposals SET status = 'confirmed', decided_by = ?, decided_at = ? WHERE proposal_id = ?", [me.principalId, at, p.proposalId]);
      return { principal, proposal: this.proposal(me.tenantId, p.proposalId) };
    }));
  }

  /** Any administrator except the person it is about may stop a pending proposal; the proposer may withdraw it. */
  rejectProposal(caller: RegistryCaller, proposalId: string, input: unknown): RegistryProposal {
    const me = this.admin(caller);
    const { reason } = ReasonSchema.parse(input);
    const at = this.now().toISOString();
    transaction(() => this.expireProposals(me.tenantId, at));
    return this.refusable(me, 'reject_proposal', proposalId, () => transaction(() => {
      const p = this.proposal(me.tenantId, proposalId);
      if (p.status !== 'pending') throw new ReleaseError('conflict', 409, `This proposal is ${p.status}`);
      if (p.subject === me.principalId) throw new RecordedRefusal('rejection_of_own_change', 'You cannot reject a change to yourself');
      execute("UPDATE registry_proposals SET status = 'rejected', decided_by = ?, decided_at = ? WHERE proposal_id = ?", [me.principalId, at, p.proposalId]);
      record(me.tenantId, 'change_rejected', { id: me.principalId, type: 'user' }, p.subject, { proposalId: p.proposalId, change: p.type, reason }, at);
      return this.proposal(me.tenantId, p.proposalId);
    }));
  }

  /** An active agent of the caller's tenant. */
  private agent(tenantId: string, agentId: string): GovernedPrincipal {
    const agent = this.inTenant(tenantId, agentId);
    if (agent.kind !== 'agent') throw new ReleaseError('not_found', 404, 'No such agent in your tenant');
    return agent;
  }

  /**
   * Issue a credential for an agent. It is returned here and nowhere else:
   * it is not stored and does not appear in the registry event.
   */
  issueAgentCredential(caller: RegistryCaller, agentId: string, input: unknown): { credential: string; record: AgentCredentialRecord } {
    const me = this.admin(caller);
    const { ttlMinutes } = IssueCredentialSchema.parse(input ?? {});
    const at = this.now().toISOString();
    return transaction(() => {
      const agent = this.agent(me.tenantId, agentId);
      if (agent.status !== 'active') throw new ReleaseError('conflict', 409, 'A suspended or retired agent cannot be given a credential');
      const issued = issueAgentCredential(me.tenantId, agent.principalId, me.principalId, at, ttlMinutes ? ttlMinutes * 60_000 : AGENT_CREDENTIAL_DEFAULT_TTL_MS);
      record(me.tenantId, 'agent_credential_issued', { id: me.principalId, type: 'user' }, agent.principalId,
        { proofId: issued.record.credentialId, expiresAt: issued.record.expiresAt }, at); // the id; "credential" in a field name is redacted
      return issued;
    });
  }

  listAgentCredentials(caller: RegistryCaller, agentId: string): AgentCredentialRecord[] {
    const me = this.admin(caller);
    return listAgentCredentials(me.tenantId, this.agent(me.tenantId, agentId).principalId);
  }

  revokeAgentCredential(caller: RegistryCaller, agentId: string, credentialId: string, input: unknown): AgentCredentialRecord {
    const me = this.admin(caller);
    const { reason } = ReasonSchema.parse(input);
    const at = this.now().toISOString();
    return transaction(() => {
      const agent = this.agent(me.tenantId, agentId);
      const found = getAgentCredential(me.tenantId, credentialId);
      if (!found || found.agentId !== agent.principalId) throw new ReleaseError('not_found', 404, 'No such credential for this agent');
      if (revokeAgentCredential(me.tenantId, credentialId, me.principalId, at)) {
        record(me.tenantId, 'agent_credential_revoked', { id: me.principalId, type: 'user' }, agent.principalId, { proofId: credentialId, reason }, at);
      }
      return getAgentCredential(me.tenantId, credentialId)!;
    });
  }

  listTargets(caller: RegistryCaller): ReleaseTarget[] {
    const me = this.admin(caller);
    return queryAll<Record<string, unknown>>('SELECT * FROM release_targets WHERE tenant_id = ? ORDER BY project, service, environment', [me.tenantId])
      .map((row) => ({
        tenantId: row['tenant_id'] as string, project: row['project'] as string, service: row['service'] as string,
        environment: row['environment'] as string, owner: row['owner'] as string, accountableTeam: row['accountable_team'] as string,
        adapterId: row['adapter_id'] as string, adapterVersion: row['adapter_version'] as string,
        allowedArtifacts: JSON.parse(row['allowed_artifacts'] as string) as ReleaseTarget['allowedArtifacts'],
        dependencies: JSON.parse(row['dependencies'] as string) as ReleaseTarget['dependencies'], synthetic: row['synthetic'] === 1,
        ...sourceRepositoryOf(row),
      }));
  }

  /** Create or replace a release target. The adapter is the one this build ships; it is not a request field. */
  putTarget(caller: RegistryCaller, input: unknown): ReleaseTarget {
    const me = this.admin(caller);
    const t = TargetSchema.parse(input);
    const at = this.now().toISOString();
    return transaction(() => {
      const before = this.listTargets(caller).find((x) => x.project === t.project && x.service === t.service && x.environment === t.environment);
      const target: ReleaseTarget = {
        tenantId: me.tenantId, project: t.project, service: t.service, environment: t.environment, owner: t.owner,
        accountableTeam: t.accountableTeam, adapterId: RELEASE_ADAPTER_ID, adapterVersion: RELEASE_ADAPTER_VERSION,
        allowedArtifacts: t.allowedArtifacts,
        dependencies: t.dependencies.map((d) => ({ service: d.service, relation: d.relation, owner: d.owner, observedAt: d.observedAt ?? null })),
        synthetic: before?.synthetic ?? false,
        ...(t.sourceRepository ? { sourceRepository: t.sourceRepository } : {}),
        ...(t.businessService ? { businessService: t.businessService } : {}),
        ...(t.sensitivity ? { sensitivity: t.sensitivity } : {}),
      };
      upsertTarget(target, at);
      record(me.tenantId, before ? 'target_updated' : 'target_registered', { id: me.principalId, type: 'user' },
        `${t.project}/${t.service}/${t.environment}`, {
          owner: t.owner, accountableTeam: t.accountableTeam, adapter: `${target.adapterId}@${target.adapterVersion}`,
          allowedArtifacts: t.allowedArtifacts,
          ...(t.sourceRepository ? { sourceRepository: t.sourceRepository } : {}),
          ...(t.businessService ? { businessService: t.businessService } : {}),
          ...(t.sensitivity ? { sensitivity: t.sensitivity } : {}),
          ...(before ? { before: {
            owner: before.owner, allowedArtifacts: before.allowedArtifacts, ...(before.sourceRepository ? { sourceRepository: before.sourceRepository } : {}),
            ...(before.businessService ? { businessService: before.businessService } : {}), ...(before.sensitivity ? { sensitivity: before.sensitivity } : {}),
          } } : {}),
        }, at);
      return target;
    });
  }

  events(caller: RegistryCaller): RegistryEvent[] {
    return listRegistryEvents(this.admin(caller).tenantId);
  }
}

export function listRegistryEvents(tenantId: string): RegistryEvent[] {
  return queryAll<Record<string, unknown>>('SELECT * FROM registry_events WHERE tenant_id = ? ORDER BY seq', [tenantId]).map((row) => ({
    tenantId: row['tenant_id'] as string, seq: row['seq'] as number, type: row['type'] as string,
    occurredAt: row['occurred_at'] as string, actor: { id: row['actor_id'] as string, type: row['actor_type'] as 'user' | 'host' },
    subject: row['subject'] as string, payload: JSON.parse(row['payload'] as string) as Record<string, unknown>,
    prevHash: row['prev_hash'] as string, recordHash: row['record_hash'] as string, signature: row['signature'] as string,
  }));
}

/** Hash and sequence check of a tenant's registry events. Signatures need trusted keys and are checked by the caller. */
export function checkRegistryChain(events: RegistryEvent[]): string[] {
  const problems: string[] = [];
  let prev = GENESIS_HASH;
  events.forEach((e, i) => {
    if (e.seq !== i + 1) problems.push(`record ${e.seq}: expected sequence number ${i + 1}`);
    if (e.prevHash !== prev) problems.push(`record ${e.seq}: does not link to the record before it`);
    const { recordHash, signature: _signature, ...rest } = e;
    if (registryEventHash(rest) !== recordHash) problems.push(`record ${e.seq}: content does not match its hash`);
    prev = recordHash;
  });
  return problems;
}
