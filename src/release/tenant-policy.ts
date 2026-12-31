/**
 * A tenant's own release policy, and who may change it (Enterprise M2).
 *
 * The installation's policy (aegis.release) is the same for every tenant. A
 * tenant can tighten it for itself, never loosen it:
 *
 *   releaseFreeze         no new release is deployed; recovery of a failed
 *                         release still works
 *   maxCostCeilingMinor   the highest cost ceiling a release may carry
 *
 * Changing these is a separate duty. Only a policy author may propose a
 * change, and it takes effect only when an administrator who is not its
 * author approves it. A proposal is made against one version of the policy
 * and cannot be approved once the policy has moved on.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { execute, queryAll, queryOne, transaction } from '../core/database.js';
import { RecordedRefusal, recordRegistryEvent, recordingRefusals, tenantIsActive } from './registry.js';
import { getPrincipal, holdsRole, type GovernedPrincipal } from './store.js';
import { ReleaseError } from './types.js';
import { declaredOperationDigests } from '../executor/named-operations.js';

export const POLICY_CHANGE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export const ChangeSchema = z.object({
  releaseFreeze: z.boolean().optional(),
  maxCostCeilingMinor: z.number().int().min(0).max(1_000_000).nullable().optional(),
  /** The most tokens, input and output together, that model calls made for this tenant may use in one UTC day. null: no limit. */
  dailyTokenLimit: z.number().int().min(0).max(1_000_000_000_000).nullable().optional(),
  /**
   * The whole list of named operations (ids, without the `op:` prefix) whose credentialed writes this tenant
   * lets run without a recorded approval. Replaces the list in force. Not checked against what is declared.
   */
  trustedOperations: z.array(z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/, 'must be an operation id such as orders.add_note')).max(100).optional(),
  /**
   * The whole list of named operations (ids, without the `op:` prefix) that this tenant's plans may use at all.
   * Replaces the list in force. A named operation that is not listed is denied to the tenant.
   */
  enabledOperations: z.array(z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/, 'must be an operation id such as orders.add_note')).max(100).optional(),
  /**
   * The whole list of models this tenant approves, as `<provider>:<model>` or `<provider>:*`. Replaces the list in
   * force. It narrows the installation's own list and cannot widen it. An empty list sets no tenant limit.
   */
  approvedModels: z.array(z.string().regex(/^[a-z0-9_-]+:(\*|[A-Za-z0-9._:/-]+)$/, 'must be <provider>:<model> or <provider>:*')).max(100).optional(),
  reason: z.string().min(3).max(300),
}).strict().refine((c) => c.releaseFreeze !== undefined || c.maxCostCeilingMinor !== undefined || c.trustedOperations !== undefined || c.enabledOperations !== undefined || c.approvedModels !== undefined || c.dailyTokenLimit !== undefined, { message: 'Name at least one setting to change' });

const sortedUnique = (ids: readonly string[]) => [...new Set(ids)].sort();
const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((v, i) => v === b[i]);
export const ReasonSchema = z.object({ reason: z.string().min(3).max(300) }).strict();

export interface TenantPolicy {
  tenantId: string;
  /** 0 until the tenant first changes anything. */
  version: number;
  releaseFreeze: boolean;
  maxCostCeilingMinor: number | null;
  /** Tokens per UTC day for this tenant's model calls, or null for no limit. */
  dailyTokenLimit: number | null;
  /** Named operations whose credentialed writes need no recorded approval in this tenant. Sorted, no repeats. */
  trustedOperations: string[];
  /** Named operations this tenant's plans may use. Sorted, no repeats. Empty until the tenant enables some. */
  enabledOperations: string[];
  /** For each enabled operation, the digest of the declaration that was in force when enabling it was proposed and approved. */
  enabledOperationDigests: Record<string, string>;
  /** Models this tenant approves. Sorted, no repeats. Empty: no limit of the tenant's own. */
  approvedModels: string[];
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface PolicyChange {
  changeId: string;
  tenantId: string;
  baseVersion: number;
  changes: { releaseFreeze?: boolean; maxCostCeilingMinor?: number | null; dailyTokenLimit?: number | null; trustedOperations?: string[]; enabledOperations?: string[]; approvedModels?: string[]; /** Set by the server when enabledOperations is proposed; not accepted from the caller. */ enabledOperationDigests?: Record<string, string> };
  reason: string;
  proposedBy: string;
  proposedAt: string;
  expiresAt: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'superseded';
  decidedBy: string | null;
  decidedAt: string | null;
}

const operationIds = z.array(z.string());
const policySchema = z.object({
  tenantId: z.string(),
  /** 0 until the tenant first changes anything. */
  version: z.number(),
  releaseFreeze: z.boolean(),
  maxCostCeilingMinor: z.number().nullable(),
  dailyTokenLimit: z.number().nullable(),
  trustedOperations: operationIds,
  enabledOperations: operationIds,
  enabledOperationDigests: z.record(z.string(), z.string()),
  approvedModels: z.array(z.string()),
  updatedAt: z.string().nullable(),
  updatedBy: z.string().nullable(),
}).strict();
const changeSchema = z.object({
  changeId: z.string(),
  tenantId: z.string(),
  baseVersion: z.number(),
  /** Only what the change would set; a field it leaves alone is absent. */
  changes: z.object({
    releaseFreeze: z.boolean().optional(),
    maxCostCeilingMinor: z.number().nullable().optional(),
    dailyTokenLimit: z.number().nullable().optional(),
    trustedOperations: operationIds.optional(),
    enabledOperations: operationIds.optional(),
    approvedModels: z.array(z.string()).optional(),
    enabledOperationDigests: z.record(z.string(), z.string()).optional(),
  }).strict(),
  reason: z.string(),
  proposedBy: z.string(),
  proposedAt: z.string(),
  expiresAt: z.string(),
  status: z.enum(['pending', 'approved', 'rejected', 'expired', 'superseded']),
  decidedBy: z.string().nullable(),
  decidedAt: z.string().nullable(),
}).strict();

/** What `GET /tenant/policy` answers, for the API reference. A test parses the server's real answer with it. */
export const TenantPolicyAnswerSchema = z.object({ policy: policySchema }).strict();
/** What proposing a change (201) and turning one down answer: the change as it now stands. */
export const OneChangeAnswerSchema = z.object({ change: changeSchema }).strict();
/** What approving a change answers: the policy now in force and the change that made it so. */
export const ChangeApprovedAnswerSchema = z.object({ policy: policySchema, change: changeSchema }).strict();
/** What `GET /tenant/policy/changes` answers, for the API reference. A test parses the server's real answer with it. */
export const PolicyChangesAnswerSchema = z.object({ changes: z.array(changeSchema) }).strict();

export interface PolicyCaller { sub: string; roles: readonly string[] }

/** A stored digest map that cannot be read holds no digest, so nothing enabled passes the step gate. */
function digests(stored: unknown): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse((stored as string | null) ?? '{}');
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === 'string'));
  } catch { return {}; }
}
const sameDigests = (ids: readonly string[], a: Record<string, string>, b: Record<string, string>) => ids.every((id) => a[id] !== undefined && a[id] === b[id]);

export function getTenantPolicy(tenantId: string): TenantPolicy {
  const row = queryOne<Record<string, unknown>>('SELECT * FROM tenant_policy WHERE tenant_id = ?', [tenantId]);
  if (!row) return { tenantId, version: 0, releaseFreeze: false, maxCostCeilingMinor: null, dailyTokenLimit: null, trustedOperations: [], enabledOperations: [], enabledOperationDigests: {}, approvedModels: [], updatedAt: null, updatedBy: null };
  // A stored list that cannot be read trusts nothing and enables nothing.
  const list = (column: string): string[] => {
    try { const parsed: unknown = JSON.parse((row[column] as string | null) ?? '[]'); return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []; } catch { return []; }
  };
  const trusted = list('trusted_operations');
  return {
    tenantId, version: row['version'] as number, releaseFreeze: row['release_freeze'] === 1,
    maxCostCeilingMinor: (row['max_cost_ceiling_minor'] as number | null) ?? null,
    dailyTokenLimit: typeof row['daily_token_limit'] === 'number' ? row['daily_token_limit'] : null,
    trustedOperations: sortedUnique(trusted),
    enabledOperations: sortedUnique(list('enabled_operations')),
    enabledOperationDigests: digests(row['enabled_operation_digests']),
    approvedModels: sortedUnique(list('approved_models')),
    updatedAt: row['updated_at'] as string, updatedBy: row['updated_by'] as string,
  };
}

/** What the policy engine is told. */
export function publishedTenantPolicy(tenantId: string): { version: number; release_freeze: boolean; max_cost_ceiling_minor: number | null } {
  const p = getTenantPolicy(tenantId);
  return { version: p.version, release_freeze: p.releaseFreeze, max_cost_ceiling_minor: p.maxCostCeilingMinor };
}

function toChange(row: Record<string, unknown>): PolicyChange {
  return {
    changeId: row['change_id'] as string, tenantId: row['tenant_id'] as string, baseVersion: row['base_version'] as number,
    changes: JSON.parse(row['changes'] as string) as PolicyChange['changes'], reason: row['reason'] as string,
    proposedBy: row['proposed_by'] as string, proposedAt: row['proposed_at'] as string, expiresAt: row['expires_at'] as string,
    status: row['status'] as PolicyChange['status'], decidedBy: (row['decided_by'] as string | null) ?? null, decidedAt: (row['decided_at'] as string | null) ?? null,
  };
}

export class TenantPolicyService {
  constructor(
    private readonly now: () => Date = () => new Date(),
    /** The digest of each named operation declared now. */
    private readonly declaredDigests: () => Record<string, string> = declaredOperationDigests,
  ) {}

  private member(caller: PolicyCaller): GovernedPrincipal {
    const me = getPrincipal(caller.sub);
    if (!me || me.kind !== 'user') throw new ReleaseError('unknown_principal', 403, 'The caller is not a registered principal of any tenant');
    if (me.status !== 'active' || !tenantIsActive(me.tenantId)) throw new ReleaseError('forbidden', 403, 'The caller or their tenant is suspended');
    return me;
  }

  /** The token and the registry must both give the role. */
  private withRole(caller: PolicyCaller, role: 'policy_author' | 'admin'): GovernedPrincipal {
    const me = this.member(caller);
    if (!(caller.roles.includes(role) || caller.roles.includes('admin')) || !holdsRole(me, role)) {
      throw new ReleaseError('forbidden', 403, `The ${role === 'admin' ? 'admin' : 'policy author'} role is required`);
    }
    return me;
  }

  /** Pending changes that are out of date stop being pending. Runs inside the caller's transaction. */
  private settle(tenantId: string, at: string): void {
    const current = getTenantPolicy(tenantId).version;
    for (const row of queryAll<Record<string, unknown>>("SELECT * FROM policy_changes WHERE tenant_id = ? AND status = 'pending' ORDER BY proposed_at, rowid", [tenantId])) {
      const change = toChange(row);
      const status = change.baseVersion !== current ? 'superseded' : Date.parse(change.expiresAt) <= Date.parse(at) ? 'expired' : null;
      if (!status) continue;
      execute("UPDATE policy_changes SET status = ?, decided_at = ? WHERE change_id = ? AND status = 'pending'", [status, at, change.changeId]);
      recordRegistryEvent(tenantId, `policy_change_${status}`, { id: 'aegis-registry', type: 'host' }, change.changeId, { baseVersion: change.baseVersion }, at);
    }
  }

  current(caller: PolicyCaller): TenantPolicy {
    return getTenantPolicy(this.member(caller).tenantId);
  }

  list(caller: PolicyCaller): PolicyChange[] {
    const me = this.member(caller);
    const at = this.now().toISOString();
    return transaction(() => {
      this.settle(me.tenantId, at);
      return queryAll<Record<string, unknown>>('SELECT * FROM policy_changes WHERE tenant_id = ? ORDER BY proposed_at, rowid', [me.tenantId]).map(toChange);
    });
  }

  propose(caller: PolicyCaller, input: unknown): PolicyChange {
    const me = this.withRole(caller, 'policy_author');
    const { reason, ...requested } = ChangeSchema.parse(input);
    const changes: PolicyChange['changes'] = requested;
    if (changes.trustedOperations) changes.trustedOperations = sortedUnique(changes.trustedOperations);
    if (changes.approvedModels) changes.approvedModels = sortedUnique(changes.approvedModels);
    if (changes.enabledOperations) {
      // What is enabled is the declaration as it stands now, by digest. An id that is not declared cannot be enabled.
      changes.enabledOperations = sortedUnique(changes.enabledOperations);
      const declared = this.declaredDigests();
      const missing = changes.enabledOperations.filter((id) => declared[id] === undefined);
      if (missing.length) throw new ReleaseError('invalid_request', 400, `Not declared by this installation: ${missing.join(', ')}`);
      changes.enabledOperationDigests = Object.fromEntries(changes.enabledOperations.map((id) => [id, declared[id]!]));
    }
    const now = this.now();
    const at = now.toISOString();
    return transaction(() => {
      this.settle(me.tenantId, at);
      const policy = getTenantPolicy(me.tenantId);
      const same = (changes.releaseFreeze === undefined || changes.releaseFreeze === policy.releaseFreeze)
        && (changes.maxCostCeilingMinor === undefined || changes.maxCostCeilingMinor === policy.maxCostCeilingMinor)
        && (changes.dailyTokenLimit === undefined || changes.dailyTokenLimit === policy.dailyTokenLimit)
        && (changes.trustedOperations === undefined || sameList(changes.trustedOperations, policy.trustedOperations))
        && (changes.approvedModels === undefined || sameList(changes.approvedModels, policy.approvedModels))
        && (changes.enabledOperations === undefined || (sameList(changes.enabledOperations, policy.enabledOperations)
          && sameDigests(changes.enabledOperations, changes.enabledOperationDigests ?? {}, policy.enabledOperationDigests)));
      if (same) throw new ReleaseError('invalid_request', 400, 'The policy already says that');
      const change: PolicyChange = {
        changeId: `pchg_${randomUUID()}`, tenantId: me.tenantId, baseVersion: policy.version, changes, reason, proposedBy: me.principalId,
        proposedAt: at, expiresAt: new Date(now.getTime() + POLICY_CHANGE_TTL_MS).toISOString(), status: 'pending', decidedBy: null, decidedAt: null,
      };
      execute(
        `INSERT INTO policy_changes (change_id, tenant_id, base_version, changes, reason, proposed_by, proposed_at, expires_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
        [change.changeId, change.tenantId, change.baseVersion, JSON.stringify(changes), reason, change.proposedBy, at, change.expiresAt],
      );
      recordRegistryEvent(me.tenantId, 'policy_change_proposed', { id: me.principalId, type: 'user' }, change.changeId, { baseVersion: policy.version, changes, reason }, at);
      return change;
    });
  }

  /** By an administrator who did not propose it. The change then takes effect at once. */
  approve(caller: PolicyCaller, changeId: string): { policy: TenantPolicy; change: PolicyChange } {
    const me = this.withRole(caller, 'admin');
    const at = this.now().toISOString();
    return recordingRefusals(me, 'approve_policy_change', changeId, () => this.now(), () => transaction(() => {
      this.settle(me.tenantId, at);
      const change = this.find(me.tenantId, changeId);
      if (change.status !== 'pending') throw new ReleaseError('conflict', 409, `This change is ${change.status}`);
      if (change.proposedBy === me.principalId) throw new RecordedRefusal('approval_by_proposer', 'A policy change cannot be approved by the person who proposed it');
      const before = getTenantPolicy(me.tenantId);
      if (change.changes.enabledOperations) {
        // The approver approves the declarations the author saw. If one has changed since, it is proposed again.
        const declared = this.declaredDigests();
        const changed = change.changes.enabledOperations.filter((id) => declared[id] === undefined || declared[id] !== change.changes.enabledOperationDigests?.[id]);
        if (changed.length) throw new ReleaseError('conflict', 409, `The declaration changed since this was proposed: ${changed.join(', ')}. Propose the change again`);
      }
      const next: TenantPolicy = {
        tenantId: me.tenantId, version: before.version + 1,
        releaseFreeze: change.changes.releaseFreeze ?? before.releaseFreeze,
        maxCostCeilingMinor: change.changes.maxCostCeilingMinor !== undefined ? change.changes.maxCostCeilingMinor : before.maxCostCeilingMinor,
        dailyTokenLimit: change.changes.dailyTokenLimit !== undefined ? change.changes.dailyTokenLimit : before.dailyTokenLimit,
        trustedOperations: change.changes.trustedOperations ?? before.trustedOperations,
        enabledOperations: change.changes.enabledOperations ?? before.enabledOperations,
        enabledOperationDigests: change.changes.enabledOperations ? (change.changes.enabledOperationDigests ?? {}) : before.enabledOperationDigests,
        approvedModels: change.changes.approvedModels ?? before.approvedModels,
        updatedAt: at, updatedBy: me.principalId,
      };
      execute(
        `INSERT INTO tenant_policy (tenant_id, version, release_freeze, max_cost_ceiling_minor, trusted_operations, enabled_operations, enabled_operation_digests, approved_models, daily_token_limit, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant_id) DO UPDATE SET version = excluded.version, release_freeze = excluded.release_freeze,
           max_cost_ceiling_minor = excluded.max_cost_ceiling_minor, trusted_operations = excluded.trusted_operations, enabled_operations = excluded.enabled_operations, enabled_operation_digests = excluded.enabled_operation_digests, approved_models = excluded.approved_models, daily_token_limit = excluded.daily_token_limit,
           updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
        [next.tenantId, next.version, next.releaseFreeze ? 1 : 0, next.maxCostCeilingMinor, JSON.stringify(next.trustedOperations), JSON.stringify(next.enabledOperations), JSON.stringify(next.enabledOperationDigests), JSON.stringify(next.approvedModels), next.dailyTokenLimit, at, me.principalId],
      );
      execute("UPDATE policy_changes SET status = 'approved', decided_by = ?, decided_at = ? WHERE change_id = ?", [me.principalId, at, changeId]);
      recordRegistryEvent(me.tenantId, 'policy_changed', { id: me.principalId, type: 'user' }, changeId, {
        version: next.version, proposedBy: change.proposedBy, approvedBy: me.principalId, changes: change.changes,
        before: { releaseFreeze: before.releaseFreeze, maxCostCeilingMinor: before.maxCostCeilingMinor, dailyTokenLimit: before.dailyTokenLimit, trustedOperations: before.trustedOperations, enabledOperations: before.enabledOperations, approvedModels: before.approvedModels },
      }, at);
      this.settle(me.tenantId, at); // other pending changes were made against the old version
      return { policy: next, change: this.find(me.tenantId, changeId) };
    }));
  }

  /** By an administrator, or withdrawn by its author. */
  reject(caller: PolicyCaller, changeId: string, input: unknown): PolicyChange {
    const me = this.member(caller);
    const { reason } = ReasonSchema.parse(input);
    const at = this.now().toISOString();
    return recordingRefusals(me, 'reject_policy_change', changeId, () => this.now(), () => transaction(() => {
      this.settle(me.tenantId, at);
      const change = this.find(me.tenantId, changeId);
      const isAdmin = caller.roles.includes('admin') && holdsRole(me, 'admin');
      if (!isAdmin && change.proposedBy !== me.principalId) throw new RecordedRefusal('not_admin_or_author', 'Only an administrator or the author can turn a policy change down');
      if (change.status !== 'pending') throw new ReleaseError('conflict', 409, `This change is ${change.status}`);
      execute("UPDATE policy_changes SET status = 'rejected', decided_by = ?, decided_at = ? WHERE change_id = ?", [me.principalId, at, changeId]);
      recordRegistryEvent(me.tenantId, 'policy_change_rejected', { id: me.principalId, type: 'user' }, changeId, { reason }, at);
      return this.find(me.tenantId, changeId);
    }));
  }

  private find(tenantId: string, changeId: string): PolicyChange {
    const row = queryOne<Record<string, unknown>>('SELECT * FROM policy_changes WHERE change_id = ? AND tenant_id = ?', [changeId, tenantId]);
    if (!row) throw new ReleaseError('not_found', 404, 'No such policy change in your tenant');
    return toChange(row);
  }
}
