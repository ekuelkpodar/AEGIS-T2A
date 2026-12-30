/**
 * A tenant's operational graph, read from what the registry already holds
 * (Enterprise M6, first slice). No storage of its own and no graph
 * infrastructure: each call reads one tenant's release targets and builds
 * service nodes and DEPENDS_ON edges from the dependencies recorded on
 * them. Every edge says where it came from and when it was observed.
 *
 * What the registry does not hold is not invented: an edge carries no
 * confidence and no validity window, and a service that is only named as a
 * dependency is a node marked as not registered, whose own dependencies
 * are not known. A traversal says what it could not see. An incomplete
 * graph never means "nothing is affected".
 */
import { z } from 'zod';
import { hashObject } from '../core/crypto.js';
import { listTargetsOfTenant } from '../release/store.js';
import { listObservations } from './observations.js';

export const GRAPH_SOURCE = 'registry:release_target';

export interface ServiceNode {
  /** Stable for a tenant: "service:<environment>/<service>". */
  readonly id: string;
  readonly kind: 'service';
  readonly service: string;
  readonly environment: string;
  /** False for a service only named as someone's dependency: nothing else is known about it. */
  readonly registered: boolean;
  /** One entry per registered target of this name (a name can be registered under more than one project). */
  readonly targets: ReadonlyArray<{ project: string; owner: string; accountableTeam: string; synthetic: boolean; businessService?: string; sensitivity?: string }>;
  /** Owners named for it on other services' dependency records. */
  readonly namedOwners: readonly string[];
}

/** Which way the recorded relation points: `from` depends on `to`, or it could not be told from the words. */
export type EdgeDirection = 'known' | 'unknown';

export interface DependsOnEdge {
  readonly kind: 'DEPENDS_ON';
  /** The dependent service. With direction "unknown", simply the service the record sits on. */
  readonly from: string;
  readonly to: string;
  readonly direction: EdgeDirection;
  /** The relation as recorded, word for word. */
  readonly relation: string;
  /** The registry, or "import:<source>" for an observation imported from an outside source. */
  readonly source: typeof GRAPH_SOURCE | `import:${string}`;
  /** The node whose registry record holds this observation. */
  readonly recordedOn: string;
  /** Null: recorded, never observed. */
  readonly observedAt: string | null;
}

export interface TenantGraph {
  readonly tenantId: string;
  readonly nodes: ReadonlyMap<string, ServiceNode>;
  readonly edges: readonly DependsOnEdge[];
  /** Imported observations left out because the time of reading is outside the window their source gave. Absent when there is none. */
  readonly outsideWindow?: ReadonlyArray<{ from: string; to: string; relation: string; source: string; validity: 'not_yet' | 'ended' }>;
}

export const serviceNodeId = (environment: string, service: string): string => `service:${environment}/${service}`;

// "billing calls ledger": billing depends on ledger. "billing is called by invoices": invoices depend on billing.
const OUTBOUND = new Set(['calls', 'reads from', 'writes to', 'depends on', 'uses', 'publishes to', 'subscribes to', 'consumes', 'queries']);
const INBOUND = /^is\s.+\sby$/;

function directionOf(relation: string): 'outbound' | 'inbound' | 'unknown' {
  const words = relation.trim().toLowerCase().replace(/\s+/g, ' ');
  if (OUTBOUND.has(words)) return 'outbound';
  if (INBOUND.test(words)) return 'inbound';
  return 'unknown';
}

/** `tenantId` must come from the caller's authenticated identity, never from a request. */
export function readTenantGraph(tenantId: string, environment?: string, now: Date = new Date()): TenantGraph {
  const targets = listTargetsOfTenant(tenantId, environment);
  const draft = new Map<string, { service: string; environment: string; targets: Array<ServiceNode['targets'][number]>; namedOwners: Set<string> }>();
  const node = (env: string, service: string) => {
    const id = serviceNodeId(env, service);
    let found = draft.get(id);
    if (!found) { found = { service, environment: env, targets: [], namedOwners: new Set() }; draft.set(id, found); }
    return found;
  };
  const edges: DependsOnEdge[] = [];
  for (const target of targets) {
    node(target.environment, target.service).targets.push({
      project: target.project, owner: target.owner, accountableTeam: target.accountableTeam, synthetic: target.synthetic,
      ...(target.businessService ? { businessService: target.businessService } : {}), ...(target.sensitivity ? { sensitivity: target.sensitivity } : {}),
    });
    const here = serviceNodeId(target.environment, target.service);
    for (const dep of target.dependencies) {
      // A dependency is taken to be in the same environment as the target that records it; the registry says no more.
      node(target.environment, dep.service).namedOwners.add(dep.owner);
      const there = serviceNodeId(target.environment, dep.service);
      const direction = directionOf(dep.relation);
      edges.push({
        kind: 'DEPENDS_ON', ...(direction === 'inbound' ? { from: there, to: here } : { from: here, to: there }),
        direction: direction === 'unknown' ? 'unknown' : 'known', relation: dep.relation, source: GRAPH_SOURCE, recordedOn: here, observedAt: dep.observedAt ?? null,
      });
    }
  }
  // Observations imported from an outside source: followed while inside the window their source gave.
  const outsideWindow: Array<NonNullable<TenantGraph['outsideWindow']>[number]> = [];
  for (const o of listObservations(tenantId, { environment, now })) {
    if (o.validity === 'not_yet' || o.validity === 'ended') {
      outsideWindow.push({ from: o.from, to: o.to, relation: o.relation, source: o.source, validity: o.validity });
      continue;
    }
    node(o.environment, o.from); node(o.environment, o.to);
    const here = serviceNodeId(o.environment, o.from), there = serviceNodeId(o.environment, o.to);
    const direction = directionOf(o.relation);
    edges.push({
      kind: 'DEPENDS_ON', ...(direction === 'inbound' ? { from: there, to: here } : { from: here, to: there }),
      direction: direction === 'unknown' ? 'unknown' : 'known', relation: o.relation, source: `import:${o.source}`, recordedOn: here, observedAt: o.observedAt,
    });
  }
  const nodes = new Map<string, ServiceNode>();
  for (const id of [...draft.keys()].sort()) {
    const d = draft.get(id)!;
    nodes.set(id, { id, kind: 'service', service: d.service, environment: d.environment, registered: d.targets.length > 0, targets: d.targets, namedOwners: [...d.namedOwners].sort() });
  }
  const order = (e: DependsOnEdge): string => `${e.from}\u0000${e.to}\u0000${e.relation}\u0000${e.recordedOn}\u0000${e.source}`;
  edges.sort((a, b) => order(a).localeCompare(order(b)));
  return { tenantId, nodes, edges, ...(outsideWindow.length > 0 ? { outsideWindow } : {}) };
}

/** A digest of the graph's nodes and edges: two readings with the same digest held the same graph. */
export function graphDigest(graph: TenantGraph): string {
  const digest = hashObject({ tenantId: graph.tenantId, nodes: [...graph.nodes.values()], edges: graph.edges, ...(graph.outsideWindow ? { outsideWindow: graph.outsideWindow } : {}) });
  return digest.startsWith('sha256:') ? digest : `sha256:${digest}`;
}

// ---------------------------------------------------------------------------
// Traversal
// ---------------------------------------------------------------------------

/** "dependents": what relies on the start (what a change to it may reach). "dependencies": what the start relies on. */
export type TraversalDirection = 'dependents' | 'dependencies';

export interface TraversalOptions {
  readonly direction: TraversalDirection;
  /** How many edges away to look. 1 to MAX_DEPTH; default 5. */
  readonly maxDepth?: number;
  /** How many services to visit beyond the start. 1 to MAX_NODES; default 200. */
  readonly maxNodes?: number;
  /** An observation older than this many hours is stale. */
  readonly freshHours: number;
  readonly now: Date;
}

/** The age past which an observation is stale, where the caller sets none: the release simulation's default. */
export const DEFAULT_FRESH_HOURS = 24;
export const MAX_DEPTH = 20;
export const MAX_NODES = 1000;

export interface VisitedService {
  readonly id: string;
  readonly service: string;
  /** Edges from the start along the first path found. */
  readonly depth: number;
  /** The edge it was first reached by. */
  readonly via: { readonly from: string; readonly to: string; readonly relation: string; readonly observedAt: string | null; readonly freshness: 'fresh' | 'stale' | 'never_observed'; readonly direction: EdgeDirection; readonly source: DependsOnEdge['source'] };
  readonly registered: boolean;
  readonly owners: readonly string[];
  /** As the tenant recorded them on its targets; empty when none is recorded, which is not "none". */
  readonly businessServices: readonly string[];
  readonly sensitivities: readonly string[];
  /** How many edges led to it: above 1 for a service several others share. It is listed once. */
  readonly reachedBy: number;
}

export interface TraversalResult {
  readonly start: string;
  readonly direction: TraversalDirection;
  readonly visited: readonly VisitedService[];
  /** Each a sorted group of visited services that depend on each other in a circle. */
  readonly cycles: ReadonlyArray<readonly string[]>;
  readonly limits: {
    readonly maxDepth: number; readonly maxNodes: number;
    /** Services at the depth limit that have further edges not followed. */
    readonly stoppedAtDepth: readonly string[];
    /** True when the node limit was reached with services still to visit. */
    readonly stoppedAtNodeLimit: boolean;
  };
  /** Everything that keeps this from being the whole answer. */
  readonly unknowns: readonly string[];
  /** False whenever `unknowns` is not empty. A result that is not complete never means nothing else is affected. */
  readonly complete: boolean;
}

/**
 * What `GET /tenant/graph/services/:service/reach` answers, for the API reference: a traversal's result with
 * whose tenant, which service and when it was read. A test parses the server's real answer with it.
 * No field is taken that is not named here.
 */
export const ReachAnswerSchema = z.object({
  tenantId: z.string(),
  environment: z.string(),
  service: z.string(),
  freshHours: z.number(),
  readAt: z.string(),
  start: z.string(),
  direction: z.enum(['dependents', 'dependencies']),
  visited: z.array(z.object({
    id: z.string(),
    service: z.string(),
    depth: z.number(),
    via: z.object({
      from: z.string(), to: z.string(), relation: z.string(), observedAt: z.string().nullable(),
      freshness: z.enum(['fresh', 'stale', 'never_observed']), direction: z.enum(['known', 'unknown']), source: z.string(),
    }).strict(),
    registered: z.boolean(),
    owners: z.array(z.string()),
    businessServices: z.array(z.string()),
    sensitivities: z.array(z.string()),
    reachedBy: z.number(),
  }).strict()),
  cycles: z.array(z.array(z.string())),
  limits: z.object({ maxDepth: z.number(), maxNodes: z.number(), stoppedAtDepth: z.array(z.string()), stoppedAtNodeLimit: z.boolean() }).strict(),
  unknowns: z.array(z.string()),
  /** False whenever `unknowns` is not empty. */
  complete: z.boolean(),
}).strict();

/**
 * The groups of services, among those given, that depend on each other in a circle: each group is every service
 * from which each of the others can be reached and back (Tarjan's strongly connected components), sorted. Only
 * edges whose direction is known count; an edge that does not say which way it points makes no circle.
 */
function circles(graph: TenantGraph, among: ReadonlySet<string>): string[][] {
  const out = new Map<string, string[]>();
  const selfLoop = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.direction !== 'known' || !among.has(edge.from) || !among.has(edge.to)) continue;
    if (edge.from === edge.to) { selfLoop.add(edge.from); continue; }
    out.set(edge.from, [...(out.get(edge.from) ?? []), edge.to]);
  }
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const groups: string[][] = [];
  let counter = 0;
  // Iterative, so a long chain cannot exhaust the call stack.
  for (const root of [...among].sort()) {
    if (index.has(root)) continue;
    const work: Array<{ node: string; next: number }> = [{ node: root, next: 0 }];
    index.set(root, counter); low.set(root, counter); counter += 1; stack.push(root); onStack.add(root);
    while (work.length > 0) {
      const frame = work[work.length - 1]!;
      const targets = out.get(frame.node) ?? [];
      if (frame.next < targets.length) {
        const to = targets[frame.next]!;
        frame.next += 1;
        if (!index.has(to)) {
          index.set(to, counter); low.set(to, counter); counter += 1; stack.push(to); onStack.add(to);
          work.push({ node: to, next: 0 });
        } else if (onStack.has(to)) low.set(frame.node, Math.min(low.get(frame.node)!, index.get(to)!));
        continue;
      }
      work.pop();
      const above = work[work.length - 1];
      if (above) low.set(above.node, Math.min(low.get(above.node)!, low.get(frame.node)!));
      if (low.get(frame.node) === index.get(frame.node)) {
        const group: string[] = [];
        for (;;) { const member = stack.pop()!; onStack.delete(member); group.push(member); if (member === frame.node) break; }
        if (group.length > 1 || selfLoop.has(frame.node)) groups.push(group.sort());
      }
    }
  }
  return groups.sort((a, b) => a[0]!.localeCompare(b[0]!));
}

function labels(node: ServiceNode, field: 'businessService' | 'sensitivity'): string[] {
  return [...new Set(node.targets.map((t) => t[field]).filter((v): v is string => typeof v === 'string'))].sort();
}

export class GraphError extends Error {
  constructor(readonly code: 'unknown_service' | 'invalid_limit', message: string) { super(message); this.name = 'GraphError'; }
}

function limit(value: number | undefined, fallback: number, max: number, name: string): number {
  const n = value ?? fallback;
  if (!Number.isInteger(n) || n < 1 || n > max) throw new GraphError('invalid_limit', `${name} must be a whole number from 1 to ${max}`);
  return n;
}

/**
 * Breadth first from one service, in a fixed order, so the same graph gives the same answer. A service reached by
 * several paths is visited once, so a circle of dependencies ends the walk there; the circles among the services
 * visited are reported. An edge whose direction could not be told from its words is followed both ways and said so.
 */
export function traverse(graph: TenantGraph, start: string, options: TraversalOptions): TraversalResult {
  if (!graph.nodes.has(start)) throw new GraphError('unknown_service', 'No such service in this tenant\'s graph');
  const maxDepth = limit(options.maxDepth, 5, MAX_DEPTH, 'maxDepth');
  const maxNodes = limit(options.maxNodes, 200, MAX_NODES, 'maxNodes');
  const dependents = options.direction === 'dependents';

  /** The edges that lead onward from a node, with the node each leads to. */
  const onward = (id: string): Array<{ edge: DependsOnEdge; next: string }> => {
    const out: Array<{ edge: DependsOnEdge; next: string }> = [];
    for (const edge of graph.edges) {
      if (edge.direction === 'unknown') {
        if (edge.from === id) out.push({ edge, next: edge.to });
        else if (edge.to === id) out.push({ edge, next: edge.from });
      } else if (dependents ? edge.to === id : edge.from === id) out.push({ edge, next: dependents ? edge.from : edge.to });
    }
    return out; // graph.edges is sorted, so this is too
  };
  const freshness = (observedAt: string | null): 'fresh' | 'stale' | 'never_observed' => {
    if (observedAt === null) return 'never_observed';
    return (options.now.getTime() - Date.parse(observedAt)) / 3_600_000 > options.freshHours ? 'stale' : 'fresh';
  };

  const parent = new Map<string, string | null>([[start, null]]);
  const depthOf = new Map<string, number>([[start, 0]]);
  const visited = new Map<string, { -readonly [K in keyof VisitedService]: VisitedService[K] }>();
  const stoppedAtDepth = new Set<string>();
  const unknowns = new Set<string>();
  let stoppedAtNodeLimit = false;
  const queue: string[] = [start];

  const note = (id: string): void => {
    const n = graph.nodes.get(id)!;
    if (!n.registered) {
      unknowns.add(dependents
        ? `${n.service} is named as a dependency but is not registered: only what others record about it is known`
        : `${n.service} is named as a dependency but is not registered: what it depends on is not known`);
    } else if (!dependents && !graph.edges.some((e) => e.recordedOn === id)) {
      unknowns.add(`No dependencies are recorded for ${n.service}; that is not evidence that it has none`);
    }
  };
  note(start);

  while (queue.length > 0) {
    const current = queue.shift()!;
    const depth = depthOf.get(current)!;
    const steps = onward(current);
    if (depth >= maxDepth) {
      if (steps.some((s) => s.next !== parent.get(current))) stoppedAtDepth.add(current);
      continue;
    }
    for (const { edge, next } of steps) {
      if (next === current) continue;
      const seen = visited.get(next);
      if (next === start || seen) {
        // Another way to a service already listed: it stays listed once.
        if (seen && parent.get(current) !== next) seen.reachedBy += 1;
        continue;
      }
      if (visited.size >= maxNodes) { stoppedAtNodeLimit = true; continue; }
      const n = graph.nodes.get(next)!;
      const fresh = freshness(edge.observedAt);
      visited.set(next, {
        id: next, service: n.service, depth: depth + 1, registered: n.registered, reachedBy: 1,
        via: { from: edge.from, to: edge.to, relation: edge.relation, observedAt: edge.observedAt, freshness: fresh, direction: edge.direction, source: edge.source },
        owners: n.registered ? [...new Set(n.targets.map((t) => t.owner))].sort() : n.namedOwners,
        businessServices: labels(n, 'businessService'), sensitivities: labels(n, 'sensitivity'),
      });
      parent.set(next, current);
      depthOf.set(next, depth + 1);
      queue.push(next);
      note(next);
      const between = `${graph.nodes.get(edge.from)!.service} and ${graph.nodes.get(edge.to)!.service}`;
      if (fresh === 'never_observed') unknowns.add(`The link between ${between} ("${edge.relation}") has never been observed`);
      if (fresh === 'stale') unknowns.add(`The link between ${between} ("${edge.relation}") was last observed more than ${options.freshHours} hours ago`);
      if (edge.direction === 'unknown') unknowns.add(`The link between ${between} is recorded as "${edge.relation}", which does not say which depends on which; it was followed both ways`);
    }
  }

  // A registered service with no label recorded: said once per kind, so the absence is not read as "not sensitive".
  const registeredHere = [start, ...visited.keys()].map((id) => graph.nodes.get(id)!).filter((n) => n.registered);
  for (const [field, words] of [['sensitivity', 'sensitivity'], ['businessService', 'business service']] as const) {
    const without = registeredHere.filter((n) => labels(n, field).length === 0).map((n) => n.service).sort();
    if (without.length > 0) unknowns.add(`No ${words} is recorded for: ${without.join(', ')}`);
  }
  for (const o of graph.outsideWindow ?? []) {
    unknowns.add(`${o.source} recorded that ${o.from} ${o.relation} ${o.to}, for a period that has ${o.validity === 'ended' ? 'ended' : 'not begun'}; it was not followed`);
  }
  for (const v of visited.values()) {
    if (v.via.source !== GRAPH_SOURCE && v.reachedBy === 1) {
      unknowns.add(`${v.service} is reached only through a link recorded by an outside source (${v.via.source.slice('import:'.length)}), not by this tenant's registry`);
    }
  }
  if (stoppedAtDepth.size > 0) unknowns.add(`Stopped ${maxDepth} step${maxDepth === 1 ? '' : 's'} from the start with more to follow from: ${[...stoppedAtDepth].map((id) => graph.nodes.get(id)!.service).sort().join(', ')}`);
  if (stoppedAtNodeLimit) unknowns.add(`Stopped after ${maxNodes} service${maxNodes === 1 ? '' : 's'}; more are connected`);
  if (dependents) unknowns.add('Only services whose dependencies are recorded in the registry can appear; one that relies on these without a record is not shown');

  const cycles = circles(graph, new Set([start, ...visited.keys()]));
  const list = [...visited.values()].sort((a, b) => a.depth - b.depth || a.id.localeCompare(b.id));
  return {
    start, direction: options.direction, visited: list, cycles,
    limits: { maxDepth, maxNodes, stoppedAtDepth: [...stoppedAtDepth].sort(), stoppedAtNodeLimit },
    unknowns: [...unknowns].sort(), complete: unknowns.size === 0,
  };
}
