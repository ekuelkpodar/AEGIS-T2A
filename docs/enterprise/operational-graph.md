# Operational graph (M6)

Maturity: first slice, local tests only. A module (`src/graph/index.ts`)
with no route, no page and no storage of its own yet.

## What it is

`readTenantGraph(tenantId, environment?)` reads one tenant's release
targets from the registry and returns:

- a **service node** for each registered target and for each service
  only named as a dependency (marked `registered: false`), with a stable
  id `service:<environment>/<service>`;
- a **DEPENDS_ON edge** for each recorded dependency, carrying the
  relation as recorded, its source (`registry:release_target`), the node
  whose record holds it, and when it was observed (or null: never).

`traverse(graph, start, options)` walks it breadth first in a fixed
order, either to what a service relies on (`dependencies`) or to what
relies on it (`dependents`).

| The brief asks | What this slice does |
|---|---|
| Tenant-scoped, over existing storage | One tenant's rows of `release_targets`; no new table, no graph database |
| Cycles | A service is visited once, so a circle ends the walk; the circles among the visited services are reported as groups (strongly connected components) |
| Shared dependencies | Listed once, with `reachedBy` counting the edges that led to it |
| Depth and node limits | `maxDepth` (default 5, at most 20) and `maxNodes` (default 200, at most 1000); the result names where it stopped |
| Unknown dependencies | A service named but not registered; a registered service with no dependencies recorded ("that is not evidence that it has none"); a link never observed |
| Stale observations | A link observed longer ago than `freshHours` |
| An incomplete graph cannot imply zero impact | `complete` is false whenever anything above applies, and `unknowns` lists each reason. Looking for dependents is never complete: a service with no record of relying on this one cannot appear |
| Deterministic | Nodes and edges are sorted; the same registry gives the same answer, byte for byte |

## Direction of a relation

The registry stores the relation as free text. "calls", "reads from",
"writes to", "depends on", "uses", "publishes to", "subscribes to",
"consumes" and "queries" mean the recording service depends on the named
one. "is ... by" ("is called by") means the named one depends on the
recording service, and the edge is turned round. Any other wording does
not say which way it points: the edge is followed from either end, the
result says so, and it makes no circle.

## Not in this slice

- Nodes other than services (team, agent, model, tool, deployment,
  dataset, policy, control, workflow, evidence) and edges other than
  DEPENDS_ON. Owners are carried on the service node, not as OWNS edges.
- Confidence and a validity window on an edge: the registry holds
  neither, and none is invented.
- A dependency is taken to be in the same environment as the target that
  records it; the registry says no more.
- A route, a page, and the comparison of release, defer and staged
  rollout on one snapshot.
- Sensitivity, business service and recovery feasibility per node.

Tested in `tests/graph/tenant-graph.test.ts` on synthetic services: two
tenants and two environments that must not mix, a shared dependency, a
two-service and a three-service circle, a service that names itself, a
chain of thirty, both limits, and every kind of unknown.
