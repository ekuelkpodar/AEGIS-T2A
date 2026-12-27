/**
 * Publishes a tenant's registry to the policy engine (Enterprise M2).
 *
 * The release policy does not take who a principal is, what an agent may do
 * or what a target allows from the request. It is given ids and looks the
 * facts up in this snapshot. The snapshot is every row of the tenant's
 * registry, copied as stored; nothing in it is chosen per request.
 *
 * The policy engine keeps data in memory, so a snapshot can be missing (the
 * engine restarted) or old (another process published since). Each decision
 * therefore names the digest of the registry the caller just read, and the
 * policy refuses with `release-deny-registry-not-current` unless it holds
 * exactly that snapshot. The caller then publishes and asks once more.
 */
import { canonicalJson, sha256 } from '../core/crypto.js';
import { queryAll } from '../core/database.js';
import type { PdpDecision, PolicyDecisionPoint } from '../core/pdp.js';
import { publishedStanding } from './agent-records.js';
import { publishedGrants } from './delegation.js';
import { publishedTenantPolicy } from './tenant-policy.js';
import { getPrincipal } from './store.js';
import { getTenant } from './registry.js';

export const REGISTRY_DATA_ROOT = ['aegis_registry', 'tenants'] as const;
export const REGISTRY_NOT_CURRENT_RULE = 'release-deny-registry-not-current';

export interface RegistrySnapshot {
  digest: string;
  tenant_status: 'active' | 'suspended';
  /** The tenant's own limits on releases; they only tighten the installation's policy. */
  policy: { version: number; release_freeze: boolean; max_cost_ceiling_minor: number | null };
  principals: Record<string, { kind: 'user' | 'agent'; status: 'active' | 'suspended'; scopes: string[]; delegators: string[]; roles: string[];
    /** Agents only: where the agent is in its lifecycle, and whether AEGIS governs it or only lists it. */
    lifecycle?: string; governance?: string;
    /** Agents only, when any are live: grantee id to the scopes a delegation grant gives them now. */
    grants?: Record<string, string[]>;
  }>;
  /** Keyed "project/service/environment". */
  targets: Record<string, { allowed_artifacts: { version: string; digest: string }[]; adapter: string }>;
}

/** The tenant's registry as stored now. A tenant with no row predates the registry and is active. */
export function registrySnapshot(tenantId: string, at: Date = new Date()): RegistrySnapshot {
  const principals: RegistrySnapshot['principals'] = {};
  for (const row of queryAll<Record<string, unknown>>(
    'SELECT * FROM governed_principals WHERE tenant_id = ? ORDER BY principal_id', [tenantId],
  )) {
    principals[row['principal_id'] as string] = {
      kind: row['kind'] as 'user' | 'agent', status: row['status'] as 'active' | 'suspended',
      scopes: JSON.parse(row['scopes'] as string) as string[], delegators: JSON.parse(row['delegators'] as string) as string[],
      roles: JSON.parse(row['roles'] as string) as string[],
      ...(row['kind'] === 'agent' ? publishedStanding(tenantId, row['principal_id'] as string) : {}),
    };
    if (row['kind'] === 'agent') {
      const agent = getPrincipal(row['principal_id'] as string);
      const grants = agent ? publishedGrants(agent, at) : {};
      if (Object.keys(grants).length > 0) principals[row['principal_id'] as string]!.grants = grants;
    }
  }
  const targets: RegistrySnapshot['targets'] = {};
  for (const row of queryAll<Record<string, unknown>>(
    `SELECT project, service, environment, allowed_artifacts, adapter_id, adapter_version FROM release_targets
      WHERE tenant_id = ? ORDER BY project, service, environment`, [tenantId],
  )) {
    targets[`${row['project'] as string}/${row['service'] as string}/${row['environment'] as string}`] = {
      allowed_artifacts: (JSON.parse(row['allowed_artifacts'] as string) as { version: string; digest: string }[])
        .map((a) => ({ version: a.version, digest: a.digest })),
      adapter: `${row['adapter_id'] as string}@${row['adapter_version'] as string}`,
    };
  }
  const body = { tenant_status: getTenant(tenantId)?.status ?? 'active', policy: publishedTenantPolicy(tenantId), principals, targets };
  return { digest: `sha256:${sha256(canonicalJson(body))}`, ...body };
}

/**
 * Ask the policy for a decision on the registry as it is in the database now.
 * `input` must not carry registry facts; this adds only the snapshot's digest.
 * Never throws: if the snapshot cannot be published, the answer is a failed
 * decision (DENY), exactly as when the policy engine cannot be reached.
 */
export class RegistryBoundPolicy {
  /** Digest last confirmed written, per tenant. Only saves a write; the policy checks the digest every time. */
  private readonly published = new Map<string, string>();

  constructor(private readonly pdp: PolicyDecisionPoint, private readonly now: () => Date = () => new Date()) {}

  async decide(policyPath: string, tenantId: string, input: Record<string, unknown>): Promise<PdpDecision> {
    const snapshot = registrySnapshot(tenantId, this.now());
    const ask = (): Promise<PdpDecision> => this.pdp.decide(policyPath, { ...input, tenant_id: tenantId, registry_digest: snapshot.digest });
    const publish = async (): Promise<PdpDecision | null> => {
      try {
        await this.pdp.writeData([...REGISTRY_DATA_ROOT, tenantId], snapshot);
        this.published.set(tenantId, snapshot.digest);
        return null;
      } catch (error) {
        this.published.delete(tenantId);
        const detail = error instanceof Error ? error.message : String(error);
        return {
          outcome: 'DENY', reason: `Policy decision unavailable (registry not published): ${detail}`, policyId: null,
          ruleId: 'pdp-failure', ruleIds: ['pdp-failure'], failure: { kind: 'unreachable', detail }, evaluationMs: 0,
        };
      }
    };

    if (this.published.get(tenantId) !== snapshot.digest) {
      const failed = await publish();
      if (failed) return failed;
    }
    const decision = await ask();
    if (decision.failure || !decision.ruleIds.includes(REGISTRY_NOT_CURRENT_RULE)) return decision;
    // The engine lost or replaced the snapshot since we last wrote it. Write it again and ask once more.
    const failed = await publish();
    return failed ?? ask();
  }
}
