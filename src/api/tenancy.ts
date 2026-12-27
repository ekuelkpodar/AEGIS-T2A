/**
 * Which tenant's data a caller may see on the older API routes (Enterprise M2).
 *
 * The tenant comes from the registry entry of the signed-in caller, never
 * from a request field. An installation that has never used the registry is
 * a single-tenant installation and behaves as it did before; once the
 * registry holds anyone, a caller it does not know is refused.
 */
import { queryOne } from '../core/database.js';
import { tenantIsActive } from '../release/registry.js';
import { getPrincipal } from '../release/store.js';
import type { Principal } from './auth.js';

export class TenancyError extends Error {
  readonly status = 403;
  constructor(readonly code: 'unknown_principal' | 'forbidden' | 'tenant_mismatch', message: string) {
    super(message);
    this.name = 'TenancyError';
  }
}

/** The caller's tenant, or null for a single-tenant installation with no registry. */
export function callerTenant(principal: Pick<Principal, 'sub'>): string | null {
  const me = getPrincipal(principal.sub);
  if (!me) {
    if (!queryOne('SELECT 1 AS one FROM governed_principals LIMIT 1')) return null;
    throw new TenancyError('unknown_principal', 'The caller is not a registered principal of any tenant');
  }
  if (me.kind !== 'user' || me.status !== 'active' || !tenantIsActive(me.tenantId)) {
    throw new TenancyError('forbidden', 'The caller or their tenant is suspended');
  }
  return me.tenantId;
}

/**
 * The tenant to use for a request that may name one. A named tenant must be
 * the caller's own; in a single-tenant installation it is taken as given.
 */
export function scopedTenant(principal: Pick<Principal, 'sub'>, named: string | undefined): string | undefined {
  const own = callerTenant(principal);
  if (own === null) return named;
  if (named !== undefined && named !== own) throw new TenancyError('tenant_mismatch', 'That is not your tenant');
  return own;
}

/**
 * Whether the caller may see an intent, plan, simulation or workflow. These
 * older records carry no tenant of their own: they belong to the tenant of
 * the user who made the intent (or, for a governed release, to the release's
 * tenant). Unknown ownership is not visible. In a single-tenant installation
 * everything is.
 */
export function visibleTo(principal: Pick<Principal, 'sub'>, record: { intentId?: string | undefined; planId?: string | undefined }): boolean {
  const tenant = callerTenant(principal);
  if (tenant === null) return true;
  let intentId = record.intentId;
  if (record.planId) {
    const governed = queryOne<{ tenant_id: string }>('SELECT tenant_id FROM governed_operations WHERE plan_id = ?', [record.planId]);
    if (governed) return governed.tenant_id === tenant;
    intentId ??= queryOne<{ intent_id: string }>('SELECT intent_id FROM plans WHERE plan_id = ?', [record.planId])?.intent_id;
  }
  if (!intentId) return false;
  const row = queryOne<{ user_id: string }>('SELECT user_id FROM intents WHERE intent_id = ?', [intentId]);
  const owner = row ? getPrincipal(row.user_id) : null;
  return !!owner && owner.tenantId === tenant;
}
