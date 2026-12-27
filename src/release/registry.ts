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
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { execute, queryAll, queryOne, transaction } from '../core/database.js';
import { canonicalJson, sha256, sign } from '../core/crypto.js';
import { ArtifactSchema, RELEASE_ADAPTER_ID, RELEASE_ADAPTER_VERSION } from './adapter.js';
import {
  AGENT_CREDENTIAL_DEFAULT_TTL_MS, AGENT_CREDENTIAL_MAX_TTL_MS, getAgentCredential, issueAgentCredential, listAgentCredentials,
  revokeAgentCredential, type AgentCredentialRecord,
} from './agent-credentials.js';
import { redact } from './redact.js';
import {
  GENESIS_HASH, REGISTRY_ROLES, getPrincipal, holdsRole, upsertPrincipal, upsertTarget,
  type GovernedPrincipal, type ReleaseTarget,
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
}).strict();
const IssueCredentialSchema = z.object({
  ttlMinutes: z.number().int().min(1).max(AGENT_CREDENTIAL_MAX_TTL_MS / 60_000).optional(),
}).strict();
export const TargetSchema = z.object({
  project: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  service: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  environment: z.enum(['development', 'staging', 'production']),
  owner: name,
  accountableTeam: name,
  allowedArtifacts: z.array(ArtifactSchema).max(200),
  dependencies: z.array(z.object({
    service: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/), relation: z.string().min(1).max(40), owner: name,
    observedAt: z.string().datetime().nullable(),
  }).strict()).max(100).default([]),
}).strict();
const ReasonSchema = z.object({ reason: z.string().min(3).max(300) }).strict();

export interface Tenant {
  tenantId: string;
  displayName: string;
  status: 'active' | 'suspended';
}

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

/** Must run inside a transaction with the change it records. */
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
  putAgent(caller: RegistryCaller, input: unknown): { agent: GovernedPrincipal; created: boolean } {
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
      upsertPrincipal({
        principalId: agent.principalId, tenantId: me.tenantId, kind: 'agent', status: existing?.status ?? 'active',
        displayName: agent.displayName, scopes, delegators, synthetic: existing?.synthetic ?? false,
      }, at);
      // Left as it is when the request does not say: an update that omits it must not switch the requirement off.
      const credentialRequired = agent.credentialRequired ?? existing?.credentialRequired ?? false;
      execute('UPDATE governed_principals SET owner_id = ?, credential_required = ? WHERE principal_id = ? AND tenant_id = ?',
        [agent.ownerId, credentialRequired ? 1 : 0, agent.principalId, me.tenantId]);
      record(me.tenantId, existing ? 'agent_updated' : 'agent_registered', { id: me.principalId, type: 'user' }, agent.principalId, {
        ownerId: agent.ownerId, scopes, delegators, credentialRequired,
        ...(existing ? { before: { ownerId: existing.ownerId ?? null, scopes: existing.scopes, delegators: existing.delegators, credentialRequired: existing.credentialRequired ?? false } } : {}),
      }, at);
      return { agent: getPrincipal(agent.principalId)!, created: !existing };
    });
  }

  setStatus(caller: RegistryCaller, principalId: string, status: 'active' | 'suspended', input: unknown): GovernedPrincipal {
    const me = this.admin(caller);
    const { reason } = ReasonSchema.parse(input);
    const at = this.now().toISOString();
    return transaction(() => {
      const target = this.inTenant(me.tenantId, principalId);
      if (target.principalId === me.principalId) {
        throw new ReleaseError('forbidden', 403, 'You cannot suspend or reactivate yourself; another administrator must');
      }
      if (target.retiredAt) throw new ReleaseError('conflict', 409, 'This principal is retired; retirement cannot be undone');
      if (target.status === status) return target;
      execute('UPDATE governed_principals SET status = ?, updated_at = ? WHERE principal_id = ? AND tenant_id = ?', [status, at, principalId, me.tenantId]);
      record(me.tenantId, status === 'suspended' ? 'principal_suspended' : 'principal_reactivated',
        { id: me.principalId, type: 'user' }, principalId, { kind: target.kind, reason }, at);
      return getPrincipal(principalId)!;
    });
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
    return transaction(() => {
      const target = this.inTenant(me.tenantId, principalId);
      if (target.kind !== 'user') throw new ReleaseError('invalid_request', 400, 'Only users hold roles; an agent has scopes');
      if (target.retiredAt) throw new ReleaseError('conflict', 409, 'This principal is retired');
      if (target.principalId === me.principalId) {
        throw new ReleaseError('forbidden', 403, 'You cannot change your own roles; another administrator must');
      }
      const next = [...new Set(roles)].sort();
      if ((target.roles ?? []).includes('admin') && !next.includes('admin')) {
        const before = [...(target.roles ?? [])].sort();
        return { principal: target, proposal: this.propose(me, 'remove_admin_role', target.principalId, { roles: next, before }, reason, at) };
      }
      return { principal: writeRoles(target, next, reason, { id: me.principalId, type: 'user' }, at), proposal: null };
    });
  }

  /**
   * Retire a principal for good. An agent is retired at once. Retiring a user
   * needs a second administrator, as removing the admin role does.
   */
  retire(caller: RegistryCaller, principalId: string, input: unknown): { principal: GovernedPrincipal; proposal: RegistryProposal | null } {
    const me = this.admin(caller);
    const { reason } = ReasonSchema.parse(input);
    const at = this.now().toISOString();
    return transaction(() => {
      const target = this.inTenant(me.tenantId, principalId);
      if (target.principalId === me.principalId) throw new ReleaseError('forbidden', 403, 'You cannot retire yourself; another administrator must');
      if (target.retiredAt) return { principal: target, proposal: null };
      if (target.kind === 'user') {
        return { principal: target, proposal: this.propose(me, 'retire_user', target.principalId, {}, reason, at) };
      }
      return { principal: retire(target, reason, { id: me.principalId, type: 'user' }, at), proposal: null };
    });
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
    return transaction(() => {
      const p = this.proposal(me.tenantId, proposalId);
      if (p.status !== 'pending') throw new ReleaseError('conflict', 409, `This proposal is ${p.status}; it cannot be confirmed`);
      if (p.proposedBy === me.principalId) throw new ReleaseError('forbidden', 403, 'A different administrator must confirm what you proposed');
      if (p.subject === me.principalId) throw new ReleaseError('forbidden', 403, 'You cannot confirm a change to yourself');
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
    });
  }

  /** Any administrator except the person it is about may stop a pending proposal; the proposer may withdraw it. */
  rejectProposal(caller: RegistryCaller, proposalId: string, input: unknown): RegistryProposal {
    const me = this.admin(caller);
    const { reason } = ReasonSchema.parse(input);
    const at = this.now().toISOString();
    transaction(() => this.expireProposals(me.tenantId, at));
    return transaction(() => {
      const p = this.proposal(me.tenantId, proposalId);
      if (p.status !== 'pending') throw new ReleaseError('conflict', 409, `This proposal is ${p.status}`);
      if (p.subject === me.principalId) throw new ReleaseError('forbidden', 403, 'You cannot reject a change to yourself');
      execute("UPDATE registry_proposals SET status = 'rejected', decided_by = ?, decided_at = ? WHERE proposal_id = ?", [me.principalId, at, p.proposalId]);
      record(me.tenantId, 'change_rejected', { id: me.principalId, type: 'user' }, p.subject, { proposalId: p.proposalId, change: p.type, reason }, at);
      return this.proposal(me.tenantId, p.proposalId);
    });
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
      };
      upsertTarget(target, at);
      record(me.tenantId, before ? 'target_updated' : 'target_registered', { id: me.principalId, type: 'user' },
        `${t.project}/${t.service}/${t.environment}`, {
          owner: t.owner, accountableTeam: t.accountableTeam, adapter: `${target.adapterId}@${target.adapterVersion}`,
          allowedArtifacts: t.allowedArtifacts,
          ...(before ? { before: { owner: before.owner, allowedArtifacts: before.allowedArtifacts } } : {}),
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
