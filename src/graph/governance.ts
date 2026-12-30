/**
 * Which policy revision a tenant's releases were decided under, and which
 * releases hold evidence about which service (Enterprise M6): policy and
 * evidence nodes with GOVERNED_BY and EVIDENCES edges, read from the releases
 * the tenant already holds. Beside the service graph, not inside it.
 *
 * GOVERNED_BY here means only "a release of this service was decided under
 * this policy revision": it says nothing about the service at other times.
 * An evidence node says whether its release was live or simulated and what
 * state it reached; a simulated release is never shown as a live one. Read
 * only, one tenant only, newest releases first up to a limit that is
 * reported when reached.
 */
import { z } from 'zod';
import { listOperations } from '../release/store.js';
import { serviceNodeId } from './index.js';

export const DEFAULT_RELEASES = 50;
export const MAX_RELEASES = 200;

export type GovernanceNode =
  | { readonly id: string; readonly kind: 'service'; readonly service: string; readonly environment: string }
  | { readonly id: string; readonly kind: 'policy'; readonly policyId: string; readonly revision: string | null }
  | { readonly id: string; readonly kind: 'evidence'; readonly operationId: string; readonly mode: 'live' | 'simulated'; readonly state: string; readonly planDigest: string };

export interface GovernanceEdge {
  readonly kind: 'GOVERNED_BY' | 'EVIDENCES';
  readonly from: string;
  readonly to: string;
  readonly source: 'release:policy_decision' | 'release:operation';
  /** GOVERNED_BY: the latest decision among the releases read. EVIDENCES: when the release was planned. */
  readonly recordedAt: string;
  /** GOVERNED_BY: how many of the releases read were decided under this revision for this service. */
  readonly releases?: number;
}

export interface TenantGovernance {
  readonly tenantId: string;
  readonly nodes: readonly GovernanceNode[];
  readonly edges: readonly GovernanceEdge[];
  readonly limits: { readonly maxReleases: number; readonly releasesRead: number; readonly stoppedAtLimit: boolean };
  readonly unknowns: readonly string[];
}

/**
 * What `GET /tenant/graph/governance` answers, for the API reference: the governance read and when it was read.
 * A test parses the server's real answer with it. No field is taken that is not named here.
 */
export const GovernanceAnswerSchema = z.object({
  tenantId: z.string(),
  nodes: z.array(z.discriminatedUnion('kind', [
    z.object({ id: z.string(), kind: z.literal('service'), service: z.string(), environment: z.string() }).strict(),
    z.object({ id: z.string(), kind: z.literal('policy'), policyId: z.string(), revision: z.string().nullable() }).strict(),
    z.object({ id: z.string(), kind: z.literal('evidence'), operationId: z.string(), mode: z.enum(['live', 'simulated']), state: z.string(), planDigest: z.string() }).strict(),
  ])),
  edges: z.array(z.object({
    kind: z.enum(['GOVERNED_BY', 'EVIDENCES']),
    from: z.string(),
    to: z.string(),
    source: z.enum(['release:policy_decision', 'release:operation']),
    recordedAt: z.string(),
    /** On GOVERNED_BY only: how many of the releases read were decided under this revision for this service. */
    releases: z.number().optional(),
  }).strict()),
  limits: z.object({ maxReleases: z.number(), releasesRead: z.number(), stoppedAtLimit: z.boolean() }).strict(),
  unknowns: z.array(z.string()),
  /** The environment asked for, when one was. */
  environment: z.string().optional(),
  readAt: z.string(),
}).strict();

export const policyNodeId = (policyId: string, revision: string | null): string => `policy:${policyId}${revision ? `@${revision}` : ''}`;
export const evidenceNodeId = (operationId: string): string => `evidence:${operationId}`;

export class GovernanceLimitError extends Error {}

/** `tenantId` must come from the caller's authenticated identity, never from a request. */
export function readTenantGovernance(tenantId: string, options: { environment?: string | undefined; maxReleases?: number | undefined } = {}): TenantGovernance {
  const maxReleases = options.maxReleases ?? DEFAULT_RELEASES;
  if (!Number.isInteger(maxReleases) || maxReleases < 1 || maxReleases > MAX_RELEASES) {
    throw new GovernanceLimitError(`maxReleases must be a whole number from 1 to ${MAX_RELEASES}`);
  }
  const read = listOperations(tenantId, { limit: maxReleases });
  const nodes = new Map<string, GovernanceNode>();
  const governed = new Map<string, { from: string; to: string; recordedAt: string; releases: number }>();
  const edges: GovernanceEdge[] = [];
  const unknowns = new Set<string>();

  for (const op of read) {
    const { service, environment } = op.plan.target;
    if (options.environment !== undefined && environment !== options.environment) continue;
    const serviceId = serviceNodeId(environment, service);
    nodes.set(serviceId, { id: serviceId, kind: 'service', service, environment });
    const evidenceId = evidenceNodeId(op.operationId);
    nodes.set(evidenceId, { id: evidenceId, kind: 'evidence', operationId: op.operationId, mode: op.mode, state: op.state, planDigest: op.planDigest });
    edges.push({ kind: 'EVIDENCES', from: evidenceId, to: serviceId, source: 'release:operation', recordedAt: op.plan.createdAt });

    if (!op.policy.policyId) {
      unknowns.add(`Release ${op.operationId} records no policy: its decision was ${op.policy.outcome} by ${op.policy.ruleId}`);
      continue;
    }
    if (!op.policy.revision) unknowns.add(`Release ${op.operationId} records policy ${op.policy.policyId} without a revision`);
    const policyId = policyNodeId(op.policy.policyId, op.policy.revision);
    nodes.set(policyId, { id: policyId, kind: 'policy', policyId: op.policy.policyId, revision: op.policy.revision });
    const key = `${serviceId}\u0000${policyId}`;
    const found = governed.get(key);
    if (!found) governed.set(key, { from: serviceId, to: policyId, recordedAt: op.policy.evaluatedAt, releases: 1 });
    else { found.releases += 1; if (op.policy.evaluatedAt > found.recordedAt) found.recordedAt = op.policy.evaluatedAt; }
  }
  for (const g of governed.values()) edges.push({ kind: 'GOVERNED_BY', ...g, source: 'release:policy_decision' });

  const stoppedAtLimit = read.length === maxReleases;
  if (stoppedAtLimit) unknowns.add(`Only the newest ${maxReleases} release(s) were read; older ones are not shown`);
  unknowns.add('A service with no release among those read does not appear; that says nothing about which policy would decide its next release');
  if ([...nodes.values()].some((n) => n.kind === 'evidence' && n.mode === 'simulated')) {
    unknowns.add('Some releases shown were simulated: they changed nothing and are not evidence of a live release');
  }

  const order = (e: GovernanceEdge): string => `${e.kind}\u0000${e.from}\u0000${e.to}`;
  return {
    tenantId,
    nodes: [...nodes.values()].sort((a, b) => a.id.localeCompare(b.id)),
    edges: edges.sort((a, b) => order(a).localeCompare(order(b))),
    limits: { maxReleases, releasesRead: read.length, stoppedAtLimit },
    unknowns: [...unknowns].sort(),
  };
}
