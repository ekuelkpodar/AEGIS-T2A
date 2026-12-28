/**
 * Which tenant's data a caller may see on the older API routes (Enterprise M2).
 *
 * The tenant comes from the registry entry of the signed-in caller, never
 * from a request field. An installation that has never used the registry is
 * a single-tenant installation and behaves as it did before; once the
 * registry holds anyone, a caller it does not know is refused.
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { getConfig } from '../core/config.js';
import { queryOne } from '../core/database.js';
import { tenantIsActive } from '../release/registry.js';
import { getPrincipal, holdsRole } from '../release/store.js';
import { principalOf, requireRole as tokenRole, type Principal, type Role } from './auth.js';

export class TenancyError extends Error {
  readonly status = 403;
  constructor(readonly code: 'unknown_principal' | 'forbidden' | 'tenant_mismatch' | 'role_missing' | 'installation_operator_required', message: string) {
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
 * Whether the caller may see an intent, plan, simulation or workflow. An
 * intent carries its tenant, and plans, simulations and workflows belong to
 * their intent's (for a governed release, to the release's tenant). Unknown ownership is not visible. In a single-tenant installation
 * everything is.
 */
export function visibleTo(principal: Pick<Principal, 'sub'>, record: { intentId?: string | undefined; planId?: string | undefined }): boolean {
  const tenant = callerTenant(principal);
  if (tenant === null) return true;
  let intentId = record.intentId;
  if (record.planId) {
    const governed = queryOne<{ tenant_id: string }>('SELECT tenant_id FROM governed_operations WHERE plan_id = ?', [record.planId]);
    if (governed) return governed.tenant_id === tenant;
    const plan = queryOne<{ intent_id: string; tenant_id: string | null }>('SELECT intent_id, tenant_id FROM plans WHERE plan_id = ?', [record.planId]);
    if (plan?.tenant_id) return plan.tenant_id === tenant; // written on the plan when it was stored
    intentId ??= plan?.intent_id;
  }
  if (!intentId) return false;
  const row = queryOne<{ user_id: string; tenant_id: string | null }>('SELECT user_id, tenant_id FROM intents WHERE intent_id = ?', [intentId]);
  if (!row) return false;
  // The tenant written on the intent; for one made before that column existed, the tenant of its user.
  if (row.tenant_id) return row.tenant_id === tenant;
  const owner = getPrincipal(row.user_id);
  return !!owner && owner.tenantId === tenant;
}

/** Whether the tenant registry holds anyone. Until it does, this is a single-tenant installation. */
export function registryInUse(): boolean {
  return queryOne('SELECT 1 AS one FROM governed_principals LIMIT 1') !== undefined;
}

/** A principal named in AEGIS_HOST_OPERATORS: someone who runs this installation, outside any tenant. */
export function isHostOperator(principal: Pick<Principal, 'sub'>): boolean {
  return getConfig().hostOperators.includes(principal.sub);
}

/**
 * The role guard for the older routes. The token must give one of `roles`,
 * as before. Once the registry is in use, the caller must also be a host
 * operator or an active registered user whom the registry gives one of those
 * roles: a role removed in the registry stops the same token at once.
 */
export function requireRole(...roles: Role[]): RequestHandler & { requiredRoles: readonly Role[] } {
  const byToken = tokenRole(...roles);
  const guard = (req: Request, res: Response, next: NextFunction): void => {
    byToken(req, res, (err?: unknown) => {
      if (err) { next(err); return; }
      try {
        const principal = principalOf(res);
        if (registryInUse() && !isHostOperator(principal)) {
          callerTenant(principal); // unknown or suspended callers stop here
          const me = getPrincipal(principal.sub);
          const granted = roles.some((role) => (principal.roles.includes(role) || principal.roles.includes('admin')) && holdsRole(me, role));
          if (!granted) throw new TenancyError('role_missing', 'Your tenant\'s registry does not give you a role this needs');
        }
        next();
      } catch (error) {
        next(error);
      }
    });
  };
  return Object.assign(guard, { requiredRoles: roles });
}

/**
 * For routes that read or change the installation itself (settings, feature
 * flags, cloud and channel connections, builds, metrics). Once the registry
 * is in use these are for host operators only; a tenant administrator is
 * refused. Use after requireRole('admin').
 */
export function installationOnly(_req: Request, res: Response, next: NextFunction): void {
  if (registryInUse() && !isHostOperator(principalOf(res))) {
    next(new TenancyError('installation_operator_required', 'This is an installation setting; only the installation\'s operators may use it'));
    return;
  }
  next();
}
