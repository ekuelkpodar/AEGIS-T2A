# Governed release (Enterprise M1)

One workflow, end to end: *deploy the already approved artifact for
`billing-api` to staging, verify that the expected release is healthy, and
recover the prior release if verification fails.*

**Maturity: local integration tested.** The provider is a release-service
fixture on loopback (`src/fixtures/release-service/`). It makes real HTTP
calls and real state changes in that fixture. It has not run against a sandbox
or a production deployment system, and nothing here is evidence that it would
work there. The feature is off by default.

Nothing in this document is a claim of certification or of compliance with any
framework.

## Run it

```bash
npm ci
# needs an OPA binary on PATH, or AEGIS_OPA_BIN=/path/to/opa
npm run demo:governed-release                       # healthy path, scripted review
npm run demo:governed-release -- --scenario all     # all six acceptance scenarios
npm run demo:governed-release -- --interactive      # you decide as the reviewer
npm run demo:governed-release -- --scenario all --out ./demo-out   # also save report + evidence
```

The command starts OPA, the fixture and the real app on loopback (the app
with `AEGIS_LISTEN_HOST=127.0.0.1`; without that setting it listens on every
interface of the machine), seeds two
synthetic people (`riley.requester`, `sam.reviewer`), an agent and a target,
drives the release over the HTTP API as those two identities, checks the
fixture's own state and write counts, verifies the evidence offline, then
stops what it started and deletes its temporary files. Told to end while it
runs (Ctrl-C or SIGTERM), it does the same, exits 130 or 143 and says that
this is not a result; a kill that cannot be caught (SIGKILL) leaves its
children, which then have to be stopped by hand. In scripted mode the
review is given by the separate reviewer identity through the same decision
route a person uses; there is no auto-approval path.

Saved output of one run: [`samples/governed-release/`](./samples/governed-release/)
(`console-output.txt`, `report.json`, one evidence package per scenario).

| Scenario | Final state | Provider changes applied | Provider ends on |
|---|---|---|---|
| healthy | `verified` | 1 | 1.5.0, healthy |
| denied (agent lacks the deploy scope; real policy) | `denied` | 0 | 1.4.2 |
| expired (approval older than its 1 s lifetime) | `denied` / `approval_expired` | 0 | 1.4.2 |
| self-review (requester tries to approve) | stays `pending_review` | 0 | 1.4.2 |
| timeout-after-accept | `verified`, receipt learned by reconciliation | 1 (one write request, no retry) | 1.5.0, healthy |
| failed-health | `recovered` | 2 (deploy, then restore) | 1.4.2, healthy |

## Architecture

```
                 token (sub, roles)
 requester ──┐                         ┌────────────────────────────────────────────┐
 reviewer  ──┼──► /api/v1 (auth, roles)│ GovernedReleaseService  src/release/        │
 CLI / UI  ──┘        │                │                                            │
                      └───────────────►│ 1 resolve principal, agent, target (registry)
                                       │ 2 typed plan + canonical digest            │
        ┌──────────┐  policy input     │ 3 policy + simulation (reads only)         │
        │ OPA      │◄──────────────────│ 4 approval bound to the plan               │
        │ aegis.   │  decision + rev   │ 5 pre-dispatch recheck                     │
        │ release  │──────────────────►│ 6 durable intent ─► one write ─► verify    │
        └──────────┘                   │ 7 reconcile / restore / escalate           │
                                       │ 8 evidence export                          │
                                       └──────┬───────────────────────┬─────────────┘
                                              │ SQLite (migration 9)  │ HTTP, bearer credential
                                              ▼                       ▼
                            governed_principals, release_targets   HttpReleaseServiceAdapter
                            governed_operations, operation_approvals   (loopback only)
                            operation_attempts, operation_events        │
                            (append-only, hash-linked, signed)          ▼
                                                              release-service fixture
```

### Data flow and trust boundaries

| Boundary | What crosses it | What is trusted |
|---|---|---|
| Caller → API | Bearer token; a strict request body | Only the verified token's subject and roles. Tenant, requester and reviewer are never read from the body; an unknown field is a 400. |
| API → registry (`governed_principals`, `release_targets`) | Lookups by subject | Tenant, status, agent scopes and who may act through an agent come from here. An unregistered subject has no tenant and can do nothing. |
| Service → OPA | The request carries ids only. The policy looks up status, scopes, delegation, tenant and allowlist in the tenant registry the service publishes as data, and refuses unless it holds exactly the snapshot the service read ([ADR 0001](./adr/0001-registry-facts-as-policy-data.md)) | A missing or failed decision, or a snapshot that cannot be published, is a refusal (`policy_unavailable`); nothing is planned or sent. Forged request fields are ignored. |
| Service → provider | One idempotent write per logical operation, keyed `aegis-<operationId>-deploy` / `-restore` | The provider's answer is not trusted as success: the release is read back and compared. A timeout or 5xx is an *unknown* outcome, not a failure. |
| Service → evidence | Events written in the same transaction as each state change | The intent to write is stored before the adapter is called. If it cannot be stored, nothing is sent. |
| Evidence → reviewer | A redacted JSON package | Keys inside the package are not a trust anchor; the verifier needs keys obtained separately. |

Secrets: the provider credential lives in server configuration
(`RELEASE_SERVICE_TOKEN`) and is passed to the adapter as a function. It is
never written to a plan, an event, a log line, an error message or an
export. Free text from people (notes, reasons) is passed through a redactor
before it is stored.

### States

`pending_review → approved → running → verifying → verified`

Other endings: `denied` (policy, reviewer, expiry, or a change found at the
pre-dispatch recheck), `simulated` (never executable), `failed` (the provider
refused, or the release is unhealthy and restore was not authorized),
`recovered` (unhealthy; the previous release was restored and read back
healthy), `manual_review` (a conflict or an unverifiable restore; AEGIS will
not write again). `uncertain` and `reconciling` are visible, non-terminal
states for a write whose outcome is not known. Each operation's outcome is
counted once (`outcome_counted`), and `recovered` and `failed` are counted
separately from `verified`. Simulations are never counted as outcomes.

## API

All routes are under `/api/v1` and need a bearer token. With
`GOVERNED_RELEASE_ENABLED` unset they answer `503 capability_unavailable`.

| Route | Role | Purpose |
|---|---|---|
| `POST /operations/releases` | operator | Resolve, plan, evaluate policy, simulate. `201` new, `200` same idempotency key and request. |
| `GET /operations?state=a,b&limit=n` | operator, approver, assessor | The caller's tenant only. |
| `GET /operations/outcomes` | same | Counts by state; verified, recovered, failed, unknown. |
| `GET /operations/:id` | same | Plan, digest, diff, policy, simulation, approval, receipt, verification, recovery, next steps. |
| `GET /approvals/inbox` | approver | Pending plans the caller did not request. |
| `POST /operations/:id/decision` | approver | `{decision, planDigest, reason?}`. One decision per operation. |
| `POST /operations/:id/execute` | operator (the requester) | Recheck, write once, verify, recover. Safe to repeat. |
| `POST /operations/:id/reconcile` | operator | Ask the provider what happened to an unknown outcome. |
| `GET /operations/:id/evidence` | operator, approver, assessor | The redacted evidence package. |

```bash
# Request (as the requester)
curl -sS -X POST "$AEGIS/api/v1/operations/releases" \
  -H "authorization: Bearer $REQUESTER_TOKEN" -H 'content-type: application/json' \
  -d '{"service":"billing-api","environment":"staging",
       "artifact":{"version":"1.5.0","digest":"sha256:<64 hex>"},
       "agentId":"release-agent","idempotencyKey":"rel-billing-1.5.0-01"}'
# -> 201 {"created":true,"operation":{"operationId":"op_...","state":"pending_review","planDigest":"sha256:...","diff":[...]}}

# Decide (as a different person, with the approver role)
curl -sS -X POST "$AEGIS/api/v1/operations/$OP/decision" \
  -H "authorization: Bearer $REVIEWER_TOKEN" -H 'content-type: application/json' \
  -d '{"decision":"approved","planDigest":"sha256:...","reason":"Reviewed the diff"}'

# Execute (as the requester), then export evidence
curl -sS -X POST "$AEGIS/api/v1/operations/$OP/execute" -H "authorization: Bearer $REQUESTER_TOKEN" \
  -H 'content-type: application/json' -d '{}'
curl -sS "$AEGIS/api/v1/operations/$OP/evidence" -H "authorization: Bearer $REVIEWER_TOKEN"
```

Error answers are `{error, code, requestId}`. Codes a caller should handle:

| Code | HTTP | Meaning | What to do |
|---|---|---|---|
| `unknown_target`, `ambiguous_target`, `unknown_agent` | 404 / 409 | Not in your tenant, or in more than one project | Name the project; check the registry |
| `idempotency_conflict` | 409 | The key was used for a different request | Use a new key |
| `self_review` | 403 | The reviewer is the requester | Someone else decides |
| `digest_mismatch`, `already_decided` | 409 | The decision names another plan, or one exists | Re-read the plan |
| `approval_required`, `simulation_only` | 409 | Not approved, or a simulation | — |
| `policy_unavailable`, `provider_unavailable`, `evidence_unavailable` | 503 | Nothing was sent; the operation keeps its state | Retry later |
| `not_found` | 404 | No such operation in your tenant (identical for other tenants' ids) | — |

The legacy `POST /plans/:planId/execute` answers `409 governed_plan` for a
plan that belongs to a governed release.

## CLI and console

```bash
export AEGIS_TOKEN=...            # never a flag; never printed
export AEGIS_API_URL=http://127.0.0.1:3000
npm run cli -- release request --service billing-api --environment staging \
  --artifact-version 1.5.0 --artifact-digest sha256:<64 hex> \
  --agent release-agent --idempotency-key rel-billing-1.5.0-01
npm run cli -- release inbox
npm run cli -- release approve <operationId> --digest sha256:<plan digest> --reason "..."
npm run cli -- release execute <operationId>
npm run cli -- release list --state uncertain,manual_review
npm run cli -- release reconcile <operationId>
npm run cli -- release evidence <operationId> --out evidence.json
```

The evidence package also carries the tenant's registry records up to the
time of export, from the first one: who was registered, with which roles,
scopes and delegations, every change, who made it, and (for changes that need
two administrators) who confirmed it. The verifier checks them like the
timeline: each record against its hash, the sequence from the first record,
one tenant only, and each signature against the trusted keys. `release
verify-evidence` prints how many it checked. A principal or target seeded
before the tenant was created through the registry, as in the demonstration,
has no registration record there.

The CLI is a client of the API and holds no authority of its own. The web
console is at `/releases.html` (linked as *Releases* in the sidebar):
it shares the main console's sidebar and palette. The operations list has
outcome tiles, state filters with counts and a search box; release detail
shows five progress steps (requested, planned and simulated, review, sent to
provider, verified), a now/after table of what changes, the simulation,
review, result and a signed timeline; the approval inbox shows each plan with
its expiry. A release that is still running refreshes itself every three
seconds. Icons come from the bundled Font Awesome files; nothing is loaded
from another origin.

### Policy decisions page

`/policy.html` lists, for the caller's tenant, the policy decision
stored on each release operation when it was requested: outcome, rule
id, other rule ids that matched, reason, policy id and revision, the
time, and the operation's present state with its reason code. It makes
one read, `GET /api/v1/operations?limit=200` (operator, approver or
assessor; the tenant comes from the caller's registration), and no
write. The four counts are of the listed rows, and the page says so
when the list is at its limit of 200. A filter narrows the rows to one
outcome. A request that policy did not deny but that ended denied is
marked as refused later, by a reviewer or a check. Limits: only the
request-time decision is shown, since the decisions made again before
dispatch and before a restore are in the operation's signed events;
only release requests are covered, not model calls or older routes;
older requests than the newest 200 are not reachable from the page.
Checked by `tests/api/ui-assets.test.ts` and by hand in a browser at
1280 and 390 wide with two synthetic tenants, each seeing only its own
requests; the page made no request other than reads of this server.

## Evidence verification

```bash
# On the issuing system, once, kept by the reviewer:
AEGIS_KEK=... npm run cli -- keys export --out trusted-keys.json
# Anywhere, offline:
npm run cli -- release verify-evidence evidence.json --keys trusted-keys.json
```

The verifier reports three things separately:

- **Integrity**: each record matches its hash, records link in sequence, the
  plan matches its digest, the approval is for this plan and not by the
  requester, and a provider write is preceded by an intent and an approval.
- **Signatures**: every record and the approval verify against the keys *you*
  supplied. Without `--keys` the result is "not verified".
- **Completeness**: `not established`. Nothing outside the package fixes its
  last record, so removal of the newest records together with a rewritten
  count is not detectable. Signed checkpoints are PLAN WS1 E1/E2.

A package contains public keys only.

## Operator runbook

Enable (non-production; the only adapter accepts `http` on loopback):

| Variable | Default | Meaning |
|---|---|---|
| `GOVERNED_RELEASE_ENABLED` | `false` | Turns the routes on |
| `RELEASE_SERVICE_URL` | — | Bare origin of the release service |
| `RELEASE_SERVICE_TOKEN` | — | Its bearer credential |
| `RELEASE_APPROVAL_TTL_SECONDS` | `900` | Lifetime of an approval |
| `RELEASE_WRITE_TIMEOUT_MS` | `5000` | After this a write's outcome is *unknown* |
| `RELEASE_VERIFY_WINDOW_MS` | `5000` | How long to wait for the expected healthy version |

### Tenant registry

Principals, agents and release targets are managed per tenant. Creating a
tenant and its first administrator is a host operation on the machine that
holds the database; everything after that goes through the API as an
administrator of that tenant (token `admin` role **and** an active
registration in the tenant). Each change writes a hash-linked, signed
registry event in the same transaction.

`GET /api/v1/tenant/agents` is the tenant's agent inventory, for its
administrators: every registered agent with its owner, scopes, who may
act through it, its record (purpose, accountable team, approved models,
data classes, autonomy ceiling, budget, lifecycle, who approved it and
when, review dates), a count of its credentials by whether they could
still be used (no credential or digest is returned), and two things
worked out from the stored rows. `standingProblem` is why the agent may
not take part in a release now, from the same check a release request
gets, or null. `gaps` names what is not recorded or is due: `no_owner`,
`owner_not_in_tenant`, `owner_suspended`, `owner_retired`, `no_record`,
`purpose_not_stated`, `accountable_team_not_stated`, `not_approved`,
`not_activated`, `review_date_not_set`, `review_overdue`. It is a read
and writes nothing. It lists agents registered here; an agent that runs
somewhere and was never registered is not in it, and it says nothing of
what an agent has done. Tests: `tests/release/agent-inventory.test.ts`
and `tests/api/release-routes.test.ts`.

The console page `/agents.html` shows that answer and makes no other
request: three counts, one card per agent with its standing as a text
label and the server's reason, each gap in words, and the record's
fields with "not stated", "not set" or "none recorded" where a value is
absent. A gap the page has no words for is shown as the server named
it. A filter shows only agents with a gap. Nothing is worked out in the
browser, the clock included. It has states for no agents, not an
administrator, not registered and server unreachable. Checked by
`tests/api/ui-assets.test.ts` and by hand in a browser at 1280 and 390
wide with two synthetic tenants, each seeing only its own agents; the
page made no request other than reads of this server.

```bash
# Host, once per tenant
npm run cli -- tenant bootstrap --tenant northwind --name "Northwind" \
  --admin ada.admin --admin-name "Ada Admin"
npm run cli -- tenant suspend-tenant northwind --reason "emergency stop"   # blocks everything for the tenant

# Administrator, through the API (AEGIS_TOKEN with the admin role)
curl -sS -X POST "$AEGIS/api/v1/tenant/users" -H "authorization: Bearer $ADMIN_TOKEN" \
  -H 'content-type: application/json' -d '{"principalId":"rita.requester","displayName":"Rita","roles":["operator"]}'
curl -sS -X PUT "$AEGIS/api/v1/tenant/agents" -H "authorization: Bearer $ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"principalId":"deploy-bot","displayName":"Deploy bot","ownerId":"rita.requester",
       "scopes":["release:deploy:billing-api:staging"],"delegators":["rita.requester"]}'
npm run cli -- tenant suspend deploy-bot --reason "unexpected activity"
npm run cli -- tenant set-roles rita.requester --roles operator,approver --reason "now also reviews"
npm run cli -- tenant principals

# Host: set roles directly, for example to restore an administrator
npm run cli -- tenant host-set-roles ada.admin --tenant northwind --roles admin --reason "restore access"
```

**Roles.** A user's roles (`operator`, `approver`, `assessor`, `admin`) are
held in the registry. A role counts only when the verified token carries it
**and** the registry grants it; `admin` stands for every role on either side.
Removing a role in the registry therefore takes effect on the next call,
whatever a token issued earlier still says: the requester can no longer
request or dispatch, a reviewer can no longer decide, and a release approved
by someone who has since lost the approver role is stopped before any write
(`role_missing`). The policy also denies a deploy or restore whose requester
is not an operator in the published registry. A user with no roles can still
read their tenant's operations. A new user has no roles unless they are given
at registration; the first administrator has `admin`. After upgrading an
existing database, users have no roles until they are set (pre-1.0 data is
not migrated).

Suspending an agent, removing a delegation, removing an artifact from a
target's allowlist or suspending the tenant stops a release that was already
approved: the pre-dispatch recheck reads the registry again and nothing is
sent. An administrator cannot suspend themselves, and cannot see or change
another tenant (the answer for another tenant's id is the same 404 as for an
id that does not exist). An administrator cannot change their own roles.

**Retirement.** `tenant retire <id>` ends a principal for good: it stays
suspended, cannot be reactivated or given roles, and its id is never
registered again. An agent is retired at once.

**Two administrators.** Two changes take effect only when a second
administrator confirms them: taking the `admin` role away from a user, and
retiring a user. The first administrator's call returns `202` with a
proposal and changes nothing. A different administrator, who is not the
person the change is about, confirms it (`tenant confirm <proposalId>`) within
24 hours; any administrator except that person can reject it, and the
proposer can withdraw it. What is confirmed is exactly what was proposed: if
the user's roles changed in between, a new proposal is needed. The registry
event for the change names both administrators. A tenant with one
administrator cannot complete these changes through the API; the host command
`tenant host-set-roles` remains for that case, and is recorded as a host
action.

**Agent record and lifecycle.** Registering an agent creates its record:
purpose, accountable team, approved models, data classes, an autonomy ceiling
(`read_only`, `propose`, `act_with_approval`), an optional budget, and whether
AEGIS governs it or only lists it (`inventory_only`). A new agent is
`registered` and cannot act. It becomes `approved` when an administrator who
is not the agent's owner approves the record (which sets the next review
date: 180 days by default, at most 366), and `active` when an administrator
switches it on.

| Situation | What happens to a release through the agent |
|---|---|
| Registered or approved, not yet active | Denied, `agent_not_active` |
| Inventory only | Denied, `agent_not_governed`; it can never be approved |
| Review date passed | Denied, `agent_review_overdue`, until `tenant approve-agent` is run again |
| Ceiling `propose` | Simulation allowed; a live request is denied, `autonomy_exceeded` |
| Ceiling `read_only` | Any release request is denied, `autonomy_exceeded` |
| Request cost ceiling above the agent's budget | Denied, `over_agent_budget` |

A change that lets the agent do more than was approved (a new scope or
delegator, more models or data classes, a higher ceiling or budget, dropping
the credential requirement, or moving from inventory to governed) puts it
back to `registered`, and a release already approved through it is stopped
before any write. Narrowing never needs a new approval. The lifecycle is not
a request field. The policy also denies any agent that is not active and
governed in the published registry. Approved models and data classes are
recorded and reviewed; nothing in the release workflow enforces them yet. An
agent seeded before records were kept (as in the demonstration) has no record
and carries on as before until its first update.

```bash
npm run cli -- tenant agent deploy-bot                         # the record
npm run cli -- tenant approve-agent deploy-bot --reason "reviewed scopes and owner"
npm run cli -- tenant activate-agent deploy-bot --reason "go live"
```

**The tenant's own policy, and who may change it.** The installation's
release policy is the same for every tenant. A tenant can tighten it for
itself, never loosen it, with two settings: a release freeze (no new
deployment; recovery of a failed release still works) and a highest cost
ceiling a release may carry. Outside releases, the same policy holds one
more setting: the named operations the tenant trusts to write with a
credential without a recorded approval (see `connector-operations.md`).
Changing any of them is a separate duty:

| Duty | Role | What it may do |
|---|---|---|
| Operator | `operator` | Request and run releases; pass on delegation |
| Approver | `approver` | Approve or reject someone else's release |
| Auditor | `assessor` | Read operations, evidence, audit events and compliance views; change nothing |
| Policy author | `policy_author` | Propose a change to the tenant's policy; cannot approve one |
| Tenant administrator | `admin` | Manage the tenant's registry; approve a policy change someone else proposed |
| Installation operator | named in `AEGIS_HOST_OPERATORS` | Installation settings; no tenant's data |

```bash
npm run cli -- policy propose --freeze --reason "year-end change freeze"     # policy author
npm run cli -- policy approve <changeId>                                     # an administrator who is not the author
npm run cli -- policy show
```

A change is proposed against one version of the policy; approving one
supersedes the others made against the old version, and a proposal lapses
after 7 days. The approved policy is published to the policy engine with the
registry and is in force at the next decision, including the check before
each provider write, so a freeze stops a release that was already approved.
Who proposed and who approved are in the signed registry records and so in
every release's evidence. `admin` stands for every role, so an administrator
can also propose, but never approve their own proposal.

**Delegation grants.** An agent lists the users who may act through it. One
of them can pass that right on for a while, to another user of the tenant,
for some of the agent's scopes:

```bash
npm run cli -- delegation grant --agent deploy-bot --to omar.oncall \
  --scopes release:deploy:billing-api:staging --reason "on call this week"   # 8 hours by default, 7 days at most
npm run cli -- delegation list
npm run cli -- delegation revoke <grantId> --reason "week is over"
```

The holder of a grant can pass on part of it once more (`--parent <grantId>`;
two levels at most). A grant can never give more, or last longer, than what
its grantor holds, and cannot loop back to someone above it. Who grants is
always the signed-in caller. What a grant gives at any moment is worked out,
not stored: the agent's scopes intersected with every grant up the chain, and
nothing at all once any grant in the chain has expired or been revoked, any
grantor or holder has been suspended, or the first grantor is no longer one
of the agent's delegators. So revoking a grant ends everything made under it.
The grantor, anyone above them in the chain, or an administrator can revoke.
A release requested under a grant records the grant's id, the grant and its
revocation are in the signed registry records of the evidence package, and a
grant that ends after approval stops the release before any write
(`delegation_missing`). The policy sees, per grantee, only what a grant gives
at that moment.

**Agent credentials.** By default a release request only names its agent.
An agent registered with `"credentialRequired": true` must also prove it takes
part: every request through it carries `agentCredential`, a short-lived
credential signed by this instance and bound to that agent and tenant.

- An administrator issues one with `tenant issue-agent-credential <agent>`
  (default 60 minutes, at most 24 hours). It is shown once. AEGIS stores its
  id and validity, never the credential, and it does not appear in events,
  evidence or API answers after that.
- The CLI reads it from `AEGIS_AGENT_CREDENTIAL`, not from a flag.
- A request without it, or with one that is expired, revoked, altered, or
  issued for another agent or tenant, is refused with
  `agent_credential_invalid` (403) before anything is planned. All of those
  get the same answer.
- The `release_requested` event records which credential was used
  (`agentProofId`). Revoking it afterwards stops that release before any
  write (`agent_credential_revoked`). Expiry after the request does not; the
  approval window governs from there.
- A suspended or retired agent cannot be given a credential.

The credential shows that whoever made the request held it. It does not
identify the software that held it, and it is not tied to a workload identity
(SPIFFE); that remains future work.

```bash
npm run cli -- tenant issue-agent-credential deploy-bot --ttl-minutes 30
AEGIS_AGENT_CREDENTIAL=... npm run cli -- release request --agent deploy-bot ...
npm run cli -- tenant revoke-agent-credential deploy-bot acred_... --reason "rotated"
```

```bash
npm run cli -- tenant retire old-bot --reason "replaced"
npm run cli -- tenant set-roles bea.admin --roles operator --reason "leaving the admin group"   # prints a proposal id
npm run cli -- tenant proposals
npm run cli -- tenant confirm prop_...          # as a different administrator
npm run cli -- tenant reject prop_... --reason "not agreed"
```

The demonstration still seeds its own synthetic rows
(`src/release/synthetic.ts`).

| You see | It means | Do |
|---|---|---|
| `uncertain` / `outcome_unknown` | A write was sent and no answer was recorded | `release reconcile`. If the provider has the operation it is verified; if not, the operation returns to `approved` and can be run again through every check. |
| `uncertain` / `verification_unavailable` | The provider accepted; the release could not be read back | `release reconcile` when the provider is reachable |
| `manual_review` / `concurrent_change` | Someone else released after this deploy | Inspect the service. AEGIS will not write again for this operation. |
| `manual_review` / `recovery_unverified`, `recovery_outcome_unknown` | A restore was sent but not confirmed healthy | Inspect the service and its health |
| `denied` / `target_changed`, `policy_changed`, `approval_expired`, `adapter_changed` | Something material changed after review | Request a new plan |
| `failed` / `unhealthy_recovery_not_authorized` | The new release is unhealthy and is still running | Decide by hand; request a new release of the previous artifact if wanted |

Migration 9 (`governed_release`) is additive. Rollback: stop the app, then
drop triggers `operation_events_no_update`, `operation_events_no_delete`,
`operation_approvals_no_update`, `operation_approvals_no_delete`, drop tables
`operation_events`, `operation_attempts`, `operation_approvals`,
`governed_operations`, `release_targets`, `governed_principals`, and delete
the `schema_version` row for version 9. Rows mirrored into `intents` and
`plans` for governed operations can be left in place.

## The source commit of an artifact

A tenant administrator may record, on an allowlisted artifact of a target,
the source commit it was built from: an optional `commit` beside `version`
and `digest`, a full 40-character lower-case commit id. The registry
records the change in its event, with what was there before.

When the registry records one, the release plan carries it as
`sourceCommit`, the reviewer's summary shows it, and it is part of the
plan digest the reviewer approves (and so of the evidence bundle, which
holds the plan). It is taken from the registry when the plan is built; a
request that tries to supply one is refused. If the commit recorded for
the artifact is changed, removed or added after the plan was built, the
release stops before anything is sent (`target_changed`). A plan for an
artifact with no recorded commit is exactly as before. The offline verifier
reports an exported package whose plan has another commit, or none, as not
matching the approved plan digest (`tests/release/evidence.test.ts`).

Limits: the commit is what an administrator typed; nothing checks that the
artifact was in fact built from it. It is not sent to the provider and not
given to policy. It is compared with a deployment read from the source
host only when the release request names one (below).

## Comparing a deployment with the source commit

`src/release/deployment-check.ts` compares a deployment, as a source host
reports it, with the plan's `sourceCommit`. Given the bodies of the two
GitHub reads ([connector-operations.md](./connector-operations.md)) it
answers `matches` or `differs`, with both commits, the deployment id, its
environment and the newest status by the status's own timestamp; or
`not_checked` with a reason (`no_source_commit`, `deployment_unreadable`,
`wrong_deployment`, `statuses_unreadable`). The answers are untrusted: an
answer that cannot be read, or that is about another deployment than the
one asked for, is never a match, and nothing free-form from them (a
description, a URL, a login, a state outside GitHub's documented list) is
copied into the result.

### A deployment named in the release request

A release request may carry an optional `deploymentId`, a positive whole
number (`aegis release request --deployment-id <number>`): a deployment on
the target's source host that the requester says belongs to this release.
It is a claim to be checked and gives no authority. It is kept in the plan
as given, so the reviewer sees it, with what will be done with it, and it
is under the plan digest; it is part of what makes two requests with one
idempotency key the same request. A request without it builds exactly the
plan it built before.

When the release has been verified as running and healthy, and before the
operation is marked `verified`, the release service compares:

| The plan has | What happens | Recorded |
|---|---|---|
| no `deploymentId` | nothing is read | nothing |
| a `deploymentId`, and the registry records no commit for the artifact or no repository for the target | nothing is read | `not_checked` (`no_source_commit`, `no_source_repository`) |
| all three, and the installation has no reader | nothing is read | `not_checked` (`reader_not_configured`) |
| all three, and a read is refused or fails | | `not_checked` (`read_refused`, `read_failed`) with a stable code, never text from the source host |
| all three, and the two answers cannot be used | | `not_checked` (`deployment_unreadable`, `statuses_unreadable`, `wrong_deployment`) |
| all three, and the deployment deployed the recorded commit | the operation is `verified` | `matches` |
| all three, and it deployed another commit | the operation goes to `manual_review` with reason `deployment_differs`; the release is left in place and nothing is restored | `differs` |

The result is a signed record of the operation (`deployment_checked`,
after `verification_passed`) and is shown as `deploymentCheck` on the
operation. `not_checked` never counts as a match and does not stop the
release: the release itself was verified, and the record says the
comparison was not made and why. The commit and the repository compared
with are the registry's, as the approved plan holds them; only the
deployment id comes from the requester. A release that is not healthy is
recovered as before and no deployment is read. No database lock is held
while the reads are made; if the process stops between the reads and the
record, reconciling the operation makes the reads again.

**How the two reads are made** (`src/release/deployment-read.ts`). The
reader is told which operation and nothing else. At that moment, from
stored state, the operation must be the tenant's, live, being verified,
and approved for the plan digest it has; the repository is the registry's,
as the approved plan holds it, and the deployment id is the plan's. The
reads are the two operations an installation declares as
`github.get_deployment` and `github.list_deployment_statuses`
([connector-operations.md](./connector-operations.md)). Each goes through
a second, read-only door of the step gate (`authorizedDeclaredRead`):
the adapter must be a declared operation whose effect is `read`, the
tenant must be active, and `aegis.step` is asked with the operation's
declaration and the tenant's own list of enabled operations and reviewed
digests, exactly as for a plan step; its obligations are met the same way.
So a tenant that has not enabled the two reads, or enabled an earlier
declaration of them, gets `not_checked` (`read_refused`, `policy_denied`)
and nothing is sent. A read that fails is recorded with a stable code or
the HTTP status the source host answered (`http_status_404`), never with
its text. This door cannot write: a declared write, a generic adapter and
the release adapter are refused before the policy is asked.

Tested end to end against a local server that answers in GitHub's shape
(`tests/release/deployment-read.test.ts`); github.com itself has not been
contacted, and no installation here declares the two reads by default
(the declaration is a sample file).

**In the evidence package.** The package carries the comparison as
`deploymentCheck`, the same object the timeline's `deployment_checked`
record holds, and a limitation line saying what a match does and does not
say. The offline verifier (`aegis release verify-evidence`) prints it, and
reports as an integrity problem: a comparison in the package that the
timeline does not record, or the reverse; one against another commit or
another deployment than the plan's; an outcome that does not follow from
the two commits recorded; a comparison recorded before the release was
verified, or for a plan that names no deployment; an operation shown as
`verified` although the deployment differs; and a verified operation whose
plan names a deployment with no comparison on record. `not_checked` is
printed as "not checked ... this is not a match". A package made before
this field existed, or for a release that named no deployment, verifies as
before.

Limits: a deployment that does not exist yet when the release is requested
cannot be named (the id is fixed when the plan is built and approved). A
`matches` says that the named deployment deployed the recorded commit; it
does not say that the running artifact was built from that commit, or that
the deployment is the one that put the artifact in place. Maturity:
**local integration tested** (`tests/release/deployment-comparison.test.ts`).

## The source repository of a target

A tenant administrator may also record where a target's source lives: an
optional `sourceRepository` on the target, `{ "provider": "github",
"owner": "...", "repo": "..." }`. The owner and name are held to GitHub's
own shapes, so neither can change which path a later read asks for. The
change is in the registry's event with what was there before; putting the
target again without it removes it. Stored in a new nullable column
(`release_targets.source_repository`, migration 31; rollback: drop the
column and delete `schema_version` row 31).

When the registry records one, the release plan carries it as
`sourceRepository`, under the plan digest and in the reviewer's summary,
taken from the registry and never from the request. If it is changed,
removed or added after the plan was built, the release stops before
anything is sent (`target_changed`).

Both fields are set with `PUT /tenant/targets` by a tenant administrator
and returned by `GET /tenant/targets` (`tests/api/release-routes.test.ts`).

Limit: nothing reads the repository.

## Connector capability matrix

| Connector | Maturity | Reads | Writes | Idempotency | Reconciliation | Rollback | Contract test |
|---|---|---|---|---|---|---|---|
| `release-service` 1.0.0 (local fixture) | local integration tested | release, health, operation by key | deploy, restore (revision-guarded) | provider key per logical operation | by operation key | restore previous artifact; not data or schema | `tests/contracts/release-service.contract.test.ts` |
| `http`, `webhook` (legacy executor) | live code, not on the governed path | — | — | none | none | none | none for governed use |
| `zapier` (legacy) | live when configured, mock otherwise | — | — | none | none | none | none |
| `shell`, `file`, `database`, `aws`, `github`, `notification` (legacy) | simulated (mock responses) | — | — | — | — | — | — |

Legacy handlers are classified in `src/executor/capabilities.ts`; none of them
is reachable from the governed release path.

## Limitations

- One connector, and it is a fixture. No sandbox or production validation.
- Execution runs inside the `execute` request. If the process dies mid-run the
  operation stays in a visible in-flight state until someone reconciles it;
  there is no background worker or durable workflow engine behind it yet (M4).
- The tenant registry cannot retire principals and has no 2-person rule; roles still come from the token.
- Evidence completeness is not established (see above).
- The legacy intent → plan → workflow path still exists beside this one, with
  the weaknesses listed in `STATUS.md`; only governed plans are kept off it.
- The policy stub used in unit tests answers as `aegis.release` does for an
  in-scope request; rule behaviour is tested in Rego and end to end with OPA.
