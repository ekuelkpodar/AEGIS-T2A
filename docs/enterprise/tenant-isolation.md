# Tenant isolation: what is scoped and what is not

Status: **not complete. Do not describe AEGIS as isolating tenants yet.**
This page lists every API route group and every store, says whether it is
limited to the caller's tenant, and names the test that shows it. It is
updated whenever a path changes.

## The rule

The tenant is the registry tenant of the signed-in caller. It is never read
from a request field: a field that names a different tenant is refused.
Another tenant's record gets the same answer as a record that does not exist.

An installation that has never used the tenant registry is a single-tenant
installation and behaves as it did before. Once the registry holds anyone, a
caller it does not know is refused (`403 unknown_principal`) on every scoped
route (`src/api/tenancy.ts`).

## Scoped, with a two-tenant test

| Routes | How the tenant is decided | Test |
|---|---|---|
| `/operations/*`, `/approvals/inbox`, evidence export | The operation's own tenant column | `tests/api/release-routes.test.ts`, "gives another tenant the same 404 for every route"; `tests/release/*.test.ts` |
| `/tenant/*` (registry, proposals, agent credentials) | The caller's registry tenant | `tests/api/release-routes.test.ts`, "tenant registry API"; `tests/release/registry*.test.ts` |
| `/delegations*` | The grant's tenant column | `tests/release/delegation.test.ts`; `tests/api/release-routes.test.ts` |
| `/compliance/ropa*` | The record's tenant column; a named tenant must be the caller's | `tests/api/release-routes.test.ts`, "records of processing are kept per tenant" |
| `/intents*`, `/plans*`, `/simulations/*`, `/workflows*` | An intent carries its tenant, written when it is made (migration 16), and so do plans and workflows (migration 18, taken from their intent); a simulation belongs to its plan's tenant, and a governed release's plan to the release's. An intent from before that column belongs to the tenant of the user who made it. Unknown ownership is visible to nobody | `tests/api/release-routes.test.ts`, "intents, plans, simulations and workflows are visible only to the tenant" |
| `/audit/events` | Each event carries its tenant, written and signed when it is recorded: that of its intent, or else of its actor. Events from before that column are matched by actor or by the user who made their intent. System events tied to neither are shown to no tenant. The ledger's own query takes the tenant, so this holds below the API too | same test |
| `/audit/verify` | The ledger is one chain for the installation. A tenant is told whether the whole chain holds, how many of its own events are in it, and which of its own events sit at a break; breaks elsewhere are counted, not described | same test |
| `/settings*`, `/feature-flags`, `/cloud/*`, `/channels/*`, `/build*`, `/metrics`, `/health/identity` | Installation-wide, so not for any tenant: once the registry is in use only the principals named in `AEGIS_HOST_OPERATORS` reach them (with an `admin` token). A tenant's administrator gets `403 installation_operator_required`. Being a host operator gives no access to any tenant's data | `tests/api/release-routes.test.ts`, "installation settings are for the installation's operators" |
| Role checks on every older route | The token must give the role and, once the registry is in use, so must the registry; a caller the registry does not know reaches nothing, shared reference data included | `tests/api/release-routes.test.ts`, "a role must be given by the registry as well as the token" |
| Release counters | `aegis_release_events_by_tenant_total{tenant,event}` beside the installation totals, for the installation's operators. A tenant reads its own figures from `GET /operations/outcomes` | `tests/release/tenant-below-api.test.ts` |
| Policy data published to OPA | One document per tenant, `data.aegis_registry.tenants[<tenant>]`; a decision reads only the caller's | `tests/release/registry-policy-opa.test.ts` |

## Not scoped

| Path | What a caller from one tenant can see or do | What it needs |
|---|---|---|
| The older audit export (`AuditLedger.export`, and the queryable audit index in `src/audit/queryable-audit-index.ts` with `exportForCompliance`) | The ledger's export filters by tenant only when its caller passes one; the index has no tenant at all. Reviewed: no API route, command or job calls either, so nothing crosses tenants today. `tests/core/unscoped-stores.test.ts` fails when something outside `src/audit` starts to. Tenants read their events through `GET /audit/events` and release evidence through the governed export, both scoped above. The `aegis audit` command reads the ledger directly on the machine, for whoever has the database file | A tenant argument, required, before either gets a caller |
| The Temporal workflow engine | Workflow ids carry no tenant, and the workflow tests have not been run with Temporal switched on. Blocked here on 2026-12-28: no Temporal server can be started in this environment (`which temporal` finds nothing, and `@temporalio/testing`, which provides a test server, is not a dependency; adding it needs the owner's approval and a download). The Temporal workflow code was not changed without a way to run it | A run of the workflow tests against Temporal, the tenant in the workflow id, and a held step that waits instead of failing |
| Knowledge, memory and ontology stores (`src/knowledge`, `src/memory`, `src/ontology`) | No tenant column. Reviewed: no API route, command, job or model prompt reads or writes them; only two pure text helpers (`knowledge/tokenize`, `knowledge/vector`) are used elsewhere. So nothing crosses tenants today, and `tests/core/unscoped-stores.test.ts` fails if anything outside those folders starts using a store | A tenant column before any of them is given a caller |

## The governance proxy: installation operators only

`src/governance/server.ts` is a separate process the main application does
not start. It keeps tokens, approvals, audit events, budgets and rate limits
for every tenant in one process, in memory, and has no tenant registry. Until
this change all 30 of its routes answered a caller with no credentials: such
a caller could issue itself a `system_admin` agent token for any tenant, read
any tenant's audit events and budgets by naming the tenant in the query, and
record approval votes under any name and role given in the request body.

It is not made tenant-scoped. It is closed instead
(`src/governance/api/access.ts`, `tests/governance/proxy-access.test.ts`):

| Routes | Who reaches them |
|---|---|
| The 23 management routes (token issue, revoke and listing; policy listing and reload; approvals and votes; audit events and export; budgets; rate limits; statistics) | A bearer token verified as the main application verifies one, with the `admin` role, for a principal named in `AEGIS_HOST_OPERATORS`. A tenant's own administrator is refused. With no operators named, nobody passes |
| `POST /evaluate` | An agent, by the agent token in its Authorization header; the tenant is the one in that verified token |
| `POST /tokens/validate`, `POST /tokens/refresh` | Whoever holds the token presented; they act on that token only |
| `GET /health`, `GET /ready`, `GET /.well-known/jwks.json` | Anyone |
| `POST /approvals/webhook/slack` | Nobody: it answers 403. It used to record a vote for whoever the body named, and this process cannot verify that Slack sent a callback |

A route added later is closed unless it is put on the open list. A vote is
recorded under the verified operator; a name or role in the body is refused.

What this does not give: a tenant cannot manage or read its own data in the
proxy at all, an installation operator sees every tenant's, the state is
lost when the process stops, and CORS is open to any origin. The compose
file for it was not run here. The plan of record (PLAN.md, D1) is still to
merge it into the main application, where the rules on this page apply.

## Reached only by id, through a scoped record

`simulations`, `step_executions`, `ephemeral_credentials`, `approvals`
(workflow approvals, read by workflow id) and the unused `idempotency_keys` table have no tenant column. Each row
hangs off one plan or workflow, which carries its tenant and is checked at
the API. They are safe only while nothing lists them: every query on them is
by the id of one row or one workflow, apart from an expiry clean-up and four
installation-wide counts that nothing calls. `tests/core/unscoped-stores.test.ts`
pins that list of queries and fails when one is added.

## Shared by design

Reference data that is the same for every tenant: `/health`,
`/compliance/controls`, `/compliance/gaps`, `/compliance/dpia/templates*`,
`/policy/rules`, `/registry/adapters*`, `/integrations/*`. Once the registry
is in use they need a registered caller with the right role. Not checked in
this pass: whether any of these can be changed through a route a tenant
administrator can reach.

## Limits of what is scoped

- An intent made before the registry was in use, by a user who was never
  registered, is visible to nobody once the registry is in use. Audit events
  from before migration 16 carry no tenant: they appear in a tenant's event
  list by the older matching but are not in its count from `/audit/verify`.
- The audit table refuses an update or a delete (migration 33). That
  protects against this program and its mistakes. Someone who can write to
  the database file can remove the protection; verification then shows a
  changed event and one removed from the middle, and does not show events
  removed from the end. A signed checkpoint kept outside the database does:
  `aegis audit --checkpoint` prints one, and `aegis audit --against <file>`
  checks the ledger against it; `GET /audit/checkpoint` and
  `POST /audit/checkpoint/check` do the same for the installation's
  operators and refuse a tenant's administrator, since a checkpoint counts
  every tenant's events. With `AEGIS_AUDIT_CHECKPOINT_DIR` set, the API
  server keeps a checkpoint in that directory when it starts and then every
  `AEGIS_AUDIT_CHECKPOINT_INTERVAL_MINUTES` (60 unless set), whenever the
  ledger has grown; a file is named by the number of events it covers and
  is never written over. Each round first checks the ledger against the
  newest kept checkpoint. If the ledger no longer holds what that covers,
  the round logs it, sets `aegis_audit_checkpoint_ledger_holds` to 0 on the
  metrics page, and keeps no new checkpoint: one taken of a shortened
  ledger would later vouch for it. The directory is only as independent as
  where it is put: on the same disk as the database it guards against a
  mistake, not against someone who can write both, who could also remove
  the newest files there. A mount this process can add to and not change
  is what makes it independent; nothing here sets one up, and nothing
  sends a checkpoint anywhere. With no directory set, none are kept.
  Beside the checkpoints the server writes the installation's public
  signing keys (`verification-keys-<hash>.json`; never a private key).
  `aegis audit --verify-checkpoints <dir>` checks such a directory with
  public keys alone: it opens no database and no key store, so it runs on
  another machine. It says whether each checkpoint is as it was signed, by
  which key, and whether they are in order with no two that disagree, and
  exits 1 if not. A key's id is the hash of the key, and the check refuses
  a key whose id is not. It does not show that the ledger still holds what
  the checkpoints cover (that is `--against`, with the ledger), and with
  keys read from the same directory it shows consistency, not who signed:
  `--trusted-keys <file>` takes the keys from somewhere else.
- `aegis audit --export <file>` writes every event, in the order written,
  with the public keys that signed them, to a new file (it does not write
  over one). The events are as stored: hashes of what a step was given and
  returned, not the values; the file holds every tenant's events, so it is
  the host operator's to make and to hand on. `aegis audit --verify-export
  <file>` checks such a file with public keys alone, in a process with no
  database or key store: every event's signature, and that the events
  form one unbroken chain from the first. A changed field shows as that
  event's signature failing; an event taken from the middle shows as a
  break at the next one. Events taken from the end do not show by
  themselves: with `--against <checkpoint>` the export is also checked
  against a kept checkpoint, and an export that is shorter than the
  checkpoint covers fails. The same caution about keys read from the file
  itself applies, and `--trusted-keys` answers it. The export is one JSON
  document built in memory; a very large ledger has not been tried.
  `GET /api/v1/audit/export` gives the same file to the installation's
  administrators and refuses a tenant's. Before it answers it writes an
  `audit_exported` event naming who took the copy and how far it went; if
  that cannot be written, it answers 503 and hands out nothing. The event
  is not in the copy it records.
- Each tenant's events carry the tenant's own count, `tenantSeq`: 1, 2,
  3, ... in the order written (migration 36,
  [ADR 0004](./adr/0004-a-sequence-number-for-each-tenants-audit-events.md)).
  It is inside what the event's signature covers, is given out under the
  ledger's write lock, and the database refuses a number a tenant already
  has. Verification of the whole ledger, and of a tenant's view of it,
  reports a gap, a repeat or a step back: a tenant is told at which of its
  own events its numbers skip, and other tenants only that something is
  wrong outside theirs. With four processes appending 1,000 events for two
  tenants at once, each tenant's 500 are numbered 1 to 500
  (`tests/audit/two-processes.test.ts`). Events of no tenant, and every
  event from before migration 36, carry no number. Rolling the
  migration back is only safe on a ledger with no numbered event, since
  older code does not put the number back when it verifies.
- `GET /api/v1/tenant/audit/export` gives a tenant's administrator or
  assessor a copy of that tenant's events only, with the public keys that
  signed them. The tenant is the caller's own, from the token; nothing in
  the request names one. Taking the copy is first written to the ledger
  as an event of that tenant (`audit_exported`), and with no such record
  nothing is handed out. `aegis audit --verify-export <file>` recognises
  such a copy and checks every signature, that every event is that
  tenant's, and that the numbers run 1, 2, 3, ... with none missing; an
  event taken from the middle shows as a skipped number. It says plainly
  what it cannot: the installation's chain cannot be followed in one
  tenant's copy, events missing from the end do not show, and events from
  before numbering cannot be shown complete. A checkpoint of the whole
  ledger is refused for a tenant's copy, so that it cannot seem to vouch
  for it. `GET /api/v1/tenant/audit/checkpoint` gives the tenant its own:
  the highest number given to one of its events, which event that is, and
  when, signed, and nothing about any other tenant. Kept by the tenant and
  given later with `--against`, it shows what the numbers alone cannot: a
  copy that stops short of the checkpoint's number has lost events from
  its end. It shows nothing about events written after it was taken.
  Where the installation keeps checkpoints (`AEGIS_AUDIT_CHECKPOINT_DIR`),
  each round that keeps one of the whole ledger also keeps one for every
  tenant whose numbers have moved, under
  `tenants/<hash of the tenant id>/tenant-checkpoint-<number>-<time>.json`
  (the tenant's id never becomes part of a path), and
  `aegis audit --verify-checkpoints <dir>` checks those as well: each
  signed, in its own tenant's directory, named for what it signs, and
  never going back. Those are kept by the installation, on the
  installation's storage: a tenant who wants a checkpoint the installation
  cannot change still has to fetch one and keep it. From the command line, with a tenant member's
  token: `aegis policy audit-export --out <file>` and
  `aegis policy audit-checkpoint --out <file>`; each writes a new file
  and refuses to write over one. A copy carries every public signing key
  of the installation, not only those that signed an event in it, so that
  a checkpoint signed with a newer key can be checked against an older
  copy, and a tenant with no events yet still gets the keys. The copy holds events stored as the tenant's; events from
  before migration 16, which carry no tenant, are not in it.
- `GET /api/v1/tenant/graph/services/<service>/reach` walks the caller's
  own tenant's service dependencies as the registry records them
  ([operational-graph.md](./operational-graph.md)). The tenant comes from
  the token; another tenant's service is not found
  (`tests/api/tenant-graph-route.test.ts`, two tenants with a service of
  the same name).
- `GET /api/v1/tenant/graph/ownership` shows the caller's own tenant's
  teams, users and agents and who owns or may act through what. The
  tenant comes from the token; a tenant named in the request is not
  read, and nothing of another tenant appears (same test file).
- `GET /api/v1/tenant/graph/governance` shows which policy revision the
  caller's own tenant's releases were decided under and which releases
  evidence which service; the other tenant's releases do not appear
  (`tests/graph/governance.test.ts`, same route test file).
- `GET /api/v1/tenant/graph/observations` lists what an outside source's
  observations hold for the caller's own tenant; the other tenant sees
  none of it, and the reach of the other tenant's service of the same
  name does not include it (`tests/api/tenant-graph-route.test.ts`,
  `tests/graph/observations.test.ts`).
- `GET /api/v1/tenant/model-calls`, `GET /api/v1/tenant/model-usage/cost`
  and `GET /api/v1/operations/outcomes/cost` each read the caller's own
  tenant only; a tenant named in the query is ignored, and an intent id
  of another tenant narrows to nothing
  (`tests/providers/model-call-ledger.test.ts`,
  `tests/release/outcome-cost.test.ts`, `tests/api/release-routes.test.ts`).
- `GET /api/v1/tenant/graph/workflows` shows the caller's own tenant's
  workflows and the tools their plans name. A workflow of another
  tenant, one stored without a tenant, and one whose plan is stored for
  another tenant are none of them shown (`tests/graph/workflows.test.ts`).
- `GET /api/v1/operations/<id>/options` sets out the options for a
  release of the caller's tenant; another tenant's operation is not
  found (`tests/api/release-routes.test.ts`).
- `GET /api/v1/tenant/compliance/evidence` gives a tenant's administrator
  or assessor, per mapped policy rule, how many of that tenant's events
  record a decision under the rule, by outcome, with the first and latest
  time. The tenant comes from the token; a tenant named in the request
  changes nothing (`tests/api/tenant-evidence.test.ts`, two tenants). It
  counts what is stored and calls nothing current, expired or met; the
  tenant's export is what shows the events are whole and signed.
- The offline verifier of an export, against the brief's list of cases
  (`tests/audit/export-cases.test.ts`, one test each, plus the tests
  named):

  | Case | What the report says |
  |---|---|
  | Changed content | The event is named, its signature "does not match"; the chain is not blamed |
  | Wrong key | A key file listing another key: every event "by an unknown key", nothing verified. A known key id on another key's material: the key is not used at all |
  | Missing records, middle | The chain breaks at the event after the gap; in a tenant's copy, a skipped number (`tenant-sequence.test.ts`) |
  | Missing records, end | Not shown by the copy alone, and the report says so; a kept checkpoint shows it, the whole ledger's or the tenant's own |
  | Reordered records | Two events swapped: every signature good, the chain broken at the swap |
  | Partial export | "Does not start at the ledger's first event" (`startsAtFirstEvent: false`), kept apart from whether its own events follow one another; never passed as the whole |
  | Legacy records | A signature that names no key is counted as `legacy`: not verified, and not "changed" |
  | Unavailable trust anchors | No usable key: said plainly, nothing verified. Keys read from the export itself: the report says whoever wrote the file could have written both |
  | Key rotation | Events and checkpoints signed with retired keys verify; with only the newest key, older events are "unknown key" (`key-rotation.test.ts`) |

  In every case but a truncated end the result is not ok. Before this
  slice a legacy signature was reported as "changed after it was written",
  which nothing could show, and the start of a partial copy as a broken
  chain.
- Legal holds (migration 37,
  [ADR 0005](./adr/0005-legal-holds-and-what-is-removed.md), which also
  lists everything this program removes today). An installation
  administrator places a hold on one tenant or on the whole installation
  (`POST /api/v1/audit/holds` with a reason and, optionally, `tenantId`;
  `GET /api/v1/audit/holds`; `POST /api/v1/audit/holds/<id>/release`;
  from the command line `aegis legal-hold list`, `place --reason <text>
  [--tenant <id>]` and `release <hold id>`, as a client of the API).
  Placing and releasing are audit events written first, without the
  reason's text; a hold is never deleted. While one is in force the two
  purges that exist pass over what it covers: delivered workflow outbox
  rows, and expired plan payloads. A tenant's administrator can neither
  place nor release one, and is not shown holds. Not decided, and so not
  built: how long each kind of record is kept (nothing else is removed
  today), backups and restoring from them. A hold stops this program's
  removals, not someone with the database file.
- What to copy and what to check after a restore is in
  [recovery.md](./recovery.md). Ledger verification now tells an event
  signed with a key the key store does not hold ("cannot be checked")
  from one changed after it was written; before, a database restored
  without its key store had every event reported as changed.
- Rotating the signing key (`aegis keys rotate`) does not unsettle what was
  signed before. Each signature names its key by id, and a retired key's
  public half stays in the key store. With the key rotated twice in the
  middle of a ledger, once to the other algorithm
  (`tests/audit/key-rotation.test.ts`): the ledger verifies as a whole,
  also after the key store is opened again from disk; a checkpoint signed
  with a key since retired still holds; the kept-checkpoint directory gets
  a key file for each set of keys and verifies offline; an export carries
  all three public keys and verifies offline; and a reader given only the
  newest key is told the older events were signed by an unknown key, which
  is different from being told they were changed.
- The event list is newest first by time; events of the same millisecond
  follow newest-written first, so paging neither repeats nor drops one.
- The same holds for a tenant's registry events and a release's timeline:
  the next sequence number is read and the record written under the write
  lock, so two processes recording at once each get their own number.
- Several processes may write audit events to one database: each event's
  predecessor is read under the write lock, so they build one chain. A
  writer waits up to the database's busy timeout (5 seconds, the driver's
  default) for the lock; an event that cannot be written in that time is an
  error to its caller, as any failed audit write is.
- The chain is checked in the order its events were written, not by their
  timestamps, so a clock that steps back does not make it look broken.
  Listing events (`/audit/events`) is still by timestamp.
- `/audit/verify?from=<event id>&to=<event id>` checks the part of the chain
  between two events, both included. A tenant may name only its own events;
  another tenant's event reads as not found. For a part that does not start
  at the first event the answer says `entryLinkChecked: false`: the part
  holds together, and says nothing about what came before it.
- `/audit/verify` checks the chain links and each event's signature over
  its stored fields. A tenant is told of its own altered events by id and
  of others only by count.
- The scoping is in the API layer. Code that calls the stores directly (the
  command line on the host, background jobs) is not limited by it.
- Tested with SQLite, one process, two synthetic tenants. Not tested under
  load or against a shared cache, because there is none yet.
