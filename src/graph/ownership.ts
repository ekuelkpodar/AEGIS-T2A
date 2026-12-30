/**
 * Who owns what, and who may act through which agent, in one tenant
 * (Enterprise M6): team, user and agent nodes with OWNS and DELEGATES_TO
 * edges, read from the registry the tenant already keeps. Beside the service
 * graph, not inside it: the dependency traversal and its digest are unchanged.
 *
 * Read only, one tenant only, and the tenant comes from the caller's
 * authenticated identity. Every edge names its source and when that record
 * last changed. A missing owner is an unknown, never "nobody".
 */
import { z } from 'zod';
import { listPrincipalLinksOfTenant, listTargetOwnersOfTenant } from '../release/store.js';
import { serviceNodeId } from './index.js';

export type OwnershipNode =
  | { readonly id: string; readonly kind: 'team'; readonly name: string }
  | { readonly id: string; readonly kind: 'user'; readonly principalId: string; readonly registered: boolean; readonly status: 'active' | 'suspended' | 'retired' | 'not_registered' }
  | { readonly id: string; readonly kind: 'agent'; readonly principalId: string; readonly status: 'active' | 'suspended' | 'retired' }
  | { readonly id: string; readonly kind: 'service'; readonly service: string; readonly environment: string };

export interface OwnershipEdge {
  readonly kind: 'OWNS' | 'DELEGATES_TO';
  readonly from: string;
  readonly to: string;
  /** OWNS on a service: "owner" or "accountable". OWNS on an agent: "owner". DELEGATES_TO: "standing". */
  readonly role: 'owner' | 'accountable' | 'standing';
  readonly source: 'registry:release_target' | 'registry:principal';
  /** When the registry record this was read from last changed. */
  readonly recordedAt: string;
}

export interface TenantOwnership {
  readonly tenantId: string;
  readonly nodes: readonly OwnershipNode[];
  readonly edges: readonly OwnershipEdge[];
  readonly unknowns: readonly string[];
}

/**
 * What `GET /tenant/graph/ownership` answers, for the API reference: the ownership read and when it was read.
 * A test parses the server's real answer with it. No field is taken that is not named here.
 */
export const OwnershipAnswerSchema = z.object({
  tenantId: z.string(),
  nodes: z.array(z.discriminatedUnion('kind', [
    z.object({ id: z.string(), kind: z.literal('team'), name: z.string() }).strict(),
    z.object({ id: z.string(), kind: z.literal('user'), principalId: z.string(), registered: z.boolean(), status: z.enum(['active', 'suspended', 'retired', 'not_registered']) }).strict(),
    z.object({ id: z.string(), kind: z.literal('agent'), principalId: z.string(), status: z.enum(['active', 'suspended', 'retired']) }).strict(),
    z.object({ id: z.string(), kind: z.literal('service'), service: z.string(), environment: z.string() }).strict(),
  ])),
  edges: z.array(z.object({
    kind: z.enum(['OWNS', 'DELEGATES_TO']),
    from: z.string(),
    to: z.string(),
    role: z.enum(['owner', 'accountable', 'standing']),
    source: z.enum(['registry:release_target', 'registry:principal']),
    recordedAt: z.string(),
  }).strict()),
  unknowns: z.array(z.string()),
  /** The environment asked for, when one was. */
  environment: z.string().optional(),
  readAt: z.string(),
}).strict();

export const teamNodeId = (name: string): string => `team:${name}`;
export const userNodeId = (principalId: string): string => `user:${principalId}`;
export const agentNodeId = (principalId: string): string => `agent:${principalId}`;

const standing = (p: { status: 'active' | 'suspended'; retired: boolean }): 'active' | 'suspended' | 'retired' => (p.retired ? 'retired' : p.status);

/** `tenantId` must come from the caller's authenticated identity, never from a request. */
export function readTenantOwnership(tenantId: string, environment?: string): TenantOwnership {
  const nodes = new Map<string, OwnershipNode>();
  const edges: OwnershipEdge[] = [];
  const unknowns = new Set<string>();

  for (const t of listTargetOwnersOfTenant(tenantId, environment)) {
    const service = serviceNodeId(t.environment, t.service);
    nodes.set(service, { id: service, kind: 'service', service: t.service, environment: t.environment });
    for (const [name, role] of [[t.owner, 'owner'], [t.accountableTeam, 'accountable']] as const) {
      nodes.set(teamNodeId(name), { id: teamNodeId(name), kind: 'team', name });
      edges.push({ kind: 'OWNS', from: teamNodeId(name), to: service, role, source: 'registry:release_target', recordedAt: t.updatedAt });
    }
  }

  const principals = listPrincipalLinksOfTenant(tenantId);
  const users = new Map(principals.filter((p) => p.kind === 'user').map((p) => [p.principalId, p]));
  const user = (principalId: string, why: string): string => {
    const id = userNodeId(principalId);
    const known = users.get(principalId);
    if (!known) unknowns.add(`${principalId} is named as ${why} but is not a registered user of this tenant`);
    nodes.set(id, { id, kind: 'user', principalId, registered: known !== undefined, status: known ? standing(known) : 'not_registered' });
    return id;
  };
  for (const agent of principals.filter((p) => p.kind === 'agent')) {
    const id = agentNodeId(agent.principalId);
    nodes.set(id, { id, kind: 'agent', principalId: agent.principalId, status: standing(agent) });
    if (agent.ownerId) edges.push({ kind: 'OWNS', from: user(agent.ownerId, `the owner of agent ${agent.principalId}`), to: id, role: 'owner', source: 'registry:principal', recordedAt: agent.updatedAt });
    else unknowns.add(`No owner is recorded for agent ${agent.principalId}`);
    for (const delegator of agent.delegators) {
      edges.push({ kind: 'DELEGATES_TO', from: user(delegator, `a delegator of agent ${agent.principalId}`), to: id, role: 'standing', source: 'registry:principal', recordedAt: agent.updatedAt });
    }
    if (agent.delegators.length === 0) unknowns.add(`No user is recorded as able to act through agent ${agent.principalId}`);
  }
  unknowns.add('Delegations granted for a limited time are not shown here; only the standing delegators on an agent\'s record are');
  unknowns.add('A team is a name on a target\'s record: who is in it is not recorded');

  const order = (e: OwnershipEdge): string => `${e.kind}\u0000${e.from}\u0000${e.to}\u0000${e.role}`;
  return {
    tenantId,
    nodes: [...nodes.values()].sort((a, b) => a.id.localeCompare(b.id)),
    edges: edges.sort((a, b) => order(a).localeCompare(order(b))),
    unknowns: [...unknowns].sort(),
  };
}
