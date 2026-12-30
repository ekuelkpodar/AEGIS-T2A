# Operational graph (M6)

Maturity: first slices, local tests only. A module (`src/graph/index.ts`),
one read-only route and a section of the release detail page; no
storage of its own yet.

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

## The route

`GET /api/v1/tenant/graph/services/<service>/reach?environment=<name>`
gives a member of a tenant (operator, approver, assessor or
administrator) the traversal from one of their tenant's services:
`direction=dependents` (the default: what relies on it) or
`dependencies`, with optional `maxDepth` and `maxNodes`. The tenant is
taken from the token; a tenant named in the request changes nothing, and
a service of another tenant, or of another environment, answers 404 like
one that does not exist. A limit out of range, a missing environment or
a parameter given twice answers 400. The answer carries `unknowns` and
`complete` as above, the age past which a link counts as stale
(`freshHours`, 24) and when the registry was read. It reads only.
Tested through the real router with two tenants in
`tests/api/tenant-graph-route.test.ts`.

## Who owns what

`GET /tenant/graph/ownership?environment=` (operator, approver or
assessor; the tenant is the caller's, from the token) returns team, user,
agent and service nodes with two kinds of edge, read from the registry
the tenant already keeps (`src/graph/ownership.ts`):

- `OWNS`, a team to a service (`role` "owner" or "accountable", from the
  target's record) and a user to an agent (from the agent's record);
- `DELEGATES_TO`, a user to an agent they may act through (the standing
  delegators on the agent's record).

Each edge carries its `source` and `recordedAt`, when that registry
record last changed. An agent's node says whether it is active,
suspended or retired. An agent with no owner, an agent nobody may act
through, and a name on a record that is not a registered user of the
tenant are each listed under `unknowns`; so is the fact that
delegations granted for a limited time are not shown, and that a team
is only a name (who is in it is not recorded). It sits beside the
service graph, not in it: the dependency traversal and the digest
recorded with a release are unchanged
(`tests/graph/ownership.test.ts`). A user node is
there because a delegation starts from a person; the brief's list of
node kinds does not name one.

## Policy and evidence

`GET /tenant/graph/governance?environment=&maxReleases=` (operator,
approver or assessor; the caller's own tenant) returns service, policy
and evidence nodes read from the releases the tenant holds
(`src/graph/governance.ts`):

- `EVIDENCES`, from an evidence node (one per release, with its plan
  digest, its state, and whether it was live or simulated) to the
  release's service;
- `GOVERNED_BY`, from a service to a policy revision, with how many of
  the releases read were decided under it and when the latest was.

`GOVERNED_BY` means only that a release of the service was decided
under that revision. A service with no release among those read does
not appear, and the answer says that this tells nothing about its next
release. A simulated release is marked as one and the answer says it is
not evidence of a live release. The newest releases are read, fifty
unless `maxReleases` says otherwise (1 to 200); when the limit is
reached, `limits.stoppedAtLimit` is true and the unknowns say older
releases are not shown. A release is never stored without a policy
decision, so every release read has its revision
(`tests/graph/governance.test.ts`).

## The ownership page

`/ownership.html` in the console (linked from the other pages as
"Ownership") reads the two routes above for the signed-in caller and
shows, for the caller's tenant only: each service with its owner,
accountable team, the policy revision its releases were decided under
and the releases read (state, and live or simulated); each agent with
its standing, owner and who may act through it; and every unknown from
both routes in full. A blank is shown as "not recorded", never as
"none", and a simulated release says it changed nothing. It only reads.
`tests/api/ui-assets.test.ts` covers what needs no browser. Checked by
hand in a browser on two synthetic tenants: an approver of tenant-a saw
three services, two agents and seven unknowns; an assessor of tenant-b
saw only tenant-b's two services and one agent; a token with none of
the three roles and a caller registered in no tenant each got a plain
explanation and no table; no request left the server's origin; no
sideways overflow at 1280 or 390 pixels wide; the only console messages
were the expected 403 responses.

## Imported observations

A dependency observed by an outside source can be imported into a
tenant's graph (`src/graph/observations.ts`,
[ADR 0006](./adr/0006-imported-graph-observations.md), migration 39).
Each observation has the source's name, the source's own id, the two
services, the relation as the source words it, when it was observed,
and optionally the window it holds for and the source's own statement
of confidence, kept as text. Nothing here works out a confidence.

- Importing is safe to repeat: the same import again stores nothing new
  and reports every observation unchanged; a changed observation
  replaces its row; two sources keep their own rows.
- The tenant is the caller's. An observation that names a tenant is
  refused, and the other tenant sees none of it.
- One bad observation and nothing of the import is stored; the refusal
  names the position and the field and does not repeat the value.
- An audit event with the source and the counts is written first.
- Nothing is deleted by an import. A listing says where each
  observation stands against its window: in it, not yet, ended, or no
  window given.

The graph reader adds each imported observation that is inside its
window at the time of reading as a DEPENDS_ON edge whose `source` is
`import:<source>`; the registry's own edges keep
`registry:release_target`. A service's reach then includes it, each
visited service says which source its link came from, and a service
reached only through an outside source's link is named among the
unknowns. An observation whose window has ended or not begun is not
followed, and the unknowns say which and why. With nothing imported the
graph and its digest are exactly what they were (the digest of the
synthetic tenant is pinned in the test). A release requested after an
import records the new reading with another digest; one requested
before keeps the reading it had. The release detail page marks a link
"recorded by an outside source".

The host's operator imports a file and lists what a tenant holds:

```bash
aegis graph import --tenant <tenantId> --source <name> --file observations.json
aegis graph observations --tenant <tenantId> [--environment staging]
```

The file is a JSON array of observations or an object with an
`observations` array, at most 2 MB and 1000 observations. The tenant
and the source come from the command; a tenant or source written in the
file is not read, and a tenant with no registered principal is refused.
The actor recorded is the local user of the machine. The import prints
how many were new, changed and unchanged.

A member of the tenant sees what was imported into their own graph
through `GET /tenant/graph/observations?environment=` (operator,
approver or assessor; the caller's tenant from the token; reads only)
and in the section "Recorded by an outside source" of the ownership
page: each observation with its source and the source's id, when it was
observed, where it stands against its window ("ended: not followed"),
and the source's statement of confidence in quotation marks, or
"nothing stated". Who on the host ran the import is not shown to the
tenant. Checked by hand in a browser: tenant-a's approver saw the three
fixture observations, tenant-b's assessor saw none, no overflow at 1280
or 390 pixels wide, no request to another origin.

Maturity: host commands and a synthetic fixture
(`tests/fixtures/graph/observations-synthetic.json`,
`tests/graph/observations.test.ts`). The commands are run as a process
in the tests only for a refusal and an empty listing; a successful
import is tested through the function the command calls. No route
imports (the route above only reads), and no outside source is
connected.

## Outside sources

Three optional outside sources each have a versioned inbound contract
and a synthetic fixture; two become observations in this graph and one
is set against the compliance catalog. None is connected. See
[outside-sources.md](./outside-sources.md).

## Workflows and tools

`GET /tenant/graph/workflows?maxWorkflows=` (operator, approver or
assessor; the caller's own tenant) returns a workflow node for each of
the tenant's workflows and a tool node for each tool their plans name,
with a `USES` edge between them (`src/graph/workflows.ts`).

- A tool is named as the executor resolves it: `http:request` and `http`
  are the one tool `http`. The node carries what the executor's own
  declaration says (owner, maturity, whether it can reach any allowed
  destination). A name the executor has no declaration for is shown with
  `known: false` and listed among the unknowns; nothing is guessed.
- The edge counts the plan's steps that name the tool by what the
  executor says each would do (read, write, or unknown when it cannot
  say) and the undo actions that name it. Unknown is never counted as a
  read.
- It is what the plan says it would use. Whether a step ran is in the
  workflow's own record and the ledger, and the answer says so.
- A workflow and its plan must both be stored for the tenant. A workflow
  stored without a tenant (those from before tenants were recorded) is
  shown to no tenant.
- The newest workflows are read, fifty unless `maxWorkflows` says
  otherwise (1 to 200), and a limit reached is reported. A plan that
  cannot be read is named and breaks nothing.

The ownership page shows them in the section "Workflows and the tools
their plans name" (`tests/graph/workflows.test.ts`,
`tests/api/tenant-graph-route.test.ts`; browser check by hand on two
synthetic tenants, each seeing only its own workflow).

## Node kinds: what is there and what could back the rest

The brief names eleven kinds of node. Read from the schema
(`src/core/database.ts`) on 2026-12-29:

| Kind | In the graph | What the installation records for a tenant |
|---|---|---|
| service | yes | `release_targets`, and imported observations |
| team | yes | the owner and accountable team named on a target (a name only) |
| agent | yes | `governed_principals`, kind agent |
| policy | yes | the policy revision on each release |
| evidence | yes | each release (`governed_operations`) |
| workflow | yes | `workflows` (rows that carry the tenant). Not tied to a service: a workflow's plan names tools, not release targets |
| model | no | `model_usage` is per tenant, day, provider, model and purpose. It is not attributed to an agent or a service, so a USES edge could only start from the tenant as a whole |
| tool | yes | the tools a tenant's plans name, described by the executor's own declarations (one list for the installation) |
| dataset | no | no table of datasets. `ropa_records` (records of processing) is per tenant and names a system, a purpose and data categories as free text |
| deployment | no | not stored. A deployment is read from the provider when a release is checked, and kept only inside that release's records |
| control | no | the catalog maps policy rules to controls for the whole installation (implements, supports or partial, never "met"). The brief's list of edges has none between a control and a policy |

So workflow and tool were added from tenant-scoped records; a model
could be shown only as used by the tenant as a whole, which needs a
decision; two kinds have no record to stand on (dataset, deployment);
and one needs a decision about its edge (control). The
team node is in the list although a team is only a name; a user node is
not in the list and is there because a delegation starts from a person.

## Business service and sensitivity

A release target may carry two optional labels, set by the tenant's
administrator through the existing registry route for targets
(`businessService`, up to 80 characters, and `sensitivity`, up to 40;
letters, digits, spaces and a few marks). They are the tenant's own
words: nothing here ranks one sensitivity above another or decides
anything from it. A change is written to the registry's signed record
with what stood before. Each visited service carries
`businessServices` and `sensitivities` (the distinct labels on its
targets). A registered service with none recorded is named among the
unknowns ("No sensitivity is recorded for: ..."), and the page shows
"sensitivity not recorded": the absence is never shown as "not
sensitive". A service that is only named as a dependency has no target
and so no label. Migration 38 adds the two columns; its rollback is
written beside it in `src/core/database.ts` (drop the two columns, then
delete schema_version row 38; what was recorded in them is lost).

## Recorded with a release

When a release is requested, the traversal (what relies on the service,
five steps and two hundred services at most) is taken once and stored
with the release's simulation as `simulation.reach`: the services
visited, the circles, the unknowns, `complete`, the limits, when it was
read, and a digest of the tenant's graph for that environment as it
stood. Everyone who looks at that release then sees one reading, and the
evidence export carries it. A later change to the registry does not move
it; a release requested afterwards carries the new reading and another
digest (`tests/release/simulation-record.test.ts`). The simulation
record gained this one field and lost none; the same test pins the
fields it had. A release requested before this was recorded has no
`reach`. If the reading fails, the release is still planned and its
`unknowns` say that what relies on the service could not be read.

The reading does not change the policy decision: every governed release
already needs a reviewer other than the requester, and the reviewer now
sees it. Nothing scores it, and no count of affected services approves
or denies anything.

## Release, defer and staged rollout

`GET /operations/:operationId/options` (any role, the caller's own
tenant; another tenant's operation is not found) sets the three options
side by side from the one reading recorded with the release
(`src/graph/options.ts`, a pure function). Each option has statements
and what is not known. There is no number, no ranking and no
recommendation, and the policy decision on the release is not touched:
reading the route changes nothing. `basedOn` names the graph digest and
the time of the reading.

- **release**: the version change, what is recorded as relying on the
  service with any sensitivity, business service, stale link and circle,
  and whether the previous version can be restored. Every unknown of the
  simulation and of the reading is carried.
- **defer**: the running version stays. What waiting costs is not
  recorded anywhere, and the comparison says so.
- **staged**: the registry records no stages for a target, so this
  option is marked `describable: false` and nothing is invented for it.

`needsReview` is true, with its reasons, whenever the reading is
missing or not complete, anything about it is unknown, the previous
version cannot be restored, the running version was not observed
healthy, or an option cannot be described. Today that is always: a
"dependents" reading is never complete and no stages are recorded. An
empty reading reads "that is what the registry holds, not proof that
none does". The release detail page shows the comparison under the
reach (`tests/graph/options.test.ts`,
`tests/api/release-routes.test.ts`; browser check by hand at 1280 and
390 pixels wide, no overflow, no console error).

## On the release detail page

The release detail page of the console has a section "What relies on
this service". It shows the reading recorded with the release, says when
it was taken, and gives the graph digest. For a release with no recorded
reading it reads the route above instead and says the reading was taken
just now. It lists each service with its distance, owner, whether it is
registered and how fresh the link was, then any circle, then everything
the list cannot tell, under the statement that a short list does not
mean nothing else is affected. An empty list reads "No service is
recorded as relying on ... not proof that none does"; a list that could
not be read says to treat it as unknown. Checked in a browser on a
synthetic release at 1280 and 390 pixels wide (three services, one
circle, three unknowns and the digest shown; no sideways overflow; no
console error). That check is run by hand;
`tests/api/ui-assets.test.ts` covers what needs no browser.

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
- Stages for a target, so a staged rollout can be described. The digest
  names the snapshot; the graph itself is not stored, only the reading
  taken from it. The comparison is not part of the evidence export; it
  is derived from the simulation, which is. Each call reads the registry afresh; there is no stored
  snapshot to compare options against yet.
- Sensitivity, business service and recovery feasibility per node.

Tested in `tests/graph/tenant-graph.test.ts` on synthetic services: two
tenants and two environments that must not mix, a shared dependency, a
two-service and a three-service circle, a service that names itself, a
chain of thirty, both limits, and every kind of unknown.

## The service impact page

`/impact.html` asks the reach route one question at a time for a
member of a tenant: a service, an environment, and a direction (what
relies on it, or what it relies on). It makes one read per question,
`GET /api/v1/tenant/graph/services/:service/reach`, and no write; the
tenant is the caller's and is never sent. Each service in the answer
is shown with its distance, owners, whether it is registered, its
sensitivity and business service when recorded, and whether its link
was observed within the freshness window, with a text label as well
as an icon. Circles are named. The server's list of what it could not
see is shown under every answer. An empty answer says "That is what
the registry holds, not proof that none does"; a service that is not
registered in that environment of the tenant, another tenant's
included, says nothing can be said about it; an unreachable server
says to treat it as unknown. The earlier answer is taken off the page
before a new question is sent, and a late answer to an older question
is dropped. Limits: the page does not list a tenant's services to
choose from, does not set the depth or node limits (the route's
defaults apply), and draws no picture. Checked by
`tests/api/ui-assets.test.ts` and by hand in a browser at 1280 and 390
wide with two synthetic tenants: each saw its own services, and the
other tenant's service was not found.

## The reach route's query is one schema

`environment`, `direction`, `maxDepth` and `maxNodes` of `GET
/tenant/graph/services/:service/reach` are read by one schema
(`ReachQuerySchema` in `src/api/routes.ts`) that the route names, so
the generated reference describes them from the same object the
handler uses. Nothing it accepts or refuses changed: the refusals were
pinned word for word first, in the order environment, direction, a
limit that is not a number, a limit out of range
(`tests/api/tenant-graph-route.test.ts`). Two things the reference
cannot show are kept as they were and are pinned: a parameter the
route does not name is ignored, and a direction given more than once
is read as the default (what relies on the service) and not refused.

## One schema for the environment of three reads

`GET /tenant/graph/ownership`, `/tenant/graph/observations` and
`/tenant/graph/governance` each read an optional `environment`
(development, staging or production) by hand, in three copies. They
now share `GraphEnvironmentQuerySchema`, and the governance read's
`maxReleases` is in `GovernanceQuerySchema`, which extends it; each
route names its schema, so the generated reference describes them.
Nothing they accept or refuse changed: an empty, doubled, capitalised
or unknown environment gets the same words as before, the environment
is judged before the limit, no environment still means every
environment and is not echoed, and a parameter a route does not name
is ignored (`tests/api/tenant-graph-route.test.ts`, pinned before the
change).
