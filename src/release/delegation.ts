/**
 * Scoped, temporary delegation (Enterprise M2).
 *
 * An agent lists the users who may act through it (its delegators). One of
 * them can pass that right on for a while, to another user of the same
 * tenant, for some of the agent's scopes: a grant. The holder of a grant can
 * pass on part of it in turn, up to MAX_DELEGATION_DEPTH.
 *
 * A grant is only ever as good as everything above it. What a user may do
 * through an agent under a grant is the intersection of the agent's scopes
 * and every grant in the chain, and holds only while every grant in the
 * chain is unexpired and unrevoked, every grantor is still an active user,
 * and the first grantor is still one of the agent's delegators. Revoking a
 * grant therefore ends every grant made under it, with nothing to update.
 * No answer means no.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { execute, queryAll, queryOne, transaction } from '../core/database.js';
import { RecordedRefusal, recordRegistryEvent, recordingRefusals, tenantIsActive } from './registry.js';
import { getPrincipal, holdsRole, type GovernedPrincipal } from './store.js';
import { ReleaseError } from './types.js';

export const MAX_DELEGATION_DEPTH = 2;
export const MAX_DELEGATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_DELEGATION_TTL_MS = 8 * 60 * 60 * 1000;

const idSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{1,62}[a-z0-9]$/);
export const GrantSchema = z.object({
  agentId: idSchema,
  granteeId: idSchema,
  scopes: z.array(z.string().regex(/^release:(deploy|read):[a-z0-9][a-z0-9-]{0,62}:(development|staging|production)$/)).min(1).max(50),
  /** Grant under one of your own grants. Omit when you are one of the agent's delegators. */
  parentGrantId: z.string().min(1).max(64).optional(),
  expiresAt: z.string().datetime().optional(),
  reason: z.string().min(3).max(300),
}).strict();
export const ReasonSchema = z.object({ reason: z.string().min(3).max(300) }).strict();

export interface DelegationGrant {
  grantId: string;
  tenantId: string;
  agentId: string;
  grantorId: string;
  granteeId: string;
  scopes: string[];
  parentGrantId: string | null;
  depth: number;
  reason: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  revokedBy: string | null;
}

const grantSchema = z.object({
  grantId: z.string(),
  tenantId: z.string(),
  agentId: z.string(),
  grantorId: z.string(),
  granteeId: z.string(),
  scopes: z.array(z.string()),
  parentGrantId: z.string().nullable(),
  depth: z.number(),
  reason: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
  revokedAt: z.string().nullable(),
  revokedBy: z.string().nullable(),
}).strict();

/** What making a grant (201) and revoking one answer: the grant as it now stands. A test parses the server's real answers with it. */
export const OneGrantAnswerSchema = z.object({ grant: grantSchema }).strict();
/**
 * What `GET /delegations` answers, for the API reference: every grant in the tenant for an administrator, and
 * for anyone else the grants they made or hold. `effective` is what the grant allows right now, which is empty
 * for one that is revoked, expired or cut off above. A test parses the server's real answer with it.
 */
export const GrantsAnswerSchema = z.object({ grants: z.array(grantSchema.extend({ effective: z.array(z.string()) }).strict()) }).strict();

export interface DelegationCaller { sub: string; roles: readonly string[] }

function toGrant(row: Record<string, unknown>): DelegationGrant {
  return {
    grantId: row['grant_id'] as string, tenantId: row['tenant_id'] as string, agentId: row['agent_id'] as string,
    grantorId: row['grantor_id'] as string, granteeId: row['grantee_id'] as string, scopes: JSON.parse(row['scopes'] as string) as string[],
    parentGrantId: (row['parent_grant_id'] as string | null) ?? null, depth: row['depth'] as number, reason: row['reason'] as string,
    createdAt: row['created_at'] as string, expiresAt: row['expires_at'] as string,
    revokedAt: (row['revoked_at'] as string | null) ?? null, revokedBy: (row['revoked_by'] as string | null) ?? null,
  };
}

function getGrant(tenantId: string, grantId: string): DelegationGrant | null {
  const row = queryOne<Record<string, unknown>>('SELECT * FROM delegation_grants WHERE grant_id = ? AND tenant_id = ?', [grantId, tenantId]);
  return row ? toGrant(row) : null;
}

const activeUser = (tenantId: string, id: string): boolean => {
  const p = getPrincipal(id);
  return !!p && p.tenantId === tenantId && p.kind === 'user' && p.status === 'active';
};

/**
 * The scopes a grant gives now: the intersection of the agent's scopes and
 * every grant from this one up to the first, or null if any link is expired,
 * revoked, held by someone no longer active, or no longer rooted in one of
 * the agent's delegators.
 */
export function effectiveGrantScopes(agent: GovernedPrincipal, grant: DelegationGrant, at: Date): string[] | null {
  let scopes = agent.scopes;
  let current: DelegationGrant | null = grant;
  for (let hops = 0; current; hops += 1) {
    if (hops > MAX_DELEGATION_DEPTH) return null; // longer than any chain this build creates: refuse rather than walk it
    if (current.tenantId !== agent.tenantId || current.agentId !== agent.principalId) return null;
    if (current.revokedAt || Date.parse(current.expiresAt) <= at.getTime() || Date.parse(current.createdAt) > at.getTime()) return null;
    if (!activeUser(agent.tenantId, current.grantorId) || !activeUser(agent.tenantId, current.granteeId)) return null;
    const held: string[] = current.scopes;
    scopes = scopes.filter((s) => held.includes(s));
    if (!current.parentGrantId) {
      return agent.delegators.includes(current.grantorId) ? scopes : null;
    }
    const parent: DelegationGrant | null = getGrant(agent.tenantId, current.parentGrantId);
    // The parent must be the grant its grantor actually held.
    if (!parent || parent.granteeId !== current.grantorId) return null;
    current = parent;
  }
  return null;
}

export interface DelegationAuthority {
  /** `direct` when the user is one of the agent's delegators; otherwise the grant relied on. */
  via: 'direct' | string;
}

/** Whether `userId` may act through `agent` for `scope` now, and by what right; null when not. */
export function delegationAuthority(agent: GovernedPrincipal, userId: string, scope: string, at: Date): DelegationAuthority | null {
  if (agent.delegators.includes(userId)) return { via: 'direct' };
  const grants = queryAll<Record<string, unknown>>(
    'SELECT * FROM delegation_grants WHERE tenant_id = ? AND agent_id = ? AND grantee_id = ? AND revoked_at IS NULL ORDER BY created_at, rowid',
    [agent.tenantId, agent.principalId, userId],
  ).map(toGrant);
  for (const grant of grants) {
    if (effectiveGrantScopes(agent, grant, at)?.includes(scope)) return { via: grant.grantId };
  }
  return null;
}

/** For the policy engine: per agent, what each grantee may do through it now. Empty for an agent with no live grants. */
export function publishedGrants(agent: GovernedPrincipal, at: Date): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const grant of queryAll<Record<string, unknown>>(
    'SELECT * FROM delegation_grants WHERE tenant_id = ? AND agent_id = ? AND revoked_at IS NULL ORDER BY created_at, rowid', [agent.tenantId, agent.principalId],
  ).map(toGrant)) {
    const scopes = effectiveGrantScopes(agent, grant, at);
    if (scopes && scopes.length > 0) out[grant.granteeId] = [...new Set([...(out[grant.granteeId] ?? []), ...scopes])].sort();
  }
  return out;
}

export class DelegationService {
  constructor(private readonly now: () => Date = () => new Date()) {}

  /** The caller as an active registered user of an active tenant. */
  private member(caller: DelegationCaller): GovernedPrincipal {
    const me = getPrincipal(caller.sub);
    if (!me || me.kind !== 'user') throw new ReleaseError('unknown_principal', 403, 'The caller is not a registered principal of any tenant');
    if (me.status !== 'active' || !tenantIsActive(me.tenantId)) throw new ReleaseError('forbidden', 403, 'The caller or their tenant is suspended');
    return me;
  }

  private isAdmin(caller: DelegationCaller, me: GovernedPrincipal): boolean {
    return caller.roles.includes('admin') && holdsRole(me, 'admin');
  }

  /** Pass on, for a while, some of what you may do through an agent. */
  grant(caller: DelegationCaller, input: unknown): DelegationGrant {
    const me = this.member(caller);
    // Passing on the right to release is itself an operator's act.
    if (!(caller.roles.includes('operator') || caller.roles.includes('admin')) || !holdsRole(me, 'operator')) {
      throw new ReleaseError('forbidden', 403, 'The operator role is required');
    }
    const req = GrantSchema.parse(input);
    const now = this.now();
    const at = now.toISOString();
    return recordingRefusals(me, 'grant_delegation', req.agentId, () => this.now(), () => transaction(() => {
      const agent = getPrincipal(req.agentId);
      if (!agent || agent.tenantId !== me.tenantId || agent.kind !== 'agent') throw new ReleaseError('not_found', 404, 'No such agent in your tenant');
      if (agent.status !== 'active') throw new ReleaseError('conflict', 409, 'The agent is suspended or retired');
      if (!activeUser(me.tenantId, req.granteeId)) throw new ReleaseError('invalid_request', 400, 'The grantee is not an active user of your tenant');
      if (req.granteeId === me.principalId) throw new RecordedRefusal('grant_to_self', 'You cannot grant to yourself', 'invalid_request', 400);

      // What the grantor holds: the agent's scopes as a delegator, or what a grant of their own gives now.
      let held: string[];
      let parent: DelegationGrant | null = null;
      let limit = now.getTime() + MAX_DELEGATION_TTL_MS;
      if (req.parentGrantId) {
        parent = getGrant(me.tenantId, req.parentGrantId);
        const scopes = parent && parent.granteeId === me.principalId && parent.agentId === agent.principalId ? effectiveGrantScopes(agent, parent, now) : null;
        if (!parent || !scopes) throw new RecordedRefusal('grant_not_held', 'You do not hold a valid grant with that id for this agent');
        if (parent.depth >= MAX_DELEGATION_DEPTH) throw new RecordedRefusal('grant_too_deep', `A grant can be passed on at most ${MAX_DELEGATION_DEPTH} times`, 'invalid_request', 400);
        held = scopes;
        limit = Math.min(limit, Date.parse(parent.expiresAt));
      } else {
        if (!agent.delegators.includes(me.principalId)) {
          throw new RecordedRefusal('not_a_delegator', 'You are not one of this agent\'s delegators; name the grant you hold as parentGrantId');
        }
        held = agent.scopes;
      }
      const scopes = [...new Set(req.scopes)].sort();
      const beyond = scopes.filter((s) => !held.includes(s));
      if (beyond.length > 0) throw new RecordedRefusal('grant_beyond_held', `You cannot grant what you do not hold: ${beyond.join(', ')}`, 'invalid_request', 400);

      // No loops: the grantee must not already be above this grant, or hold the agent directly.
      const above = new Set<string>([me.principalId]);
      for (let g: DelegationGrant | null = parent; g; g = g.parentGrantId ? getGrant(me.tenantId, g.parentGrantId) : null) above.add(g.grantorId);
      if (above.has(req.granteeId) || agent.delegators.includes(req.granteeId)) {
        throw new RecordedRefusal('grant_loops_back', 'The grantee already holds this right above you; a grant cannot loop back', 'invalid_request', 400);
      }

      const expires = req.expiresAt ? Date.parse(req.expiresAt) : Math.min(now.getTime() + DEFAULT_DELEGATION_TTL_MS, limit);
      if (expires <= now.getTime() || expires > limit) {
        throw new ReleaseError('invalid_request', 400, parent
          ? 'A grant must end in the future, within 7 days, and no later than the grant it is made under'
          : 'A grant must end in the future and within 7 days');
      }
      const grant: DelegationGrant = {
        grantId: `dgr_${randomUUID()}`, tenantId: me.tenantId, agentId: agent.principalId, grantorId: me.principalId, granteeId: req.granteeId,
        scopes, parentGrantId: parent?.grantId ?? null, depth: (parent?.depth ?? 0) + 1, reason: req.reason, createdAt: at,
        expiresAt: new Date(expires).toISOString(), revokedAt: null, revokedBy: null,
      };
      execute(
        `INSERT INTO delegation_grants (grant_id, tenant_id, agent_id, grantor_id, grantee_id, scopes, parent_grant_id, depth, reason, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [grant.grantId, grant.tenantId, grant.agentId, grant.grantorId, grant.granteeId, JSON.stringify(scopes), grant.parentGrantId, grant.depth, grant.reason, at, grant.expiresAt],
      );
      recordRegistryEvent(me.tenantId, 'delegation_granted', { id: me.principalId, type: 'user' }, agent.principalId, {
        grantId: grant.grantId, granteeId: grant.granteeId, scopes, parentGrantId: grant.parentGrantId, depth: grant.depth, expiresAt: grant.expiresAt, reason: req.reason,
      }, at);
      return grant;
    }));
  }

  /** By the grantor, anyone above them in the chain, or an administrator. Ends every grant made under it. */
  revoke(caller: DelegationCaller, grantId: string, input: unknown): DelegationGrant {
    const me = this.member(caller);
    const { reason } = ReasonSchema.parse(input);
    const at = this.now().toISOString();
    return transaction(() => {
      const grant = getGrant(me.tenantId, grantId);
      if (!grant) throw new ReleaseError('not_found', 404, 'No such grant in your tenant');
      const above = new Set<string>();
      for (let g: DelegationGrant | null = grant, hops = 0; g && hops <= MAX_DELEGATION_DEPTH; hops += 1, g = g.parentGrantId ? getGrant(me.tenantId, g.parentGrantId) : null) above.add(g.grantorId);
      if (!above.has(me.principalId) && !this.isAdmin(caller, me)) {
        // The same answer as for a grant that does not exist: holding a grant id reveals nothing.
        throw new ReleaseError('not_found', 404, 'No such grant in your tenant');
      }
      if (!grant.revokedAt) {
        execute('UPDATE delegation_grants SET revoked_at = ?, revoked_by = ? WHERE grant_id = ? AND revoked_at IS NULL', [at, me.principalId, grantId]);
        recordRegistryEvent(me.tenantId, 'delegation_revoked', { id: me.principalId, type: 'user' }, grant.agentId, { grantId, granteeId: grant.granteeId, reason }, at);
      }
      return getGrant(me.tenantId, grantId)!;
    });
  }

  /** Grants you made or hold; an administrator sees the tenant's. `effective` is what each gives right now. */
  list(caller: DelegationCaller): (DelegationGrant & { effective: string[] })[] {
    const me = this.member(caller);
    const now = this.now();
    const rows = this.isAdmin(caller, me)
      ? queryAll<Record<string, unknown>>('SELECT * FROM delegation_grants WHERE tenant_id = ? ORDER BY created_at, rowid', [me.tenantId])
      : queryAll<Record<string, unknown>>('SELECT * FROM delegation_grants WHERE tenant_id = ? AND (grantor_id = ? OR grantee_id = ?) ORDER BY created_at, rowid', [me.tenantId, me.principalId, me.principalId]);
    return rows.map(toGrant).map((g) => {
      const agent = getPrincipal(g.agentId);
      return { ...g, effective: (agent && effectiveGrantScopes(agent, g, now)) || [] };
    });
  }
}
