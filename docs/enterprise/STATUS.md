# Enterprise upgrade status

Last updated: 2026-12-28. Branch `claude/vigilant-darwin-d5zzj3`, based on
`main` at `1522f54`. The HEAD this file describes is the commit that adds it;
see `git log` for the hash.

**Milestone:** M0 complete. M1 complete at *local integration tested*
maturity (merged as PR #23). M2 in progress: the managed tenant registry
(PR #24), registry facts as policy data, roles held in the registry, retirement, the two-administrator rule, agent credentials, registry records in evidence, the agent record and lifecycle and delegation grants are done; the rest of M2 and
M3 in progress (see the table below). M7 has a first part: approved models and a daily token limit per tenant, measured usage, its cost under recorded rate cards where a missing price is unknown, cost per verified outcome for a period or the reason none can be given, a ledger with one row per sent model request that holds no prompt or reply, and the model cost of one intent or workflow added up from it ([model-governance.md](./model-governance.md)). M4 has a first part: step attempts are recorded, a write is not blindly sent again, and a workflow whose write has an unknown outcome is held for a person's recorded resolution, or goes on when the write's declared read confirms it (native engine). M5 has one slice. M6 and M8–M10 not started.

No statement here is a claim of certification or of legal or framework
compliance.

## Exactly one next action

**M8, the server's cloud test: for AWS and Google Cloud it answers connected after looking only at the form of what is configured; make it say what it did.**
The API reference (M8) now stands as follows. Of 112 operations, 110 say what they take; `GET
/audit/events` and `GET /integrations/tools` say nothing on purpose
(open question 8). A hundred and eight answers are described, each parsed from
the running server by `tests/api/openapi-responses.test.ts`.
Sixty-eight are reads: `GET /health`, `GET /cloud/status`,
`GET /integrations/health`,
the three `/settings/ollama` reads, the five graph
reads under `/tenant/graph`,
`GET /tenant/compliance/evidence`, `GET /compliance/controls`, `GET
/compliance/gaps`, `GET /delegations`, `GET /approvals/inbox`, the
four audit reads `GET /audit/checkpoint`, `/audit/export`,
`/audit/verify` and `/audit/holds`, `GET /feature-flags`, `GET
/settings`, `GET /integrations/fallbacks`, `GET /policy/rules`,
`GET /health/identity`, `GET /channels/status`, `GET
/compliance/dpia/templates` and its `/:templateId`, `GET /workflows/held`, `GET
/workflows/:workflowId` and its `/model-cost`, `GET /plans/:planId`,
`GET /intents/:intentId`, `GET /intents/:intentId/model-cost`,
`GET /simulations/:simulationId`, `GET /compliance/ropa` and its
`/:ropaId`, `GET /audit/events`, `GET /metrics` (text, not JSON), `GET /registry/adapters` and its
`/:adapterId`, `GET /integrations/tools`, its `/:toolId` and `GET
/integrations/search`, `GET /openapi.json`, `GET /settings/models`, `GET
/settings/model-usage`, the six release reads (`GET /operations`,
`/operations/outcomes`, `/operations/outcomes/cost`, `/operations/:operationId`, and its `/options`
and `/evidence`), and the tenant reads `GET /tenant/agents`,
`/tenant/agents/:agentId` and its `/credentials`,
`/tenant/principals`, `/tenant/targets`, `/tenant/registry-events`,
`/tenant/proposals`, `/tenant/audit/checkpoint`,
`/tenant/audit/export`, `/tenant/policy`, `/tenant/policy/changes`, `/tenant/operations`,
`/tenant/model-usage`, `/tenant/model-usage/cost` and
`/tenant/model-calls`. Forty are writes made through the API in
the test's setup, the release ones against the local fixture service only:
`POST /workflows/:workflowId/approve` (a rejection and an approval),
`POST /workflows/:workflowId/resume`, `POST /settings/test-llm`,
`POST /cloud/test`,
`POST /settings/ollama/pull`, `DELETE
/settings/ollama/models/:modelName`,
`POST
/channels/test`, `POST /intents` (201) and `POST
/intents/:intentId/plan` (201), both
through a stand-in model provider, `POST /plans/:planId/execute`
(201) for a plan that waits for approval,
`POST /compliance/ropa` (201),
`POST /workflows/:workflowId/resolve-step` and `/cancel`, `POST
/plans/:planId/simulate`,
`POST /operations/releases` (201, and 200 for the same request made
again), `/operations/:operationId/decision`, `/execute` and
`/reconcile`, `POST /tenant/policy/changes` (201) with its
`/approve` and `/reject`, `PUT
/tenant/principals/:principalId/roles` (200 when the roles changed,
202 when the change only became a proposal), `POST
/tenant/proposals/:proposalId/confirm` and `/reject`, `POST
/tenant/users` (201), `PUT /tenant/agents` (201 for a new agent, 200
for a change), and `POST /tenant/principals/:principalId/suspend`,
`/reactivate` and `/retire` (200 for an agent, retired at once; 202
for a user, whose retirement waits for a second administrator), `PUT
/tenant/targets`, `POST /tenant/agents/:agentId/approve` and
`/activate`, and `POST /tenant/agents/:agentId/credentials` (201; the
only answer that holds a credential, which the test withholds from its
failure messages) with its `/revoke`, `POST /delegations` (201)
with `POST /delegations/:grantId/revoke`, and the installation's
`POST /audit/checkpoint/check`, `POST /audit/holds` (201), `POST
/audit/holds/:holdId/release` and `POST /feature-flags` (201).

Not answered in that test, and so described from the types alone: a
release whose `deploymentCheck` is not null; a plan that names a
source commit, repository or deployment; a policy change that expired
or was superseded; and a release in any state but verified, recovered,
waiting for review or simulated. The reconcile answered there was for
a release that was already verified: the fixture's
timeout-after-accept mode did not leave the release uncertain under
the server's own settings, so no answer for an uncertain release was
parsed.

A proposal that expired, and a confirmed retirement of a user, are not
answered in that test.

The grants list was first written without its `effective` field; the
test refused it against the server's real answer, and the schema was
corrected before it was committed. A grant that expired is not
answered in that test.

`GET /operations/outcomes/cost` was answered there only as "not
available" (for unpriced usage, and for a period with no verified
outcome). An answer with a cost per verified outcome in it is
described from the type alone.

The tenant checkpoint was answered there for a tenant with numbered
events; one with none is described from the type alone.

The audit copy's events are described only by the three fields every
event carries (`eventId`, `signature`, `previousEventHash`); an
event's other fields are not described. A workflows answer that
stopped at its limit is not answered in that test.

`GET /audit/verify` was answered there for a member of a tenant.
Measured on 2026-12-30: where tenants are registered, an
administrator of the installation who belongs to no tenant is refused
on that route (403 `unknown_principal`), so the answer for every event
is given only by an installation with no tenant registered. That
answer, and one for a part of the chain (`range`), are described from
the type alone. Whether an installation's administrator should be
able to verify the whole chain through the API is open question 12.

`GET /settings` is described as it answers today, which is uneven:
`server.port` is text when PORT is set and the number 3000 when it is
not, and `llm.temperature` is null when LLM_TEMPERATURE is not a
number (open question 13).

Measured in that test's harness on 2026-12-30 and left undescribed,
because an empty answer would check nothing: `GET /registry/adapters`
(no adapter registered there), `GET /integrations/health` (no entry)
and `GET /settings/model-usage` (no usage for the installation).

`GET /policy/rules` first answered 500 there. The cause, measured, was
the harness: it had not started the intent gateway, which the
application starts when it starts. An earlier line of this file put
it down to the stand-in that decides policy; that was a guess and
was wrong. The test now starts the gateway, and serves the stand-in
the two real rule catalogs, read from the policy files with an `opa`
binary. Without that binary the call is reported as skipped (measured
both ways: 11 passed with it; without it, that one skipped).

`GET /channels/status` answers the same text whatever is configured:
the handler sends four entries as written (web active; Telegram,
Slack and WhatsApp inactive), reads no flag and asks no channel. It is
described as that, and whether it should report the channel flags
instead is open question 14.

`GET /cloud/status` and `POST /cloud/test` are left out of that test
on purpose. Measured once on 2026-12-30 while reading shapes: the
route read AWS variables that happened to be set in this container's
environment and refused them on their format, in the handler, without
sending anything. A test of it would depend on the machine it runs on
and, with other values, could try a real connection. Describing it
needs the provider checks to be injectable first.

The workflow, plan, intent and model cost reads are answered there
for four workflows that really ran in the test, each with a stand-in
executor that touches nothing and an intent stored as the gateway
stores one. One is two read-only steps that complete, for an intent
with one priced model call. The other three are one write whose
answer the executor reports as lost: the engine does not send it
again, the workflow is paused, and `GET /workflows/held` lists it
with the reason `unknown_outcome`. One of those stays held. For the
other two a second synthetic person records a finding through `POST
/workflows/:workflowId/resolve-step`, one each way: "it happened"
completes the workflow, "it did not" fails it with nothing to undo,
and the finding, who made it and when are on the attempt. The
requester's own finding is refused with 403 and a second finding on
a workflow no longer held with 409 `not_held`. No plan there has a
step after the write, so no finding makes the engine send anything.
A fifth workflow is stored and never started, then cancelled
through `POST /workflows/:workflowId/cancel`: it is answered as
cancelled with no step done, and cancelling a held or an ended
workflow is refused with 409 (`held`, `not_cancellable`).
The workflow, plan and intent answers reuse the schemas the code
already had (`WorkflowStateSchema`, `PlanManifestSchema`,
`TypedIntentSchema`), made strict. Those require ids in the form the
application makes them (`int_<uuid>`, `wfl_<uuid>`), so a row put in
the database with another id would not fit the described answer. Not
answered there, and described from the types alone: a workflow that
waits for approval or is being undone; a workflow held because an
audit record is missing; an attempt with a receipt; a finding after
which further steps run or earlier ones are undone.

Not cancelled there: a workflow that is running or waits for approval.

`POST /plans/:planId/simulate` and `GET /simulations/:simulationId`
are answered there for two of those plans. Read first, on 2026-12-30:
the simulator (`src/simulation/index.ts`) imports only ids, the
logger, the database and the configuration, and the route passes no
option, so every step is answered from a canned response and nothing
is sent. Measured: the read-only plan scored risk 0 and the plan with
one write 25, with the recommendation to add a compensation; both
said `humanReviewRequired: true` and listed "No specific mock for
adapter: http" as an anomaly. That a read-only plan of risk 0 asks
for human review, and that the audit event of a simulation names
`system` and not the operator who asked for it, are open question 15.

The records of processing are answered there for two synthetic
records a tenant admin makes through `POST /compliance/ropa`, one
with every detail and one with only what is required; a detail that
was not given is left out of the answer. Measured for a member of
another tenant: an empty list, 404 for the record, and 403 when
naming this tenant. Making a record writes no audit event (open
question 16).

`GET /audit/events` is answered there with the existing
`AuditEventSchema`, made strict; all seventeen events the test's
tenant had fitted it. Measured in order: a read is on record once it
completed; a write before it was sent (`step_started`) and again when
its answer was lost (`step_failed`, `outcome_uncertain`); each finding
and the cancellation under the name of the person who made it. The
events are numbered 1 to 17 for the tenant without a gap. No event of
the two simulations is among them (open question 15), and the
release, policy and registry writes of that test are not audit-ledger
events: they are in their own records, read through their own routes.

`GET /metrics` answers text in the Prometheus format, so `answers()`
now takes a media type as an optional third argument (JSON when left
out) and the reference shows that answer under `text/plain`, as a
string with the pattern each line fits. The test reads such an
answer as text and checks that the server names the same media type.
The console's reference page says "Described: text (text/plain), not
JSON" for it and makes up no field list. Measured there: six release
requests, two verified, two recovered, one unknown outcome, one
workflow held.

The tool adapters are answered there once the test registers them
the way the application does at startup (`initializeRegistry`). Read
first, on 2026-12-30: that writes rows to the database, signs each
adapter and indexes it in a catalog held in the process; it reaches
nothing else. Measured: six adapters (`http:request`,
`shell:command`, `database:query`, `notification:send`, `zapier:mcp`,
`webhook:invoke`), every one registered as writing and every one
signed. The answers reuse `ToolAdapterSchema`, made strict.

The integration catalog reads are answered there from the catalog
that registration fills. Measured: seven tools in order of name, one
for each adapter and the catalog's own "Webhooks", which names no
adapter; a search for "http" answers the HTTP tool's entries first.
A search result carries the entry as indexed, with its word counts
and a vector of 200 numbers, which is what makes that answer long
(open question 17). `GET /integrations/health` answered an empty
list there and stays undescribed.

`GET /openapi.json` is described loosely, as an OpenAPI document
whose paths hold operations with responses; the test checks that the
served document has the same paths and methods as one built from the
same routes. `GET /settings/models` is a list kept in the code and
asks no provider; it is always called there with a provider named,
because without one it reads the machine's own `LLM_PROVIDER`. Every
price and context size it sends is null. The model ids in that list
are the ones written into the code and are not checked against any
provider (open question 18).

`POST /intents` and `POST /intents/:intentId/plan` ask a model, so
that test now installs a stand-in provider before anything else
(`tests/helpers/standin-model.ts`): it runs in the process, reaches
nothing, answers what a request means and the steps of a plan, and
keeps every call. The test checks that the active provider is the
stand-in before and after the two calls and that it was asked exactly
twice. Read first: the intent parser and the planner reach a model
only through the active provider. The reason for the care, measured
on 2026-12-30: this container's environment holds eight variables
whose names mention a model provider (names counted, values not
read), so without the stand-in those routes could reach a real,
charged service. Measured through it: the intent is stored for its
caller as a read that policy allowed (`release-allow-read`); the plan
is the stand-in's one read, stored and signed, with
`approvalRequired: true` and two warnings that the plan is weakly
aligned with the intent. The submission is made by an operator of the
test's other tenant, so the first tenant's model calls stay as seeded.

`POST /plans/:planId/execute` is answered there for that plan only.
Read first: the route reaches the real step executor only inside `if
(!workflow.approvalRequired)`, and the plan needs approval, which the
test asserts before it makes the call (and does not make it
otherwise). Measured: 201 with a workflow in `awaiting_approval`, no
step started, nothing sent. Found while pinning it: that workflow
reads back with `approvalRequired: false`. A stored workflow does not
keep the flag (`getWorkflow` always answers false), so every workflow
read says false, whatever its status. The route's own decision uses
the value from creation, which is right, and nothing else reads the
stored one (searched on 2026-12-30). Open question 19.

`POST /workflows/:workflowId/approve` is answered there both ways.
A rejection of the waiting workflow starts nothing: 200, the workflow
cancelled with "Rejected by ..." as its error, and no `approval`. For
an approval the test first replaces `executeStep` on the one step
executor of the process (`getExecutor()`) with a stand-in that sends
nothing and keeps what it was asked, and checks it is in place before
and after; no change to the application was needed. Measured on
2026-12-31: the requester's own approval is refused with 403 and
nothing runs; a second synthetic person's approval runs the plan
through the real step gate, the stand-in is asked for the one read
and nothing else, the workflow completes, and the answer carries the
approval with the plan's checksum and an expiry 24 hours later.

`POST /workflows/:workflowId/resume` is answered there for a workflow
of the other tenant held because the audit record of a completed
write could not be written (the ledger is made to fail for that one
kind of event). Measured on 2026-12-31, with the stand-in step
executor in place: resumed while the record still cannot be written,
200 with the workflow still held and nothing run; resumed once it
can, the second write runs on the stand-in and the workflow
completes; a third resume is refused with 409 `not_resumable`.

Not described, and why.
`GET /cloud/status` and `POST /cloud/test` depend on the machine or
reach out of the process. The four `/build` routes
answer that the app builder is disabled. `GET /integrations/health`
answered an empty list: its entries are kept in the process and only
a real adapter call makes one.

`GET /settings/model-usage` answers the usage rows that belong to no
tenant, in the shape a tenant's own usage has, and reuses that
schema. The test records one such row and reads back that one and
none of a tenant's.

The four undescribed routes are a written list in that test,
`NOT_DESCRIBED`, each with its reason, and the test fails for a route
that neither says what it answers nor is on the list. Writing the
list corrected one reason: `POST /channels/test` contacts no channel
(read on 2026-12-30), so it is described and called with made-up
values; it answered `missing_configuration` once and `not_verified`
for each channel, never a success.

`POST /settings/test-llm` is answered there with the one provider
that needs no key (`ollama`), pointed at a server the test itself
starts on this machine. Measured on 2026-12-31: 200 with `success:
true` while that server listens, 200 with `success: false` once it
has closed, the server asked `GET /api/tags` once, and the active
provider unchanged. A provider that needs a key is not tried.

The five `/settings/ollama` routes are answered there by a server the
test starts on this machine, standing in for an Ollama server with
one made-up model. They take the address from the configuration the
process holds and from nowhere else, so the test points that one
value at its server and puts it back when it ends; no change to the
application was needed. Measured on 2026-12-31: the list, the
discovery and one model answer 200 as described; a pull and a delete
answer 200; a delete of a model the server does not have is a 500
"Failed to delete model"; a read of one is a 404; a pull that names
no model and a `url` from the caller are each a 400; and the stand-in
was asked only what those calls need. Not measured: the discovery of
a server that does not answer (`available: false` with an `error`),
which is described from the provider's code alone.

`GET /integrations/health` answers what an adapter call last
recorded, kept in memory for the process. Read on 2026-12-31: only
the Zapier client writes it, so the test calls no adapter and puts
two made-up states where a call would put them. Measured: both are
answered in adapter order, the error only where there was one, and
the other tenant's operator reads the same list (open question 21).

`GET /cloud/status` and `POST /cloud/test` are answered there with no
cloud variable set: the test removes the eight variables the status
route reads from its own process, checks that none is set, and puts
them back when it ends (the container this was measured in holds
some). Measured on 2026-12-31: the status answers every provider as
not configured and tries none, except the local Docker check, which
depends on the machine and is pinned as either of its two answers;
the test answers 200 with `success: false` and what is missing for
no credentials, no kind of on-premises system and a kind that is not
one, and 400 for a provider that is not one. Not measured: a
configured provider, a test that works, and `details`, which are
described from the handlers alone.

The four `/build` routes stay undescribed, read on 2026-12-31. They
answer 404 while the `builder` flag is off. With it on, `POST /build`
asks a model, writes files under `builds/` in the working directory
and runs Docker, which a test here will not do; and the other three
answer about a build that exists only once one has been started, so
only an empty list could be checked. The written list now says this.

Who reads the record of a connection test, measured on 2026-12-31
and pinned in the same test. Each test that reaches the gate records
a `connection_tested` audit event that names who asked and belongs to
no tenant. Neither tenant's assessor sees it in `GET /audit/events`;
an operator of the installation is refused that read altogether (403,
"not a registered principal of any tenant", open question 12); the
installation's administrator gets it in `GET /audit/export`, which is
the whole ledger. That is how the installation's other records are
kept too (rate cards, legal holds, exports), so nothing differs and
no new question arises. In that test the policy decision point is the
harness's stand-in, so the connect policy itself is not what allowed
these tests there; the policy has its own Rego tests.

Examples of request bodies, measured on 2026-12-31 from
`docs/api/openapi.json`: all 32 operations that take a body show an
example, up from 8. Each is synthetic, parses with the schema beside
it and holds no word shaped like a credential
(`tests/api/openapi.test.ts`); the three connection tests' examples
leave every key out; and that test fails for a body without an
example. Fitting the schema is all an example claims.

The console check (`npm run check:console`) failed one visit in two
of five runs on 2026-12-31, on a different page each time, with the
browser refusing to evaluate a string the check itself passed in (the
pages' content security policy allows none). The check now passes a
function; six of six runs then passed. No page changed.

What a refusal answers, measured on 2026-12-31 on all 111 guarded
operations (`GET /health` is the one open route) and now shown in the
reference as the body of each 401 and 403. With no token, or one that
is not a token: 401 `{error: "Unauthorized", reason}`. With a
registered person's token that carries no role: 403 `{error:
"Forbidden", requiredRoles}`, the route's roles and then `admin`
(open question 20). With every role and a caller registered in no
tenant: 403 `{error, code: "unknown_principal", requestId}` on 108
operations; two refuse the empty body first (400) and one finds no
such operation (404). The 403 in the reference is one of those two
bodies or a route's own refusal, which says at least `error`.
`tests/api/openapi-responses.test.ts` makes those calls on every
route and parses each refusal.

One full run of three on 2026-12-31 failed three tests, all in
`tests/e2e/governed-release.test.ts` (the real app with the real
OPA); the other two runs, and that file run alone, passed. The run
that failed kept only the names of the failed tests, so the cause is
not known. Nothing in that file or in what it runs was changed in
this slice. If it fails again the raw output is now kept, and the
cause is to be read from it before anything else is done.

What a 400 answers, measured on 2026-12-31. Each route that names a
schema was sent one input that its own schema refuses (a body, a
query, or a name it refuses outright); `POST /settings/test-llm` was
left out, because it builds a provider from whatever it is sent and
the machine's own settings, and nine reads have a schema that refuses
none of the inputs tried. Thirty-nine refusals came back as a 400.
Every one says `error` as text. Beyond that they differ: 24 are
`{error, code, details, requestId}` (21 with code `invalid_request`
and `details` a list, 3 with `validation_error` and `details` one
sentence), 6 are `{error}`, 4 are `{error, code}`, 3 are `{error,
details}` and 2 are `{error, success: false}` (open question 22).
Three were not a 400: `POST /audit/checkpoint/check` answers whatever
it is sent, `GET /settings/models` reads what is not one name as no
name, and `POST /build` is off. The reference now shows, on each of
its 51 operations with a 400, a body that says at least `error` and
names the other fields as optional; the test parses every measured
400 with it and pins the counts.

The console's reference page (`/reference.html`) shows what a
refusal answers, in a section of its own under the routes: for the
400, the 401 and the 403, the body the document describes, on how
many routes, and whether other fields may be sent. It is drawn from
the server's own document, says in words when the document describes
none, and would say so if some routes showed a different body. The
console check opens the three and fails unless each names its code
and its number of routes; `CONSOLE_SHOT_DIR=<folder> npm run
check:console` keeps a full-page picture of each page at the narrow
width, and is off unless set. Looked at on 2026-12-31 at 390 px.

Where a tenant's registry records are handed out, read and measured
on 2026-12-31 and pinned in the answer test: in the evidence package
of each of its releases, whole, with their chain; in `GET
/tenant/registry-events` for its administrator; not in the export of
the audit ledger; and not counted by the tenant's view of evidence by
control, `src/compliance/tenant-evidence.ts`, which reads the audit
ledger only. "Limitations" said they were in no exportable package;
that line was out of date and is corrected.

Waiting on the owner (open question 23): should the tenant's view of
evidence by control count registry records, and for which controls?
A user created, a role changed, a person suspended and an agent
approved are what account-management and access-review controls ask
for, and today that view shows no evidence for them from the
registry. The mapping decides what a tenant is told it has evidence
for, so it is the owner's under decision D5. Once the controls are
named, the slice is additive: a list of registry record types per
control in the catalog's rules, read by `tenant-evidence.ts` beside
the audit events, with a test per framework.

The failed run of `tests/e2e/governed-release.test.ts`, followed up
on 2026-12-31: eleven full runs in all, one failed, and that file
passed alone. Its three failed tests share one report, so one failed
run of the demonstration explains all three. A likely cause, read
from `src/demo/governed-release.ts` and not proven, because the
failed run's output was not kept: `freePort()` listens on a free
port, closes it, and returns the number, and the policy engine and
each of the six app processes are started on such a number
afterwards. Between the two, another test of the parallel suite can
be given the same port; the child then cannot listen, or the health
check is answered by someone else's server.

Tried on 2026-12-31 without changing the repository: that file was
run while a scratch script opened and closed about 2,300 local ports
a second, far more than a test suite does. The first run went past
300 seconds and was cut off; the second failed with the signature of
the original failure, 3 failed and 1 passed: the first test timed
out at 240 seconds and the two that read its report found none. Run
again afterwards with nothing else running, the file passed. This
fits a child that never becomes ready. It does not tell a taken port
from a machine made slow by the script, so the cause stays likely and
not proven. The run that was cut off left the policy engine and one
app process running without a parent; they were stopped by hand. A
demonstration that is killed does not stop its children.

Closed on 2026-12-31 (`src/demo/start-on-port.ts`, used by the
demonstration for the policy engine and for the app). A child is
started on a picked port and waited for; one that exits is not waited
for until the deadline; a readiness read gives up after 3 seconds, so
a port answered by a server that says nothing cannot hold the run;
readiness also asks that it is the child started here that answers
(the app accepts a token signed with this run's key; the policy
engine lists the repository's policies); and a start that is given up
is made again on a new port, up to four in all, with the reason
written as a step of the report.

Measured, with the same scratch script opening about 2,300 ports a
second:

| | Before | After |
| --- | --- | --- |
| End-to-end file under the script | 5 runs: 2 cut off after 300 s, 3 timed out at 240 s (3 failed, 1 passed), 0 passed | 5 runs, 5 passed, 21 to 28 s each |
| Demonstration, all six scenarios, under the script | not measured | 10 runs, 10 exit 0; 11 starts of the app were given up and made again |
| End-to-end file with nothing else running | 10 of 10 | 10 of 10 |

The cause is now seen and not only likely: in every start that was
given up, the app's own output ended with `listen EADDRINUSE`. With
two attempts, one demonstration run of five under the script still
failed (both ports taken); with four, none of ten did. The script is
far harsher than a test suite, so this says the gap is real and is
handled, not how often it happens in an ordinary run: that was one
full run in eleven before the change and none in the two since.

Two things this showed that are not changed here:

- The app listens on every network interface (`0.0.0.0`), and has no
  setting for it; `src/index.ts` passes only the port. The
  demonstration's own text says it runs "on loopback only", which is
  true of the fixture and the policy engine and not of the app it
  starts. On a machine with other hosts on its network the
  demonstration's app, with synthetic data and a key of its own, can
  be reached from them while it runs.
- A demonstration that is killed from outside does not stop its
  children. The runs cut off above left the policy engine and an app
  process behind each time; they were stopped by hand.

The first of the two is closed (2026-12-31): `AEGIS_LISTEN_HOST`, an
IP address the app listens on. Unset, it listens on every interface
as before; a value that is not an IP address stops the app at start
and names the setting; a name such as `localhost` is refused, because
what a name resolves to can change. The demonstration and the offline
end-to-end test set it to `127.0.0.1`. Measured while the
demonstration ran all six scenarios: every listening socket of the
app, the policy engine and the fixture that was sampled (64 samples)
was on `127.0.0.1`. `tests/e2e/listen-address.test.ts` starts the real
app three times: unset, it accepts on `127.0.0.1` and on `127.0.0.2`;
set to `127.0.0.1`, it accepts there and refuses `127.0.0.2`; set to
`localhost`, it exits. The second address is a loopback one because
the repository's network guard, rightly, lets a test reach loopback
only; a refusal on the machine's network address was therefore not
tried in a test. The setting is new and additive. The default is not
changed: an installation that wants loopback only, behind a reverse
proxy for instance, has to set it, and whether loopback should become
the default is the owner's (open question 24).

Still open from above: a demonstration that is killed from outside
does not stop its children.

The same gap in seven test files is closed too (2026-12-31). They
picked a port and then started the policy engine on it without trying
again; all seven now start it through `tests/helpers/real-opa.ts`, on
`startOnFreePort`, and the offline end-to-end test starts its app the
same way. Measured: the seven files together, five runs, 7 files and
149 tests passed each time; the whole suite, three runs, all passed.

The demonstration's command now stops what it started when it is
told to end (2026-12-31). On SIGINT or SIGTERM it starts nothing
further, tells its children to end, lets the usual clean-up run, says
"Ended early ... This is not a result" and exits 130 or 143; its
process's own exit also ends any child still running. A run that is
ended is never reported as passed. `tests/e2e/demo-ended-early.test.ts`
starts the command, waits until the policy engine and an app are
running mid-scenario, ends it, and finds no child alive and no file
of the run left. Measured: on the code before the change the test
failed both ways, with both children still alive; after it, three
runs, both ways passed each time. A kill that cannot be caught
(SIGKILL) is out of the command's reach, and
`docs/enterprise/governed-release.md` says so. The option is new and
additive: `runGovernedReleaseDemo({ signal })`.

The second server, the governance proxy in
`src/governance/server.ts`, read and measured on 2026-12-31. It is
started by `deploy/docker/Dockerfile.proxy` (`node
dist/governance/server.js`) and by no script in `package.json`.
Started locally, it answered on `127.0.0.1` and on `127.0.0.2`; `/`
and `/health` answer without a sign-in (service name, version
`1.0.0`, status) and a management route without a token answered 401.
It now reads `AEGIS_LISTEN_HOST` like the app: unset, every interface
as before, which is what its container needs; set, that address only.
`tests/e2e/listen-address.test.ts` starts it both ways. No test had
started this server before.

What the two servers answer to a request from a website that is not
listed, measured on 2026-12-31 and pinned in
`tests/e2e/listen-address.test.ts`: the governance proxy sends
`access-control-allow-origin: *` (its `cors()` has no list); the app
sends no such header, because only the origins in `CORS_ORIGINS` get
one (F9). Both ask for a token on their management routes. Nothing in
`frontend/` calls the proxy. It is not changed: what the proxy
answers to browsers is its public behaviour, and bringing it to the
app's rule is the owner's (open question 25).

Found while doing the above: the tests and the scripts are not
type-checked by anything. `tsconfig.json` includes `src` only, and a
test that called a method its value does not have passed `npm run
typecheck`. Measured with a scratch configuration that adds `tests`
and `scripts`: 38 type errors, in about a dozen files (the most in
one file is 4).

Done on 2026-12-31: `tsconfig.tests.json` and `npm run
typecheck:tests` type-check `src`, `tests` and `scripts` together,
and CI runs it after the type check of `src`. Errors: 38 before, 0
after. Eleven went with the configuration (the tests are run as
modules, and the build's configuration read them as CommonJS); four
were helper scripts sharing global names; the rest were fixed in the
tests, with one line of `src` (the budget service's `createBudget`
asked, in its type only, for the period's start and end, which it
computes itself).

One of them hid a test that asserted nothing:
`tests/api/routes-auth.test.ts`, "refuses self-approval", ended with
`expect(state?.approvedBy).toBeUndefined()`, and a workflow has never
had that field, so the line could not fail. It now asserts that no
approval is on record for the workflow, and passes. Two more were
loose and not empty: a stand-in policy failure named its text
`message` where the field is `detail` (the test asserts the 503, not
the text), and a query passed `eventTypes`, which the ledger ignores,
and then filtered the result itself; it now passes `eventType`.

`npm run lint` covers `tests` and `scripts` as well since 2026-12-31.
Measured on them before: 27 errors and 46 warnings (23 names imported
or assigned and never used, 2 `let` that are never reassigned, 2
needless escapes in a pattern). After: 0 errors, 46 warnings. No
assertion was changed. The whole lint is now 0 errors and 128
warnings (82 in `src`, as before, and the 46).

What the governance proxy's twelve write routes do with a body that
is not what they expect, measured on 2026-12-31 as an installation
operator, with stand-in services that record each call (four bodies
each: a list, an empty object, every field of the wrong kind, and a
good body with one field too many). A note here first said the budget
route passed its body on unchecked; that was wrong: it validates it,
and the `as any` beside it only hid a type that did not fit.

- Seven routes refused the list and the wrong kinds with a 400 before
  any service was called (`/tokens`, `/evaluate`, the approval vote,
  `/budgets`, `/rate-limits`), or answer the same whatever is sent
  because they read no body (revoke, cancel, reload), or refuse
  everything (the Slack webhook, 403 since it cannot be verified).
- Three handed what they were given to a service. `/tokens/validate`
  and `/tokens/refresh` passed on a token that was an object or a
  number; the real token service answered "jwt must be a string" to
  the one and threw to the other. `/budgets/estimate` passed on
  anything, a list included; the real budget service answered its
  lowest estimate (1 unit, confidence low), which reads as an
  estimate of something.

Changed, for those three only and for malformed bodies only: a token
that is not text gets the 400 a missing token already got ("Token
required", "Refresh token required") and is not looked up; an
estimate needs `tool` and `action` as text, and `parameters`, when
sent, as an object, or it is a 400 "Validation error". A body that
was right before is answered as before. `tests/governance/proxy-access.test.ts`
pins it: no write route hands a list or values of the wrong kind to a
service. The body of an empty `{}` estimate changes from a 200 to a
400; that is a change in a public answer and is listed in the report.

The proxy's read routes, measured the same way on 2026-12-31 with
twenty requests whose query values are not what the route expects: a
name given twice (Express then gives a list), `name[x]=` (an object),
a count that is not digits (`ten`, `-1`, `1.5`, `10abc`) and a time
that is not a time. Before: all twenty were answered 200 and reached
a service, with the list or object cast to text, the count as
not-a-number or a number cut from the front of the text, and the time
as an invalid date. After: all twenty are a 400 "Validation error"
and no service is called. The seven read routes that take query
values now read them through a schema (`/approvals`, `/audit/events`,
`/audit/stats`, `/audit/export`, `/budgets`, the budget history and
`/rate-limits`). Values that were right reach the service as they
did, which the test pins argument by argument; an empty count or time
(`limit=`) still means it was not given. A negative count was taken
before and is refused now; that, like the rest, changes the answer
to a malformed request only.

The same against the application's read routes, measured on
2026-12-31 and pinned in the answer test. Each of the 26 query names
its read routes declare was sent twice and as an object, and the 15
whose schema refuses the text "x" (counts, times, fixed lists) were
sent that: 67 requests. 63 were a 400. The other four are two routes
that read a value that is not one name as no name, on purpose and
written down before: the list of records of processing answers for
the caller's own tenant, as with no name (`scopedTenant`, so a member
cannot name another tenant this way), and the model list answers for
the configured provider. Nothing was changed in the application; it
had been brought to this in earlier slices, and the proxy had not.

The governance proxy run whole for the first time in a test
(2026-12-31, `tests/e2e/governance-proxy.test.ts`): started as a
process on loopback with its real services, an installation operator
issues an agent token, the agent asks for decisions, the operator
reads the audit events.

- With the repository's policies in a real OPA: reading is allowed
  (200), a destructive action waits for approval (202, with an
  approval request), each decision has an audit event with its
  correlation id, agent and tenant, another tenant's read finds none
  of them, and the agent's own token cannot read the audit log (401).
- With no policy engine to reach: nothing is allowed. Each decision
  is a 403 DENY that says the policy decision is unavailable. This is
  what it should do.
- Two things it does that it should not, pinned as they are and not
  changed yet. A denial made because the policy engine could not be
  reached leaves no audit event, and neither does a request with no
  token: only a decision the policy engine made is recorded
  (`EnforcementProxy.processAction` writes the event at its last
  step, and every earlier refusal leaves through the error path; so
  does an action let through by an override token, which returns
  before that step and was read, not run). And `GET /ready` answers
  `ready: true` with `opa_available: false` and no policy bundles,
  while the proxy can decide nothing.

The first of the two is closed (2026-12-31). Once the agent's token
is validated, every outcome of `processAction` has an audit event: a
decision the policy engine made (as before), a denial because the
policy engine could not be reached or failed, a refusal for the rate
limit or the budget, and an action let through by an override token,
which says so in its reason. A request with no valid token still
leaves none: there is no agent or tenant to record it for.
`tests/governance/proxy-audit-outcomes.test.ts` has one test per
outcome, and the whole-proxy test now finds the event for the denial
where it found none. An audit log that fails does not change the
answer.

Found while testing it, and fixed with it: for an error it does not
know, the proxy emitted an `error` event and then returned its
"request denied (fail-closed)" answer. Nothing listens for that
event, in the server or anywhere, and Node throws an `error` event
nobody listens for, so the denial was never returned: the call threw
and the route answered 500. It still allowed nothing. The event is
now emitted only when somebody listens, and the designed denial (403)
is returned and audited.

Read and not changed: with `FAIL_CLOSED=false` the same path answers
"allowing (fail-open)", allowed, for an error it does not know. It
is off unless set. Whether that setting should exist is the owner's
(open question 27).

The application's own decision path, the same question, route by
route.

`POST /intents`, measured on 2026-12-31 with one request per row
against the app (`tests/api/routes-auth.test.ts`). "Before" is the
record of the outcome that was kept; the `model_called` event for the
model call itself was kept in every row where the model call policy
was asked, and still is.

| How the request ends | Status | Before | Now (`intent_rejected`, reason) |
| --- | --- | --- | --- |
| Created | 201 | `intent_created` | unchanged |
| Blocked by the prompt injection check | 403 | none, and no `model_called` either | `prompt_injection_blocked` |
| The model fails | 503 | none | `intent_parser_unavailable` |
| The model's answer cannot be read as an intent | 503 | none | `intent_parser_unavailable` |
| The model call policy gives no decision | 503 | none | `policy_unavailable` |
| The model call policy refuses | 403 | none | `policy_denied` |
| The intent is denied by policy | 403 | none; the intent is stored as denied | `intent_denied_by_policy`, with the intent and the policy decision |
| The policy engine gives no decision on the intent | 403 | none; the intent is stored as denied | `intent_policy_unavailable`, with the intent and the decision marked UNAVAILABLE |
| The body cannot be read | 400 | none | none: refused before anything is attempted |

The reason kept is one of a fixed list of sentences. The text of the
request, the model's answer and the model's error are not kept in
the event: the test puts a marker in each and finds it in none. The
ledger verifies with the refusals in it. The answers to the caller
are unchanged.

Not changed, and worth the owner's eye: a request that needs
clarification would answer 400 by the route's code, but no model
answer reached that branch in the test; an answer the parser cannot
read is 503. And an intent the policy engine could not decide on is
answered 403 "Intent denied by policy", the same words as a real
denial, where the model call policy's failure is 503.

`POST /intents/:intentId/plan` and `POST /plans/:planId/execute`,
measured the same way on 2026-12-31. Their answers to the caller are
unchanged except for the first row.

| How the request ends | Status | Before | Now |
| --- | --- | --- | --- |
| Plan made | 201 | `plan_generated`, actor `system` | unchanged |
| The intent was denied by policy | 403 `intent_denied` (new) | not refused: the model was asked for a plan | `plan_generated`, not successful, `intent_denied`, with who asked; the model is not asked |
| No plan could be made | 400 | none | `plan_generated`, not successful, `plan_not_generated`, with who asked |
| Workflow started | 201 | `workflow_started` | unchanged |
| The plan belongs to a governed release | 409 `governed_plan` | none | `workflow_started`, not successful, `governed_plan` |
| A workflow of the plan is held | 409 `plan_held` | none | the same, `plan_held`, with the held workflow |
| A workflow of the plan is running | 409 `plan_in_progress` | none | the same, `plan_in_progress`, with the running workflow |
| The intent or plan is not the caller's to see | 404 | none | none |

The first refusal is a fix, not only a record. An intent that policy
denied is stored, marked denied, and nothing read that mark: given
its id, `POST /intents/:intentId/plan` called the model for a plan
(measured: a `model_called` event for `model_call:plan`, successful,
after the denial). The request that creates the intent does not
answer with the id of a denied one, so the id had to come from
somewhere else, such as the audit ledger an assessor reads. The route
now refuses it, 403 `intent_denied`.

Read and not changed:
- A plan that is made is recorded with actor `system`, not the person
  who asked for it. The refusals above record the person. Changing
  the successful event changes what the ledger says about existing
  flows, so it is left for the owner (open question 28).
- The 404 rows leave no event. Whoever asks cannot see the intent or
  plan, and an event would have to be written to a tenant that is not
  theirs or to none.
- The race inside execute (two requests claim the same plan at once)
  cancels the second workflow, which leaves its own
  `workflow_cancelled`.

The step gate would have refused the steps of a denied intent's plan
in any case (`policy_denied`, tested before this); what the plan
route's refusal adds is that the model is not asked and no plan is
stored.

The step gate (`authorizedStepExecutor`), through the workflow
engine, measured on 2026-12-31: nothing was missing. Each refusal
fails the workflow, runs nothing, and leaves a `step_failed` event
with its code and, where the policy was asked, its decision. One test
each in `tests/executor/authorized-step.test.ts`.

| The gate refuses because | Code on the event | Policy decision on the event |
| --- | --- | --- |
| The intent was denied by policy | `policy_denied` | none: the policy is not asked |
| The step policy denies the step | `policy_denied` | the rule, DENY |
| The policy engine gives no decision | `policy_unavailable` | `none/pdp-failure/DENY` |
| The policy allows only under a condition the gate cannot meet | `obligation_unsupported` | the rule, ALLOW |
| The stored plan was edited after the workflow was made | `plan_mismatch` | none |
| The tenant was suspended | `tenant_not_active` | none |
| An approval is needed and not on record | `approval_required`, as `approval_requested` (tested before this) | the rule, AWAIT_APPROVAL |

One wording difference, not changed: when the policy engine gives no
decision the step's event says `.../DENY` with the code
`policy_unavailable`, where the build route's event says
`.../UNAVAILABLE`. The code tells them apart in both.

The approval routes, measured on 2026-12-31. The answers to the
caller are unchanged.

`POST /workflows/:workflowId/approve` (audit ledger, event
`approval_denied`, not successful, with who tried):

| The decision is not taken because | Status | Before | Now |
| --- | --- | --- | --- |
| The approver is the requester | 403 | recorded, `self_approval_refused` | unchanged |
| The body names an approver | 400 | none | `approval_refused`, `approver_in_body`, under the caller; no workflow is named, and nothing under the name in the body |
| Another workflow of the plan is running | 409 | none | `approval_refused`, `plan_in_progress` |
| Who requested the workflow cannot be determined | 409 | none | `approval_refused`, `requester_unknown` |
| The workflow is not waiting for approval | 409 | none | `approval_refused`, `not_awaiting_approval` |
| A rejection of a workflow that has run or ended | 409 | none | `rejection_refused`, `not_rejectable` |
| The workflow is not the caller's to see | 404 | none | none |

`POST /operations/:operationId/decision` (the operation's own
events, type `approval_refused`, with who tried):

| The decision is not taken because | Status | Before | Now |
| --- | --- | --- | --- |
| The reviewer is the requester | 403 | recorded, `self_review` | unchanged |
| The plan digest does not match | 409 | recorded, `digest_mismatch` | unchanged |
| The plan has expired | 409 | recorded, `plan_expired` | unchanged |
| The operation already has a decision | 409 | none | `already_decided`, with the decision tried and the state |
| The operation is not pending review | 409 | none | `invalid_state`, the same |
| The operation is a simulation | 409 | none | `simulation_only`, the same |

The new events on an operation are part of its evidence timeline. A
second decision tried on a decided operation is the case that
matters: the first decision stands, and who tried to replace it is
now on record.

The routes that settle, resume or cancel a workflow, measured on
2026-12-31. The answers to the caller are unchanged. Before, none of
these refusals left an event.

| Route | Refused because | Status | Event now (not successful, with who asked) |
| --- | --- | --- | --- |
| `resolve-step` | The resolver is the requester | 403 | `resolution_refused`, `self_resolution` |
| `resolve-step` | Who requested it cannot be determined | 409 | `resolution_refused`, `requester_unknown` |
| `resolve-step` | The plan was not found | 409 | `resolution_refused`, `plan_not_found` |
| `resolve-step` | Held for a missing audit record, not an unknown outcome | 409 | `resolution_refused`, `resume_instead` |
| `resolve-step` | Not held for an unknown outcome | 409 | `resolution_refused`, `not_held` |
| `resume` | Not held for a missing audit record | 409 | `workflow_resumed`, `not_resumable` |
| `resume` | Cannot be resumed here | 409 | `workflow_resumed`, `not_supported` |
| `cancel` | Held | 409 | `workflow_cancelled`, `held` |
| `cancel` | Already ended | 409 | `workflow_cancelled`, `not_cancellable` |
| any | Not the caller's to see | 404 | none |

`resolution_refused` is a new event type (in `src/core/types.ts`).
The finding offered (happened or not) is kept; the note is not, and
the test puts a marker in the note and finds it in no event.

One rule for all the refusal records added on 2026-12-31: the
refusal stands whether or not its record can be written. A ledger
that fails is counted (`aegis_audit_record_failures_total`) and the
caller gets the same refusal, tested with a ledger made to fail.
This is the opposite of the rule for actions, where no record means
no action.

`POST /operations/:operationId/execute` and `/reconcile` on a
governed release, measured on 2026-12-31. The answers to the caller
are unchanged. The records are events on the operation, so they are
in its evidence package and on its timeline in the console
("Execution refused", "Reconcile refused").

| Refused because | Status | Before | Now |
| --- | --- | --- | --- |
| Execute, not the requester | 403 | none | `execution_refused`, `not_requester`, with who asked |
| Execute, not yet approved | 409 | none | `execution_refused`, `approval_required` |
| Execute, a simulation | 409 | none | `execution_refused`, `simulation_only` |
| Execute, stopped by the checks before dispatch | 200, state denied | `dispatch_blocked` | unchanged |
| Reconcile, neither the requester nor an administrator | 403 | none | `reconcile_refused`, `not_requester_or_admin` |
| The caller does not hold the role, or is suspended | 403 | none | none: turned away before the operation is looked at |
| Not the caller's tenant's operation | 404 | none | none |

Found while testing it: the test named "only the requester may
execute" used a caller who holds no role in the registry, so he was
turned away for the role and the requester rule itself was never
reached. The rule was right; it is now tested with a caller who holds
the operator role and is not the requester.

One count moved with it, as it should: the evidence package of the
CLI test's release has 13 records, not 12, because that test tries
to execute before approval and the try is now on the operation.

This closes the item: every route that creates, plans, runs,
approves, settles, resumes, cancels, executes or reconciles keeps a
record of a refusal made once the caller and the thing asked about
are known. What still leaves no record, by the same rule everywhere:
a body that cannot be read (400), a thing that is not the caller's to
see (404), and a caller turned away at the door for the role (403) or
the token (401).

The door, read and measured on 2026-12-31. Before, a request turned
away left a log line at most, and one with no token left nothing:

| Turned away because | Status | Log line before | Counted now, `aegis_requests_turned_away_total{reason=...}` |
| --- | --- | --- | --- |
| No bearer token | 401 | none | `missing_token` |
| A token that does not verify | 401 | "Rejected bearer token" | `invalid_token` |
| The token does not carry the role | 403 | "Forbidden" | `role_not_in_token` |
| The tenant's registry does not give the role | 403 | "Tenant scope refused" | `role_missing` |
| The caller is not in the registry, is suspended, or asks across tenants | 403 | the same | `unknown_principal`, `forbidden`, `tenant_mismatch` |
| An installation setting asked for by a tenant's administrator | 403 | the same | `installation_operator_required` |

The reasons are a fixed few set in the code. The test sends a marker
in the token, the subject and the path and finds it nowhere on the
metrics page. Nothing is written to the audit ledger for these, as
before (open question 29).

The page is written: `docs/enterprise/refusal-records.md`, linked
from the README. It lists 32 refusals kept in the audit ledger, 11
kept on a governed operation and 8 that are counted only, says what
a record holds and leaves out, and names the two kinds that leave no
record. `tests/docs/refusal-records.test.ts` fails when the page
names an event type, a code or a test file the source no longer has.
It does not check the "refused because" and status columns: those
are tested where the page says.

The tenant registry, first part (2026-12-31). A change that would
put one person on both sides was refused and left nothing: the
refusal is thrown inside the change's transaction, which rolls back.
Seven such refusals are now written to the registry's own events as
`change_refused`, once the transaction has rolled back, with who
tried, what about, the action and a code: an owner approving their
own agent; an administrator suspending, retiring or changing the
roles of themselves; the proposer confirming their own proposal; and
the person a proposal is about confirming or rejecting it. The
answers to the caller are unchanged, the registry's chain still
checks, and the reason the caller typed is not kept. A refusal for
the role or for another tenant's person leaves nothing, as elsewhere.
The page `docs/enterprise/refusal-records.md` has the table.

Second part (2026-12-31): the tenant's own policy and delegations
use the same recorder. Eight more refusals are written to the
registry's events as `change_refused`: a policy change approved by
its proposer, or turned down by someone who is neither an
administrator nor its author; and a delegation granted by someone who
is not a delegator, under a grant they do not hold, wider than what
they hold, to themselves, back up the chain, or past the limit of the
chain. The answers to the caller are unchanged. The table is in
`docs/enterprise/refusal-records.md`.

The installation's own routes, first one (2026-12-31).
`POST /feature-flags` changed a flag and left no audit record at
all, refused or not. A flag can turn on a part of the installation
that is off by default (the app builder is one), so this was a
change with no trail. It now records `feature_flag_set` first: who,
which flag, and whether it was turned on or off; what it was before
is in the hashed part of the event. With no record there is no
change: when the ledger cannot be written the route answers 503
`audit_unavailable` and the flag stays as it was. A flag name that is
not a plain identifier is recorded by its hash, and the description
is not recorded. `feature_flag_set` is a new event type.

Read and not changed: a flag set this way is kept in memory, so it
is gone when the app restarts, and each instance of the API has its
own. The record says it was set; nothing says it was lost (open
question 30).

Second and third (2026-12-31): `POST /settings/ollama/pull` and
`DELETE /settings/ollama/models/:modelName` asked the installation's
Ollama to download a model, or to delete one, and left no audit
record. Both now record `local_model_changed` first (who, pull or
delete, which model), and do not ask Ollama when that record cannot
be written (503 `audit_unavailable`). When Ollama then does not do
it, a second event says so (`model_pull_failed`,
`model_delete_failed`). A name that is not a plain model name is
recorded by its hash. A request refused before Ollama is asked (no
model named, a `url` given) leaves no event, as before.
`local_model_changed` is a new event type.

The last of the installation's routes, read on 2026-12-31: nothing
to change. `POST /cloud/test` and `POST /channels/test` go through
`governedConnectionTest`, which records `connection_tested` under the
caller for a test that is made, one that fails, one the policy
refuses and one the policy engine gives no decision on
(`tests/api/cloud-routes.test.ts`, the tests from "puts the test to
the policy" to "a test that fails is recorded"). `POST /build`
records `build_requested` under the caller before anything is
generated, and a build the policy refuses with its rule
(`tests/api/builder-audit.test.ts`). Two answers leave no record, by
the rule used everywhere in this sweep: a request that names nothing
to test, and a build asked for while the builder is turned off.

This closes the sweep that began with the governance proxy: for
every route that changes something, a request that is made or
refused once the caller and the thing asked about are known leaves a
record that names who asked. `docs/enterprise/refusal-records.md` is
the list for an assessor.

Found while looking for where the console shows these records, read
in the source and not run in a browser: the Dashboard page of
`frontend/index.html` shows "0 Total Intents", "0 Completed" and "No
recent activity" as fixed text. Nothing fills them. The script that
would (`frontend/js/app.js`, `loadDashboardData`) is not loaded by
the page, and if it were it would count nothing: it looks for event
types in capital letters (`INTENT`, `COMPLETED`) and the ledger's are
lower case. So the first page an operator sees states figures that
are not measured.

Fixed the same day (M8). The Dashboard's two figures and its
activity list are now filled by `frontend/js/overview.js` from what
`GET /audit/events?limit=100` answers for the token in use: intents
accepted and workflows completed, counted in the events answered,
with a line that says how many events that was and that older ones
are not counted. With no answer there is no figure: each shows a
dash, and the line says why in words (not signed in; the token has
no assessor role; the API did not answer; nothing recorded yet).
The page's own markup starts with dashes and "Not counted", so a
script that fails to load leaves no number. Each event's outcome is
said in words, and event text is written as text, never as HTML.

Looked at in a browser on 2026-12-31 (Chromium, 1280 wide, synthetic
tokens, a new empty database): no token, dashes and "Not signed in";
an operator, dashes and "Not shown: this token does not have the
assessor role"; an assessor with nothing recorded, 0 and 0 and
"Nothing is recorded yet"; an assessor after three events were
recorded, 1 and 1, "Counted in the latest 3 recorded events" and
three lines of activity. No page error in any of the four.

Limits. The figures cover the latest 100 events only; the API has no
count over the whole record. An operator, who is the page's main
user, sees no figure, because reading the audit record needs the
assessor role (open question 31). `frontend/js/app.js` and
`frontend/js/dashboard.js` are still in the repository and still
loaded by no page; nothing was deleted. The new test file at first added
10 lint warnings; it was then typed, and lint is back at 127
warnings and 0 errors.

The Dashboard in the console check (M8, 2026-12-31).
`npm run check:console` now opens `index.html` in each of the four
states above. A figure must be the number the API answered, counted
by the check from the API's own answer apart from the page's script,
or a dash with a reason in words; a page error or a write fails the
run. Measured: 44 page visits (the ten pages at two widths for two
tenants, and the Dashboard in 4 states), 0 failures.

The check found two things the rest of `index.html` does on every
load, in all 4 visits, signed in or not. They are printed by the
check as NOTED lines and are not counted as the Dashboard's failure;
neither was changed:

- The browser asks `GET http://localhost:11434/api/tags` itself (the
  setup wizard's look for a local Ollama). That is a request from the
  operator's browser to another origin, which the server's content
  security policy allows (`connect-src http://localhost:*`), and it
  goes round the server's own rule that only the configured
  `OLLAMA_BASE_URL` is asked.
- `frontend/js/settings-panel.js` asks `GET /api/settings`, which is
  not a route: it is answered 404, and so would the save
  (`/api/settings` with a body) be. The Settings panel therefore
  loads nothing from the server and what it "saves" is not kept by
  it.
  Read in the source, not run: the save is a `PUT /api/settings`
  with no token, and its body would carry the API key typed into the
  panel. On the 404 the panel says "Failed to save settings", so it
  does not claim a save that did not happen.

The first page reworked (M8, 2026-12-31), at the owner's request to
make the console professional and easy to use. Screenshots of every
page showed the ten newer pages already share one design and the
first page did not: seven of its menu links were written inside
other links and showed as unstyled text, it had no menu on a phone,
its footer said "Connected" as fixed text, and a five-step setup
wizard stood in front of every first visit. What changed, in
`frontend/index.html`, `frontend/css/home.css` (new),
`frontend/js/home.js` (new) and `frontend/js/overview.js`:

- The same menu as every other page: the same groups, order and
  look, a chip that says who is signed in, and a sign-out button.
- Sign-in on the Dashboard. A token pasted there is the one every
  page uses for the tab, so signing in once is enough. The card is
  shown only while no token is held or the server did not accept it.
- "Connected" is gone. The page asks `GET /api/v1/health` and says
  what was answered just now, in words as well as colour.
- The Dashboard: three tiles (intents accepted, workflows completed,
  API), the line that says what was counted, recent activity with
  the outcome in words and action names made readable, and a list of
  where each page leads, described in the page's own words.
- The console opens on the Dashboard. The setup wizard is still
  there and opens from Settings ("Run Setup Wizard") or
  `index.html#setup`; nothing was deleted. This changes what a first
  visit shows (open question 33). A made-up half-second wait before
  the page showed was removed.
- On a phone: a menu button, a sidebar that slides in and closes on
  Escape or a tap outside, and nothing wider than the screen.

Measured: `npm run check:console`, 46 page visits (the ten pages at
two widths for two tenants, and the Dashboard in 6 visits, two of
them at 390 wide), 0 failures. A test found one bug while this was
written: a token whose payload is not an object was shown with a
function's text as its name; fixed.

Not changed: the Settings page and the setup wizard keep their older
look and their two findings above (the browser asking a local
Ollama, and `/api/settings`, which is not a route).

The Settings page's look (M8, 2026-12-31), styles only, in
`frontend/css/home.css`: the same tabs, panels, fields and buttons
as the other pages, provider cards that take one row, and less empty
space. On a phone two of its four tabs (Cloud Services, Channels)
pushed the page wider than the screen; they now fit.
`npm run check:console` opens each Settings tab at both widths and
fails on anything wider than the screen (it fails with the fix taken
out). Measured: 48 page visits (the ten pages at two widths for two
tenants, the Dashboard in 6 visits and Settings in 2), 0 failures.
No control of the Settings page was changed.

The Settings page traced, control by control (M8, 2026-12-31). Read
in `frontend/index.html`; nothing on the page reached the server.

| Control | What it did | What it does now |
|---|---|---|
| Save LLM, Cloud and Channel settings | Wrote to the browser's own storage and said "settings saved!" | The same write; the button and the message say it is kept in this browser and the server is not changed |
| Test Connection, a provider with a key | Called any key of more than ten characters "valid" without testing it | Asks the server (`POST /settings/test-llm`) and says what it answered |
| Test Connection, Ollama | The browser asked the typed address itself | Asks the server, which tests the Ollama it is configured with; no address is sent |
| Provider key field | The typed key was kept in the browser's storage, in two places, and read by nothing | Not kept; a key kept by an earlier version is taken out on load |
| Require Approval for High-Risk Actions, Session Timeout, Max Retries | Read by nothing, saved nowhere | Hidden, not removed; a line says approval is decided by the server's policy and nothing here can switch it off |
| Model details, Favorites, Recent, Project default, Test + Save + Default | Handled only by a script no page loads | Hidden, not removed |
| Clear All Data | Cleared the browser's storage; its wording suggested more | The same; it says it clears what this browser keeps and changes nothing on the server |

New at the top of Settings: "What this server is running", read from
`GET /settings` (administrators of the installation only): provider
in use and configured, model, Ollama address, which provider keys are
set (never a key), environment. Without an answer it says why in
words. `frontend/js/server-settings.js` is new.

Measured in a browser as an administrator of an installation with no
registry (synthetic token, new database): six rows shown; a test of
Ollama, with none running, said "The server could not reach ollama";
a test of Anthropic with a made-up key said "The server could not
reach anthropic" (before, that key was called valid); 0 page errors.
`npm run check:console` now also signs in to Settings as a tenant's
member at both widths: the server's configuration is refused in
words, the refused test says so, a typed key is not in the browser's
storage after a save, and no hidden control is shown. 48 page
visits, 0 failures.

Not changed, and still as found: the model list on the page is
written in the page, not read from the server; the Cloud and Channel
fields are kept in the browser and used by nothing; the Settings
panel behind the cog button (`frontend/js/settings-panel.js`) asks
`/api/settings` and `/api/test-llm-connection`, which are not routes,
asks a local Ollama from the browser on every load, and writes what
is typed into it, a provider key included, to the browser's storage
when its save fails.

One place for settings (M8, 2026-12-31; the owner chose this over
wiring the panel to the server). The cog in the top bar opens the
Settings page. `frontend/js/settings-panel.js` is no longer loaded
by `index.html`; the file is kept. A provider key the panel kept in
the browser (`aegis-settings`) is taken out on load.

With the panel not loaded, the two findings of the console check are
gone, measured in all 6 Dashboard visits: the page no longer asks
`http://localhost:11434/api/tags` from the browser on load, and no
longer asks `/api/settings`. The check no longer prints such
requests as noted: a request outside the page's own origin, or one
this origin refuses other than the two the page reports in words
(the audit record, the server's configuration), now fails the run.
48 page visits, 0 failures.

Still as found: the setup wizard, when it is opened, asks the typed
Ollama address from the browser in its validation step (open
question 32), and keeps its older look; the model list on the
Settings page is written in the page; the Cloud and Channel fields
are kept in the browser and used by nothing.

The setup wizard traced, step by step (M8, 2027-01-01). It opens
only on request (`index.html#setup`, or "Run Setup Wizard" in
Settings). Walked in a browser before the change, with AWS chosen
and nothing typed: it showed "AWS: Configured", "Local Computer:
Configured" and "Validation Complete", and asked
`http://localhost:11434/api/tags` from the browser.

| Step | What it did | What it does now |
|---|---|---|
| 1 AI provider | Said the key "is stored locally and never shared" | Says the key is sent to this server for the check in step 4 only and is not saved |
| 2 Cloud services | Credential fields read by nothing; only the on/off choice kept in the browser | The same, and the step says what is typed is not sent and not kept: the server reads cloud credentials from its environment |
| 3 Channels | Token fields read by nothing | The same, and the step says so, and that channels are off unless the server enables them |
| 4 Check | The browser asked the typed Ollama address; a key of more than ten characters passed; every chosen cloud passed; it always ended complete | Asks the server: `POST /settings/test-llm` for the provider, `GET /cloud/status` for the clouds. Each line is passed, failed or not checked, in words; the summary counts them and says "Every check passed" only when every one did |
| 5 Finish | "Setup Complete! You're all set" | "Choices saved in this browser. Nothing on the server was changed." |

The wizard took the shared look and fits a phone. Measured after the
change as an administrator of an installation with no registry and
no cloud variables: "AI provider (ollama): Failed: The server could
not reach ollama", "AWS: Failed: The server has nothing configured
for AWS. Choosing it here does not connect it", summary "Checked: 0
of 3 passed, 3 failed"; the only requests were to this server; 0
page errors; no element wider than the screen at either width in any
of the five steps. `npm run check:console` now walks the wizard at
both widths as a tenant's member (50 page visits, 0 failures).

Found while tracing, in the server, and not changed: `GET
/cloud/status` and `POST /cloud/test` answer `connected: true` /
`success: true` for AWS after looking only at the form of the key
(it starts with AKIA or ASIA and the secret has 20 characters), with
the message "AWS credentials format validated", and for Google Cloud
when a project id is set, with nothing contacted. Azure and the
on-premises tests do contact their target. The wizard therefore
reports AWS and Google Cloud as "Not checked: ... was not contacted"
and never as connected (open question 34).

Next: make the server's own cloud test say what it did: for AWS and
Google Cloud, where nothing is contacted, answer that the form was
looked at and the provider was not contacted, and do not answer
`connected: true` or `success: true` for it (the same rule already
applied to `POST /channels/test`). This changes what two existing
routes answer, so it is reported before it is pushed.

`POST /settings/test-llm` was measured again on 2026-12-30 for its
body: a `provider` it does not know (`nope`, `OLLAMA`, a list, an
object) was answered 500 and is now answered 400 `validation_error`
naming the five providers; nothing is contacted. The key, the model
and the address are still passed on as they were sent. Not measured,
because it would call an outside host: a request that names no
provider (it is tried as `anthropic`).

`GET /settings/models` was measured on 2026-12-30: for a `provider`
named `toString` or `constructor` its answer had no `models` at all,
and for `__proto__` an empty object; each now has an empty list like
any other unknown name. A `provider` given twice or as an object is
still echoed as it was sent, with no models (open question 11).

`GET /integrations/tools` was measured on 2026-12-30: it answered 500
to a `limit` that is not a number or is an object, and now answers
400 `validation_error`. What it read before it reads the same way
(`parseInt`, base ten), and that is pinned.

`POST /settings/test-llm` was measured on 2026-12-30 because it
passes `ollamaUrl` or `geminiUrl` from the body to a provider and
does not carry `refuseWhenOffline`. Measured with a listener on this
machine only, outside the test harness (which blocks hosts that are
not loopback): in offline mode, and with an allowlist that does not
have the host, an address that is not loopback got 0 connections and
loopback got 1; online with no allowlist the address got 1, which is
what the route is for. The installation's own key was not sent to an
address the request named (the request's own key, or none, was).
Nothing needed fixing; the offline, allowlist and key results are now
pinned in `tests/api/f10-routes.test.ts`. Not measured: an unknown
`provider`.

Fixed on 2026-12-30, found while measuring: a request body the server
could not read (JSON that stops early, a bare string, number or null,
a body over 10 MB, an unknown charset) was answered 500 on every
route, with or without a token, and **its raw text was written to the
error log**. It is now answered 400 `validation_error`, 413
`body_too_large` or 415 `unsupported_body`, with a request id; the
log line holds only the kind of refusal. A run of the real server
with a synthetic marker in such a body found the marker on 1 log line
before the change and on 0 after. Logs written before this change may
hold such bodies; that is for the owner to weigh (open question 9).

`/workflows/:id/cancel` and `/resume` take no body.

Recorded limit: refusals of a body come in two codes. The governed
release routes answer 400 with `code: invalid_request`; the older
routes in `src/api/routes.ts`, `/intents`, `/workflows/:id/approve`
and `/resolve-step` among them, answer 400 `Validation error` with
`details` and, since 2026-12-30, `code: validation_error` (added; the
words and `details` are as they were). `/compliance/ropa` answers 400
`Invalid payload` with no code. A test pins which is which.

`GET /audit/events` was measured on 2026-12-30 and is deliberately
not described yet. It answered 500 to a `limit` or `offset` that is
not a number and to a `startTime`, `endTime`, `intentId` or
`workflowId` given twice or as an object; it now answers 400
`validation_error` naming the parameter. Everything it could read
before it reads the same way, and that is pinned: a negative `limit`
reads every event, `limit=0` reads none, and numbers are read as
`parseInt` reads them (`2.9` as 2, `5abc` as 5, `0x10` as 16). Those
are too loose to write down as a schema honestly. Whether to tighten
them (a largest `limit`, digits only) changes what callers may send,
so it is open question 8.

The console browser check (`npm run check:console`,
`scripts/console-check.ts`) now exists: 40 page visits (10 pages, 2
widths, 2 synthetic tenants), 0 failures on 2026-12-30, in about 30
seconds. It was shown to fail on a planted write and a planted
overflow. It was not shown to fail on a planted tenant leak, because
none could be planted without changing the server. It opens the pages
and does not act on them (the recovery page's one write is not
exercised). It is not in `npm test` or CI because Playwright is not a
dependency of the project (open question 7).

Still undescribed and listed for later: 2 requests (on purpose), every response body, and the older routes
in `src/api/routes.ts` whose handlers validate by hand.

Needs the owner's decision: the rate card to record (AEGIS ships no
prices), and whether a tenant may have prices of its own; where a
model's approved region, provenance and owner are to come from; how
long model call rows are kept; how many tokens to hold back for a model
call before it is made, when its size is not known until it answers.

Needs the owner's decision: who in a tenant may import graph observations
from an outside source, and which sources are connected. Today only the
host's operator imports (`aegis graph import`), and only a synthetic
fixture has been imported, in tests
([ADR 0006](./adr/0006-imported-graph-observations.md)).

Needs the owner's decision, for the graph's remaining node kinds
([operational-graph.md](./operational-graph.md), "Node kinds"): whether a
model may be shown as used by the tenant as a whole (usage is not
attributed to an agent or service); what ties a control to the graph
(the brief's edges name none between a control and a policy); and
whether datasets and deployments should get records of their own (none
exists today).

Blocked, needs the owner: the Temporal row in `tenant-isolation.md`. No
Temporal server can be started in this environment (`which temporal` finds
nothing; `@temporalio/testing` is not a dependency, and adding it needs
approval and a download). Until it is run, M2 stays "in progress" and
enterprise isolation is not claimed. Also open in M3: declarations a tenant writes itself. The message channels are not started by anything; wiring one in needs a two-person approval path and audit events for what it sends first.

## What works now (and how to see it)

| Capability | Maturity | Evidence |
|---|---|---|
| Governed release: request → plan + digest → policy → simulation → bound approval → pre-dispatch recheck → durable intent → one write → verification → reconcile / restore → evidence | local integration tested | `npm run demo:governed-release -- --scenario all`; `tests/release/`, `tests/api/release-routes.test.ts`, `tests/e2e/governed-release.test.ts`; saved run in `docs/enterprise/samples/governed-release/` |
| `aegis.step` policy (10 rules and a default deny), asked before every workflow step | Local integration tested (real OPA) | `src/governance/policy/opa/step_test.rego`, `tests/executor/authorized-step.test.ts` |
| `aegis.connect` policy (7 rules and a default deny), asked before every cloud or on-premises connection test | Local integration tested (real OPA; Azure and GCP endpoints not contacted) | `src/governance/policy/opa/connect_test.rego`, `tests/api/cloud-routes.test.ts` |
| `aegis.release` policy (19 rules; identity facts looked up in the published tenant registry, not taken from the request; [ADR 0001](./adr/0001-registry-facts-as-policy-data.md); mapped in the compliance catalog as `partial` / `supports`) | local integration tested | `src/governance/policy/opa/release.rego`, `release_test.rego` |
| Release-service fixture and typed HTTP adapter | local integration tested | `src/fixtures/release-service/`, `src/release/adapter.ts`, `tests/contracts/release-service.contract.test.ts` |
| Evidence export and offline verifier (integrity and signatures; completeness reported as not established) | local integration tested | `src/release/evidence.ts`, `tests/release/evidence.test.ts`, `aegis release verify-evidence` |
| API, CLI, console for the workflow | local integration tested | `src/api/release-routes.ts`, `src/cli/release.ts`, `frontend/releases.html` (driven in Chromium by hand-run script; no automated browser test in the suite) |
| Tenant registry: bootstrap a tenant (host CLI); register users and agents (owner, scopes, delegators), suspend and reactivate, manage release targets; tenant suspension; every change a hash-linked signed event | local integration tested | `src/release/registry.ts`, `tests/release/registry.test.ts`, registry tests in `tests/api/release-routes.test.ts` |
| Model call gate (`aegis.model`, 7 rules and a default deny): approved models per installation and per tenant, a daily token limit per tenant, guardrails on the answer, one audit event per call | Local integration tested (real OPA; stand-in providers only, no real model contacted) | `src/providers/llm/governed.ts`, `tests/providers/governed-model-calls.test.ts` |
| Measured model usage per tenant and day (tokens as reported; no cost) | Local integration tested | `src/providers/llm/usage.ts`, `GET /tenant/model-usage` |
| Step attempts; a write is sent once; a workflow whose write has an unknown outcome is held for a second person's recorded resolution; undo results are checked (native engine) | Local integration tested (loopback stand-ins) | `tests/workflow/step-attempts.test.ts`, `tests/executor/lost-answer.test.ts` |
| A named write may declare a read that is asked, through the step gate, whether the write happened; only a "yes" moves a held workflow on (native engine) | Local integration tested (loopback stand-in; no real provider asked) | `tests/workflow/reconcile-by-asking.test.ts` |
| Conformance check for declared operations (a test helper and a command, `npm run conformance:operations`; 11 checks per operation, against a loopback stand-in) | Local integration tested | `tests/helpers/operation-conformance.ts`, `tests/executor/operation-conformance.test.ts` |
| Source commit of an allowlisted artifact in the registry and the release plan; a target's source repository | Local integration tested | `src/release/registry.ts`, `src/release/service.ts`, `tests/release/registry.test.ts`, `tests/release/evidence.test.ts` |
| Comparing a deployment named in a release request with the plan's source commit, after verification | Local integration tested | `src/release/deployment-check.ts`, `src/release/deployment-read.ts`, `src/release/service.ts`, `tests/release/deployment-check.test.ts`, `tests/release/deployment-comparison.test.ts`, `tests/release/deployment-read.test.ts` |
| GitHub deployment reads as declared operations (two reads, no write; a local fixture, never github.com) | Local integration tested | `docs/enterprise/samples/github-operations.example.json`, `tests/executor/github-operations.test.ts` |
| ServiceNow incident operations as declared operations (create with a receipt, read; a local fixture, never an instance) | Local integration tested | `docs/enterprise/samples/servicenow-operations.example.json`, `tests/executor/servicenow-operations.test.ts` |
| Slack message as a declared operation (one write with a success condition and a receipt; a local fixture, nothing sent to Slack) | Local integration tested | `docs/enterprise/samples/slack-operations.example.json`, `tests/executor/slack-operations.test.ts` |
| The same rules for writes and undos in the Temporal workflow function | Simulated (stand-ins for Temporal; not run against a Temporal service) | `tests/workflow/temporal-workflow-steps.test.ts` |
| Builder trail: each file written and each `docker` command run is an audit event | Local integration tested (stand-in model, no Docker) | `tests/api/builder-audit.test.ts` |
| Handler capability classification | n/a | `src/executor/capabilities.ts`, `tests/executor/handler-capabilities.test.ts` |

Guide: [`governed-release.md`](./governed-release.md) (architecture, trust
boundaries, API examples, demo script, runbook, connector matrix, evidence
verification).

## Commands and results

Environment: Node v22.23.5, npm 10.9.9, OPA 1.23.3, Linux. Run on 2026-12-22.

| Command | Result |
|---|---|
| `npm ci` (at M0 baseline, `main` `b59b5a3`) | 639 packages installed |
| `npx tsc --noEmit -p .` | exit 0 |
| `npm run lint` | 0 errors, 82 warnings (unchanged from baseline) |
| `npm run build` | exit 0 |
| `npx vitest run` | see "Test counts" below |
| `opa test src/governance/policy/opa/ policies/examples/industry/*.rego` | 207/207 pass; coverage 100% |
| `npm run catalog:validate` | OK |
| `npm run catalog:rules` | 102 rules across 10 policies, each mapped exactly once |
| `python -m unittest discover -s controlplane/tests -t .` | OK (24 tests at baseline) |
| `npm run demo:governed-release -- --scenario all` | 6/6 scenarios pass, 73 checks; 15.8 s wall clock on this machine |

### Test counts

| When | Files | Passed | Failed | Skipped |
|---|---|---|---|---|
| M0 baseline (`main` `b59b5a3`) | 52 | 690 | 0 | 2 |
| After M0 | 55 | 710 | 0 | 2 |
| After M1 | 62 | 799 | 0 | 2 |
| After M2 slice 1 | 63 | 812 | 0 | 2 |
| After console redesign | 63 | 814 | 0 | 2 |
| After M2 slice 2 | 65 | 835 | 0 | 2 |
| After M2 slice 3 | 66 | 849 | 0 | 2 |
| After M2 slice 4 | 67 | 858 | 0 | 2 |
| After M2 slice 5 | 68 | 878 | 0 | 2 |
| After M2 slice 6 | 69 | 890 | 0 | 2 |
| After M2 slice 7 | 70 | 901 | 0 | 2 |
| After M2 slice 8 | 71 | 916 | 0 | 2 |
| After M2 slice 9 | 72 | 932 | 0 | 2 |
| After M2 slice 10 | 72 | 935 | 0 | 2 |
| After M2 slice 11 | 72 | 937 | 0 | 2 |
| After M2 slice 12 | 72 | 938 | 0 | 2 |
| After M2 slice 13 | 73 | 940 | 0 | 2 |
| After M2 slice 14 | 74 | 948 | 0 | 2 |
| After M2 slice 15 | 75 | 952 | 0 | 2 |
| After M2 slice 16 | 75 | 954 | 0 | 2 |
| After M3 slice 1 | 75 | 955 | 0 | 2 |
| After M3 slice 2 | 75 | 960 | 0 | 2 |
| After M3 slice 3 | 76 | 970 | 0 | 2 |
| After M3 slice 4 | 76 | 976 | 0 | 2 |
| After M3 slice 5 | 76 | 980 | 0 | 2 |
| After M3 slice 6 | 76 | 981 | 0 | 2 |
| After M3 slice 7 | 76 | 982 | 0 | 2 |
| After M3 slice 8 | 76 | 982 | 0 | 2 |
| After M3 slice 9 | 76 | 983 | 0 | 2 |
| After M3 slice 10 | 77 | 990 | 0 | 2 |
| After M3 slice 11 | 77 | 992 | 0 | 2 |
| After M3 slice 12 | 77 | 993 | 0 | 2 |
| After M3 slice 13 | 77 | 993 | 0 | 2 |
| After M3 slice 14 | 77 | 994 | 0 | 2 |
| After M3 slice 15 | 77 | 995 | 0 | 2 |
| After M3 slice 16 | 77 | 995 | 0 | 2 |
| After M3 slice 17 | 77 | 995 | 0 | 2 |
| After M3 slice 18 | 77 | 996 | 0 | 2 |
| After M3 slice 19 | 77 | 996 | 0 | 2 |
| After audit verification checks signatures (M5, first slice) | 77 | 997 | 0 | 2 |
| After M3 slice 20 | 78 | 1028 | 0 | 2 |
| After M3 slice 21 | 78 | 1036 | 0 | 2 |
| After M3 slice 22 | 78 | 1040 | 0 | 2 |
| After M3 slice 23 | 78 | 1047 | 0 | 2 |
| After M3 slice 24 | 79 | 1059 | 0 | 2 |
| After M3 slice 25 | 79 | 1063 | 0 | 2 |
| After M3 slice 26 | 79 | 1067 | 0 | 2 |
| After M2 governance proxy access | 80 | 1075 | 0 | 2 |
| After builder audit and zapier contract test | 82 | 1085 | 0 | 2 |
| After the model call gate | 83 | 1098 | 0 | 2 |
| After cache and guardrails moved into the gate | 83 | 1104 | 0 | 2 |
| After the attestor, wizard and control-plane reviews | 85 | 1111 | 0 | 2 |
| After the builder policy decision | 85 | 1116 | 0 | 2 |
| After per-tenant enabled operations | 85 | 1118 | 0 | 2 |
| After reviewed declarations (digests) | 85 | 1120 | 0 | 2 |
| After approved models per tenant | 85 | 1123 | 0 | 2 |
| After measured model usage per tenant | 85 | 1128 | 0 | 2 |
| After the tenant daily token limit | 85 | 1131 | 0 | 2 |
| After the builder's file and command trail | 85 | 1133 | 0 | 2 |
| After the channel review | 85 | 1135 | 0 | 2 |
| After step attempts (M4) | 86 | 1144 | 0 | 2 |
| After holding a workflow for an unknown write outcome (M4) | 86 | 1150 | 0 | 2 |
| After the list of held workflows (M4) | 86 | 1151 | 0 | 2 |
| After lost answers reported as an unknown outcome (M4) | 87 | 1159 | 0 | 2 |
| After one attempt for Temporal writes (M4, stand-in tested) | 88 | 1163 | 0 | 2 |
| After undo results are checked (M4) | 88 | 1167 | 0 | 2 |
| After the held-workflow CLI and the requester check | 88 | 1168 | 0 | 2 |
| After rejection is limited to requests that have not run | 88 | 1168 | 0 | 2 |
| After a held plan cannot be run again | 88 | 1168 | 0 | 2 |
| After the competing-engines test | 88 | 1169 | 0 | 2 |
| After the held-workflow gauges | 88 | 1169 | 0 | 2 |
| After the held list is cut after filtering | 88 | 1170 | 0 | 2 |
| After reconcile by asking (M4) | 89 | 1182 | 0 | 2 |
| After interrupted writes are held at start-up (M4) | 89 | 1188 | 0 | 2 |
| After attempt owners and heartbeats (M4) | 89 | 1193 | 0 | 2 |
| After a workflow is held at an undo with an unknown outcome (M4) | 89 | 1198 | 0 | 2 |
| After an ended workflow is not started again (M4) | 89 | 1200 | 0 | 2 |
| After the conformance check for declared operations (M4) | 90 | 1204 | 0 | 2 |
| After refused steps are recorded redacted | 90 | 1205 | 0 | 2 |
| After the tests of what changes while a workflow is held (M4) | 91 | 1210 | 0 | 2 |
| After a write waits for its audit record (M4/M5) | 92 | 1215 | 0 | 2 |
| After workflows held for a missing audit record are listed and resumed | 92 | 1216 | 0 | 2 |
| After reads are retried only for failures that may pass (M4) | 93 | 1222 | 0 | 2 |
| After cancelling is defined for every workflow state (M4) | 94 | 1228 | 0 | 2 |
| After an undo is not sent while a dependant is still in place (M4) | 95 | 1233 | 0 | 2 |
| After a declared write's provider receipt is kept (M4) | 96 | 1238 | 0 | 2 |
| After a workflow is shown with its attempts (M4) | 96 | 1239 | 0 | 2 |
| After the tests of revocation during retry (M4) | 97 | 1243 | 0 | 2 |
| After the conformance check covers a declared receipt (M4) | 97 | 1244 | 0 | 2 |
| After the GitHub deployment reads as declared operations (M4) | 98 | 1247 | 0 | 2 |
| After fixed headers in a declaration (M4) | 98 | 1249 | 0 | 2 |
| After a commit on an allowlisted artifact (M4) | 98 | 1250 | 0 | 2 |
| After the source commit in the release plan (M4) | 98 | 1255 | 0 | 2 |
| After a target's source repository in the registry (M4) | 98 | 1256 | 0 | 2 |
| After the test of the source commit in the evidence package (M4) | 98 | 1257 | 0 | 2 |
| After the deployment comparison (M4) | 99 | 1261 | 0 | 2 |
| After the test of the retry time limit (M4) | 99 | 1263 | 0 | 2 |
| After the source repository in the release plan (M4) | 99 | 1267 | 0 | 2 |
| After the route test of the registry's source fields (M4) | 99 | 1268 | 0 | 2 |
| After fixed headers in an operation's description (M4) | 99 | 1268 | 0 | 2 |
| After plan, deadline and approval on each attempt (M4) | 100 | 1271 | 0 | 2 |
| After the explicit state of a workflow (M4) | 101 | 1291 | 0 | 2 |
| After the ServiceNow incident operations (M4) | 102 | 1294 | 0 | 2 |
| After a not-empty success condition and the ServiceNow lookup as verify read (M4) | 102 | 1297 | 0 | 2 |
| After the Slack message operation (M4) | 103 | 1300 | 0 | 2 |
| After the conformance command (M4) | 104 | 1306 | 0 | 2 |
| After audit verification of a part of the chain (M5) | 104 | 1307 | 0 | 2 |
| After the audit chain is read in write order (M5) | 104 | 1308 | 0 | 2 |
| After one audit chain for several writers (M5) | 105 | 1310 | 0 | 2 |
| After the command line's workflow changes are audited (M3) | 106 | 1314 | 0 | 2 |
| After audit events of one millisecond list in write order (M5) | 106 | 1315 | 0 | 2 |
| After a cancel is honoured when the step in flight fails (M4) | 106 | 1319 | 0 | 2 |
| After a cancel is honoured when the step in flight is refused for want of approval (M4) | 106 | 1320 | 0 | 2 |
| After a cancel from another process stops the running engine (M4) | 106 | 1322 | 0 | 2 |
| After the engine's state write takes a stored cancel (M4) | 106 | 1323 | 0 | 2 |
| After the 1,000 concurrent audit appends test (M5) | 106 | 1324 | 0 | 2 |
| After transactions take the write lock when they begin (M4) | 107 | 1325 | 0 | 2 |
| After a write's attempt is claimed under one write lock (M4) | 108 | 1326 | 0 | 2 |
| After a workflow's run is claimed in one statement (M4) | 108 | 1326 | 0 | 2 |
| After only the first resolution of a held step is taken (M4) | 108 | 1327 | 0 | 2 |
| After approve, reject and cancel change only the status, conditionally (M4) | 108 | 1330 | 0 | 2 |
| After the killed-process test (M4) | 108 | 1331 | 0 | 2 |
| After the explicit state in the held list and the command line (M4) | 108 | 1332 | 0 | 2 |
| After one workflow of a plan runs at a time (M4) | 108 | 1334 | 0 | 2 |
| After a just-claimed run is not taken for an interrupted one (M4) | 108 | 1335 | 0 | 2 |
| After the audit table is append-only (M5, migration 33) | 109 | 1340 | 0 | 2 |
| After signed audit checkpoints (M5) | 110 | 1346 | 0 | 2 |
| After the checkpoint routes (M5) | 110 | 1346 | 0 | 2 |
| After the audit command exits 1 when verification fails (M5) | 111 | 1349 | 0 | 2 |
| After the owed audit record is written once (M4) | 111 | 1350 | 0 | 2 |
| After the rollback test of migration 33 (M5) | 112 | 1353 | 0 | 2 |
| After a deployment named in the release request is compared (M4) | 113 | 1364 | 0 | 2 |
| After the gated deployment reader (M4) | 114 | 1371 | 0 | 2 |
| After the comparison in the evidence package (M4) | 114 | 1375 | 0 | 2 |
| After the workflow outbox (M4, migration 34) | 116 | 1385 | 0 | 2 |
| After the outbox's first consumer and its purge (M4) | 117 | 1390 | 0 | 2 |
| After the run's fencing token (M4, migration 35) | 118 | 1395 | 0 | 2 |
| After the frozen-process test and the API's answer for a taken-over run (M4) | 119 | 1398 | 0 | 2 |
| After checkpoints kept on a timer (M5) | 120 | 1404 | 0 | 2 |
| After the offline check of kept checkpoints (M5) | 121 | 1411 | 0 | 2 |
| After the export of events that verifies offline (M5) | 121 | 1412 | 0 | 2 |
| After the key-rotation tests (M5) | 122 | 1417 | 0 | 2 |
| After the audit export route (M5) | 122 | 1417 | 0 | 2 |
| After the per-tenant sequence number (M5, migration 36) | 123 | 1422 | 0 | 2 |
| After a tenant's own export (M5) | 123 | 1423 | 0 | 2 |
| After the tenant checkpoint (M5) | 123 | 1423 | 0 | 2 |
| After the tenant's copy and checkpoint from the command line (M5) | 123 | 1424 | 0 | 2 |
| After the verifier's cases (M5) | 124 | 1432 | 0 | 2 |
| After tenant checkpoints kept by the installation (M5) | 125 | 1436 | 0 | 2 |
| After legal holds (M5, migration 37) | 126 | 1440 | 0 | 2 |
| After legal holds from the command line (M5) | 126 | 1441 | 0 | 2 |
| After the recovery procedure and its check (M5) | 127 | 1445 | 0 | 2 |
| After redaction of a failed step's error text (M5) | 128 | 1447 | 0 | 2 |
| After redaction in the logger (M5) | 129 | 1449 | 0 | 2 |
| After redaction of API error answers (M5) | 130 | 1454 | 0 | 2 |
| After redaction of what an error puts in a span (M5) | 131 | 1457 | 0 | 2 |
| After query parameters taken out of automatic spans (M5) | 132 | 1459 | 0 | 2 |
| After the scan of the ledger for secrets (M5) | 133 | 1461 | 0 | 2 |
| After the scan of stored error texts (M5) | 133 | 1462 | 0 | 2 |
| After the correction of stored error texts (M5) | 133 | 1463 | 0 | 2 |
| After "tested" as a dimension of a mapping (M5) | 134 | 1469 | 0 | 2 |
| After the tenant's evidence view (M5) | 135 | 1475 | 0 | 2 |
| After the evidence page in the console (M5) | 135 | 1476 | 0 | 2 |
| After the tenant graph and its traversal (M6) | 136 | 1489 | 0 | 2 |
| After the route for a service's reach (M6) | 137 | 1495 | 0 | 2 |
| After the reach on the release detail page (M6) | 137 | 1495 | 0 | 2 |
| After the reach recorded with a release (M6) | 138 | 1498 | 0 | 2 |
| After business service and sensitivity on a target (M6) | 139 | 1501 | 0 | 2 |
| After the three options set side by side (M6) | 140 | 1506 | 0 | 2 |
| After team, user and agent nodes (M6) | 141 | 1512 | 0 | 2 |
| After policy and evidence nodes (M6) | 142 | 1518 | 0 | 2 |
| After the ownership page (M6) | 142 | 1519 | 0 | 2 |
| After imported graph observations (M6) | 143 | 1525 | 0 | 2 |
| After imported observations are walked (M6) | 143 | 1527 | 0 | 2 |
| After the host commands to import observations (M6) | 143 | 1531 | 0 | 2 |
| After a tenant's view of imported observations (M6) | 143 | 1533 | 0 | 2 |
| After workflow and tool nodes (M6) | 144 | 1540 | 0 | 2 |
| After contracts for three optional outside sources (M6) | 145 | 1549 | 0 | 2 |
| After rate cards and the cost of measured usage (M7) | 146 | 1559 | 0 | 2 |
| After cost per verified outcome (M7) | 147 | 1565 | 0 | 2 |
| After the usage and cost page (M7/M8) | 147 | 1566 | 0 | 2 |
| After the model call ledger (M7) | 148 | 1574 | 0 | 2 |
| After the model cost of one intent (M7) | 148 | 1579 | 0 | 2 |
| After a measurement of the token limit under calls at once (M7) | 149 | 1582 | 0 | 2 |
| After a generated API reference (M8) | 150 | 1586 | 0 | 2 |
| After request schemas in the API reference (M8) | 150 | 1588 | 0 | 2 |
| After schemas on registry, delegation and policy routes (M8) | 150 | 1589 | 0 | 2 |
| After query schemas on two period reads (M8) | 150 | 1590 | 0 | 2 |
| After the workflow limit as a schema (M8) | 150 | 1590 | 0 | 2 |
| After examples in the API reference (M8) | 150 | 1591 | 0 | 2 |
| After the API reference in the console (M8) | 150 | 1593 | 0 | 2 |
| After single model calls on the cost page (M8) | 150 | 1593 | 0 | 2 |
| After a workflow's model cost on the ownership page (M8) | 150 | 1593 | 0 | 2 |
| After a read-only recovery queue page (M8) | 150 | 1594 | 0 | 2 |
| After recording a held step's outcome from the page (M8) | 150 | 1594 | 0 | 2 |
| After the agent inventory read (M8) | 151 | 1600 | 0 | 2 |
| After the agent inventory page (M8) | 151 | 1601 | 0 | 2 |
| After the policy decisions page (M8) | 151 | 1602 | 0 | 2 |
| After the compliance gaps page (M8) | 151 | 1603 | 0 | 2 |
| After the service impact page (M8) | 151 | 1604 | 0 | 2 |
| After the repeatable console browser check (M8) | 151 | 1605 | 0 | 2 |
| After the reach route's query became a schema (M8) | 151 | 1606 | 0 | 2 |
| After one query schema for three graph reads (M8) | 151 | 1607 | 0 | 2 |
| After `GET /audit/events` refuses what it cannot read (M8) | 151 | 1608 | 0 | 2 |
| After the tenant evidence read's query became a schema (M8) | 151 | 1609 | 0 | 2 |
| After the resolve-step and approve bodies were named on their routes (M8) | 151 | 1609 | 0 | 2 |
| After an unreadable request body is refused and kept out of the log | 152 | 1618 | 0 | 2 |
| After five more bodies were named on their routes (M8) | 152 | 1618 | 0 | 2 |
| After the cloud test body became a schema (M8) | 152 | 1619 | 0 | 2 |
| After the channels test body became a schema (M8) | 152 | 1620 | 0 | 2 |
| After the checkpoint check body became a schema (M8) | 152 | 1620 | 0 | 2 |
| After the LLM test route's address handling was measured and pinned | 152 | 1623 | 0 | 2 |
| After the older validation refusal gained a code | 152 | 1623 | 0 | 2 |
| After the Ollama pull body became a schema (M8) | 152 | 1624 | 0 | 2 |
| After seven routes were marked as reading nothing (M8) | 152 | 1625 | 0 | 2 |
| After two wrapped routes were marked as reading nothing (M8) | 152 | 1625 | 0 | 2 |
| After fifty reads were marked as reading nothing (M8) | 152 | 1625 | 0 | 2 |
| After the two compliance reads' query became a schema (M8) | 152 | 1626 | 0 | 2 |
| After the audit verify range became a schema (M8) | 152 | 1626 | 0 | 2 |
| After the integrations search query was named and tested (M8) | 152 | 1627 | 0 | 2 |
| After the integrations tools list refuses a limit it cannot read | 152 | 1628 | 0 | 2 |
| After the ROPA list query became a schema (M8) | 152 | 1628 | 0 | 2 |
| After the settings models query became a schema (M8) | 152 | 1629 | 0 | 2 |
| After the LLM test body became a schema (M8) | 152 | 1631 | 0 | 2 |
| After the Ollama routes said they refuse a url (M8) | 152 | 1631 | 0 | 2 |
| After the first described answer, GET /health (M8) | 153 | 1633 | 0 | 2 |
| After the agent inventory answer was described (M8) | 153 | 1633 | 0 | 2 |
| After the ownership answer was described (M8) | 153 | 1633 | 0 | 2 |
| After the governance answer was described (M8) | 153 | 1633 | 0 | 2 |
| After the observations answer was described (M8) | 153 | 1633 | 0 | 2 |
| After the reach answer was described (M8) | 153 | 1633 | 0 | 2 |
| After the tenant evidence answer was described (M8) | 153 | 1633 | 0 | 2 |
| After the two catalog answers were described (M8) | 153 | 1633 | 0 | 2 |
| After the release list and detail answers were described (M8) | 153 | 1633 | 0 | 2 |
| After the release outcomes and options answers were described (M8) | 153 | 1633 | 0 | 2 |
| After the release evidence answer was described (M8) | 153 | 1633 | 0 | 2 |
| After the tenant policy answers were described (M8) | 153 | 1633 | 0 | 2 |
| After the model calls answer was described (M8) | 153 | 1633 | 0 | 2 |
| After the usage cost answer was described (M8) | 153 | 1633 | 0 | 2 |
| After the declared operations and usage answers were described (M8) | 153 | 1633 | 0 | 2 |
| After the release write answers were described (M8) | 153 | 1633 | 0 | 2 |
| After the policy write answers were described (M8) | 153 | 1633 | 0 | 2 |
| After three tenant registry read answers were described (M8) | 153 | 1633 | 0 | 2 |
| After the registry events and agent credentials answers were described (M8) | 153 | 1633 | 0 | 2 |
| After the proposals and role change answers were described (M8) | 153 | 1633 | 0 | 2 |
| After the proposal decision answers were described (M8) | 153 | 1633 | 0 | 2 |
| After the user and agent write answers were described (M8) | 153 | 1633 | 0 | 2 |
| After the target, agent record and credential write answers were described (M8) | 153 | 1633 | 0 | 2 |
| After the delegation answers were described (M8) | 153 | 1633 | 0 | 2 |
| After the cost per verified outcome answer was described (M8) | 153 | 1633 | 0 | 2 |
| After the tenant checkpoint answer was described (M8) | 153 | 1633 | 0 | 2 |
| After the approvals inbox answer was described (M8) | 153 | 1634 | 0 | 2 |
| After the tenant workflows and audit copy answers were described (M8) | 153 | 1634 | 0 | 2 |
| After the installation audit answers were described (M8) | 153 | 1634 | 0 | 2 |
| After the feature flag, settings and fallbacks answers were described (M8) | 153 | 1634 | 0 | 2 |
| After the policy rules answer was described (M8) | 153 | 1635 | 0 | 2 |
| After the DPIA template, identity health and channel status answers were described (M8) | 153 | 1635 | 0 | 2 |
| After the workflow, plan and model cost answers were described (M8) | 153 | 1635 | 0 | 2 |
| After the held workflows answer was described (M8) | 153 | 1635 | 0 | 2 |
| After the intent and step finding answers were described (M8) | 153 | 1635 | 0 | 2 |
| After the cancel answer was described (M8) | 153 | 1635 | 0 | 2 |
| After the simulation answers were described (M8) | 153 | 1635 | 0 | 2 |
| After the records of processing answers were described (M8) | 153 | 1635 | 0 | 2 |
| After the audit events answer was described (M8) | 153 | 1635 | 0 | 2 |
| After the metrics answer was described as text (M8) | 153 | 1635 | 0 | 2 |
| After the tool adapter answers were described (M8) | 153 | 1635 | 0 | 2 |
| After the integration catalog answers were described (M8) | 153 | 1635 | 0 | 2 |
| After the reference's own answer and the models list were described (M8) | 153 | 1635 | 0 | 2 |
| After the intent and plan answers were described through a stand-in model (M8) | 153 | 1635 | 0 | 2 |
| After the execute answer was described for a plan that waits (M8) | 153 | 1635 | 0 | 2 |
| After the installation's model usage answer was described (M8) | 153 | 1635 | 0 | 2 |
| After the channel test answer was described and the undescribed routes were listed with reasons (M8) | 153 | 1635 | 0 | 2 |
| After the approval route's answer was described by a rejection (M8) | 153 | 1635 | 0 | 2 |
| After an approval was given through the API with a stand-in step executor (M8) | 153 | 1635 | 0 | 2 |
| After the resume answer was described (M8) | 153 | 1635 | 0 | 2 |
| After the model connection test answer was described (M8) | 153 | 1635 | 0 | 2 |
| After the five Ollama answers were described (M8) | 153 | 1635 | 0 | 2 |
| After the integration health answer was described (M8) | 153 | 1635 | 0 | 2 |
| After the two cloud answers were described (M8) | 153 | 1635 | 0 | 2 |
| After who reads a connection test's record was pinned (M8) | 153 | 1635 | 0 | 2 |
| After fourteen more request examples (M8) | 153 | 1635 | 0 | 2 |
| After every request body had an example (M8) | 153 | 1635 | 0 | 2 |
| After the 401 and 403 bodies were described (M8); two runs of three, see the note on `tests/e2e/governed-release.test.ts` | 153 | 1636 | 0 | 2 |
| After the 400 body was described (M8) | 153 | 1637 | 0 | 2 |
| After the reference page showed what a refusal answers (M8) | 153 | 1637 | 0 | 2 |
| After where a tenant's registry records are handed out was pinned (M5) | 153 | 1637 | 0 | 2 |
| After the demonstration started its children again on a new port when one was taken (M0) | 154 | 1644 | 0 | 2 |
| After the app could be told which address to listen on (M0) | 155 | 1648 | 0 | 2 |
| After seven test files started the policy engine through one helper (M0) | 155 | 1648 | 0 | 2 |
| After the demonstration's command stopped its children when told to end (M0) | 156 | 1650 | 0 | 2 |
| After the governance proxy read the listen address too (M0) | 156 | 1652 | 0 | 2 |
| After the two servers' answer to an unlisted origin was pinned (M0) | 156 | 1653 | 0 | 2 |
| After the tests and scripts were type-checked, 38 errors to none (M0) | 156 | 1653 | 0 | 2 |
| After the lint covered tests and scripts, 27 errors to none (M0) | 156 | 1653 | 0 | 2 |
| After the proxy refused non-text tokens and unnamed estimates (M2) | 156 | 1658 | 0 | 2 |
| After the proxy's read routes refused malformed query values (M2) | 156 | 1660 | 0 | 2 |
| After the application's declared query values were swept, 67 requests (M8) | 156 | 1661 | 0 | 2 |
| After the governance proxy was run whole in a test (M2) | 157 | 1664 | 0 | 2 |
| After the proxy kept an audit event for every outcome (M2) | 158 | 1671 | 0 | 2 |
| After a refused intent left an audit event (M3) | 158 | 1681 | 0 | 2 |
| After a denied intent could not be planned, and refused plans and runs left events (M3) | 158 | 1683 | 0 | 2 |
| After each refused step was checked for its event (M3) | 158 | 1689 | 0 | 2 |
| After refused approvals and decisions were recorded (M3) | 158 | 1689 | 0 | 2 |
| After refused resolve, resume and cancel requests were recorded (M3) | 158 | 1691 | 0 | 2 |
| After refused executions and reconciles of a governed release were recorded (M3) | 158 | 1691 | 0 | 2 |
| After requests turned away at the door were counted by reason (M3) | 158 | 1692 | 0 | 2 |
| After the page of refusal records and its test (M3) | 159 | 1696 | 0 | 2 |
| After separation-of-duties refusals in the tenant registry were recorded (M2) | 159 | 1698 | 0 | 2 |
| After refused policy approvals and delegations were recorded (M2) | 159 | 1698 | 0 | 2 |
| After a feature flag change was recorded before it is made (M2) | 159 | 1702 | 0 | 2 |
| After pulling and deleting a local model was recorded before Ollama is asked (M2) | 159 | 1706 | 0 | 2 |
| After the Dashboard was filled from the audit record, with a dash when nothing is counted (M8) | 160 | 1719 | 0 | 2 |
| After the Dashboard's four states joined the console check (M8; console check 44 visits, 0 failures) | 160 | 1719 | 0 | 2 |
| After the first page took the shared menu, sign-in and a reworked Dashboard (M8; console check 46 visits, 0 failures) | 160 | 1727 | 0 | 2 |
| After the Settings page took the shared look and fits a phone (M8; console check 48 visits, 0 failures) | 160 | 1727 | 0 | 2 |
| After the Settings page was traced: the server's configuration shown, a real test, no key kept (M8) | 161 | 1743 | 0 | 2 |
| After the cog opened the Settings page and the old panel stopped being loaded (M8; console check 48 visits, 0 failures) | 161 | 1744 | 0 | 2 |
| After the setup wizard's check step asked the server and the wizard took the shared look (M8; console check 50 visits, 0 failures) | 161 | 1754 | 0 | 2 |

The 2 skipped tests are the FIPS provider tests, which need an OpenSSL FIPS
provider that this machine does not have. Tests that need OPA are skipped
when no `opa` binary is found; they ran here.

Baseline coverage (M0, `npm run test:coverage`): 41.8% statements, 37.84%
branches, 41.11% functions, 42.01% lines. Not re-measured after M1.

## Ground truth found in the existing code

Verified by reading the code at `main` `b59b5a3`. "Open" means M1 did not
change it; the governed release path does not use it.

| Finding | Where | Test | Status |
|---|---|---|---|
| A workflow step with no executor was reported `completed` with `outputs: {mock: true}` and charged its estimated cost; a compensation with no executor was logged as completed | `src/workflow/index.ts` (step execution, compensation), `src/workflow/temporal/activities.ts` | `tests/workflow/missing-executor.characterization.test.ts` | **Closed in M3 slice 1.** The step fails with `executor_unavailable`, nothing is charged, and a compensation that did not run or failed is written on the workflow as `compensation_incomplete` |
| Executor handlers `shell`, `file`, `database`, `aws`, `github`, `notification` returned canned successes; `zapier` returned a `completed` step when unconfigured or when its answer said it failed; an adapter with no handler was replaced by a configured fallback after the plan had been authorized | `src/executor/index.ts`, classified in `src/executor/capabilities.ts` | `tests/executor/handler-capabilities.test.ts` | **Closed in M3 slice 2.** `simulation_only`, `capability_unavailable`, a failed step, and no substitution |
| `POST /plans/:planId/execute` started a workflow with `skipApproval: true` when the plan did not require approval, so a step that itself needed approval ran without one | `src/api/routes.ts`, `src/workflow/index.ts` | `tests/executor/authorized-step.test.ts` | **Closed in M3 slice 4** for the native engine: the route no longer passes it, the engine no longer honours it for a step that needs approval, and the step gate refuses with `approval_required`. The Temporal workflow code still reads the option; the gate in its worker refuses the step all the same (not run against Temporal) |
| `POST /workflows/:id/approve` refused self-approval but bound to no plan, and the approval was only a status change | `src/api/routes.ts`, `src/workflow/approval-records.ts` | `tests/executor/authorized-step.test.ts`, `tests/api/routes-auth.test.ts` | **Closed in M3 slice 4.** Each approval is recorded and signed with the workflow, the plan's checksum, the approver and a 24-hour expiry, and is checked before every step that needs one (PLAN A5, A7) |
| An approved workflow re-paused at a step that itself required approval, so it could never finish | `src/workflow/index.ts` | `tests/executor/authorized-step.test.ts` | **Closed in M3 slice 4** for the native engine: a recorded approval for the workflow and plan covers its steps |
| `workflow approve` in the CLI approves as `cli-user` with no authentication | `src/cli/index.ts` | — | Narrowed (M3). It records no approval, and now each of `approve`, `reject` and `cancel` writes an audit event under the actor `cli-user` with an action ending `_cli` (`src/cli/workflow-actions.ts`, `tests/cli/workflow-actions.test.ts`); before, none of the three wrote one. Still open: the command has no signed-in identity, so the event says where the change was made, not who made it. The new `aegis release` commands go through the API |
| `AuditLedger.verifyChain` checked only `previous_event_hash` linkage, ignored its range arguments, rechecked no content or signature | `src/audit/index.ts` | `tests/audit/ledger-record.test.ts` | Closed in two parts: signatures are verified (M5 first slice) and the range arguments are honoured (M5 second slice). The chain is read and continued in the order events were written, no longer by timestamp (M5 third slice) |
| Compensation in the local engine is unverified and continues on failure | `src/workflow/index.ts` | — | Partly closed (M4): an undo's result is checked, one with an unknown outcome holds the workflow, a completed one is not repeated. What an undo did at the provider is still not verified |
| `src/governance/` was excluded from type checking and had 5 type errors | `tsconfig.json` | `tests/governance/governance-compiles.test.ts` | Fixed in M0 |
| README quick start named scripts that do not exist | `README.md` | — | Fixed in M0 |
| JWT principals carry `sub` and `roles` only; there is no tenant claim | `src/api/auth.ts` | `tests/release/registry.test.ts` | Tenant comes from `governed_principals`, now managed through the tenant registry. Roles still come from the token, not the registry (open, M2) |

## PLAN.md crosswalk

| Brief milestone | PLAN.md tasks it advances | State |
|---|---|---|
| M0 reproducible foundation | F-series follow-ups | Done |
| M1 governed release | A5 (approval carries a verified approver, bound to the plan), A7 (approvals API and minimal UI) for this workflow only; E1/E2 in miniature (append-only, hash-linked, signed records with an offline verifier, per operation) | Done for one workflow, local integration |
| M2 identity, agent registry, tenants | A8 (suspension), F9 follow-up | In progress. Done: registry API and CLI, agent and tenant suspension blocking an approved release, change events, registry facts published to OPA and looked up by the policy, roles held in the registry (token and registry must both grant a role), retiring principals, a second administrator for removing the admin role or retiring a user, agent credentials (optional per agent), registry records in the evidence package, the agent record and lifecycle (registered, approved, active; review dates; inventory-only; autonomy ceiling; budget). scoped delegation grants (expiry, two levels, revocation that carries down, effective scope by intersection). sign-in through one OpenID Connect provider with a local test issuer (local integration tested; not tried against a real provider). tenant scoping of records of processing, intents, plans, simulations, workflows and audit events. a separate installation-operator duty for installation settings, and registry role checks on the older routes. the separate duties the brief names (operator, approver, policy author, auditor as `assessor`, tenant administrator, plus installation operator), with a tenant policy that only a policy author proposes and someone else approves. the tenant written on intents, plans, workflows and audit events, and per-tenant release counters. The separate governance proxy is closed to all but installation operators and agents holding its tokens (not tenant-scoped; see `tenant-isolation.md`). Not done, from the brief's M2: a run against Temporal (see `tenant-isolation.md`; isolation is not claimed), enforcement of approved models and data classes, sign-in tried against a real OpenID Connect provider, agent credentials tied to workload identity |
| M3 single execution boundary | A1, A2, A6 | In progress. Slices 1–2 done: no made-up success when there is no step executor (native engine and Temporal activity), incomplete compensation recorded on the workflow, stand-in handlers refused (`simulation_only`), missing handlers typed (`capability_unavailable`), no adapter substitution after authorization; slice 3: one gate before every workflow step (stored plan and checksum, intent not denied, tenant active), used by the API, CLI, channels and the Temporal worker, with a test that fails on a call site that skips it; slice 4: workflow approvals recorded, signed, bound to the plan's checksum and a 24-hour expiry, and required at the gate; slice 5: a policy decision per step (`aegis.step`), fail closed. slice 6: the decision and any refusal code written on the step's signed audit event. slice 7: the planner's prompt names the adapters that act and a plan warns about each step that cannot. slice 8: every policy names its revision in each decision, and the step's audit event records it. slice 9: an `http` or `webhook` answer outside 2xx fails the step. slice 10: manifests for `http` and `webhook` (operations, parameter schema, effect), parameters validated just before use, and the operation's own effect put to the policy. slice 11: `REQUIRE_APPROVAL` is accepted from a policy as a spelling of `AWAIT_APPROVAL`. slice 12: a write through a generic adapter needs a recorded approval. slice 13: the step policy's rules are listed by `GET /policy/rules`, and the end-to-end test (real application, real OPA) checks the decision recorded on a step's audit event. slice 14: a workflow held for approval at a step waits there and resumes once approved, without undoing or repeating earlier steps. slice 15: undoing a step is put to the policy too (not held for approval; a deny or no answer stops it). slice 16: a step held for approval is recorded in the audit log as `approval_requested`, not `step_failed`. slice 17: `zapier` is listed in the manifests at *planned* maturity as one write that can reach anywhere, so a Zapier step waits for a recorded approval. slice 18: the CLI says that it records no approval, the entry points that do are listed in `execution-paths.md`, and a test fails if another file starts writing approval records. slice 19: the approve route answers with the approval as recorded (plan checksum, expiry) and its audit event's hash covers them. slice 20: named operations an installation declares (`op:<id>`: fixed origin, method and path, typed parameters, an optional declared success value that catches a 2xx carrying an application error), offered to the planner by name and decided by policy as writes with a fixed destination. slice 21: a named operation can authenticate with a secret read from a mounted file on each call (ADR 0002); the value is kept out of plans, parameters, policy requests, outputs, logs, audit events and the database, each tested. slice 22: the step policy is told what a named operation carries, from its declaration, and holds a credentialed write for approval unless the plan's tenant trusts that operation by name (a two-person tenant policy change). slice 23: an ALLOW can carry obligations (`max_output_bytes` on reads, `hash_outputs` for operations declared with a sensitive data class); the gate meets them, records them on the audit event, and does not run a step under one it does not know. slice 24: the cloud connection tests are behind their own gate, with an `aegis.connect` decision and an audit event per attempt. slice 25: the channel test no longer reports unchecked credentials as a success, and the SSH port test keeps the egress address rules. slice 26: the Docker API and Kubernetes API tests go through the egress guard. Then: the app builder records an audit event before a build and on a stop; the `zapier` adapter has a contract test against a loopback stand-in (still `planned`: not run against Zapier). Then: every prompt sent for intent parsing, planning or a build is decided by the new `aegis.model` policy and recorded (`execution-paths.md`, "Behind the model call gate"); stand-in providers only, no real model endpoint contacted. Not done, from the brief's M3: declarations per tenant with a review step; a contract test for `zapier`; a run against Temporal; the paths listed as not behind the gate in `execution-paths.md` |
| M4 durable workflows and connectors | A5, E4 | In progress (native engine: attempts, hold, resolution, reconcile by asking, interrupted writes held at start-up, attempt owner and heartbeat, hold at an undo, conformance check for declared operations, audit record before a write, classified retries, cancel rules, undo order by dependency, provider receipt; GitHub deployment reads, ServiceNow incidents and a Slack message as declared operations against fixtures, fixed headers, source commit and repository in the registry and the plan, a deployment named in the release request is read after verification through the step policy, compared with the registry's commit, recorded and carried in the evidence package (against a local stand-in for the source host only); across processes on one database: a run and a write's attempt are each claimed atomically, one workflow of a plan runs at a time, only the first resolution of a held step is taken, approve, reject and cancel are conditional status changes, a cancel given to another process stops the running engine, tested with real processes including one killed in the middle of a write; an outbox of status changes written with the change and handed out at least once, in order, under a lease with a fencing token, consumed in the running application by a counter of status changes on the metrics page, with old delivered rows purged, and nothing delivered outside the process; a fencing token on each run, so that an engine that stalled and was taken over stores and sends nothing more (tested with two engines in one process and with a runner process frozen by SIGSTOP); no token sent to a provider, no GitHub writes, no Temporal run) |
| M5 evidence and compliance | E1–E9 | Thirty-two slices, all on the existing audit ledger: verification checks each event's signature as well as the chain links, can check a part of the chain between two events, and reads the chain in write order; the ledger stays one chain when several processes write (tested with 1,000 appends from four processes); the event list is stable within one millisecond; the table is append-only (migration 33); signed checkpoints show events removed from the end (command line and two routes), and are kept in a directory on a timer when one is configured, with no new checkpoint kept of a ledger that has lost events; a directory of kept checkpoints is checked with public keys alone, with no database or key store (`aegis audit --verify-checkpoints`), and so is an export of the events themselves, also against a kept checkpoint (`aegis audit --export`, `--verify-export`, and `GET /audit/export` for the installation's administrators, which records who took the copy). Key rotation in the middle of a ledger is tested through all of these. Each tenant's events carry the tenant's own signed sequence number (migration 36), checked by verification, and a tenant can take a copy of its own events that verifies by itself (`GET /tenant/audit/export`), and against its own signed checkpoint, which shows events missing from the copy's end (`GET /tenant/audit/checkpoint`); both from the command line (`aegis policy audit-export`, `audit-checkpoint`). The checkpoint keeper keeps each tenant's checkpoints too, and the offline check of the directory covers them. Not built: a trust root outside the installation, checkpoints sent anywhere outside the host, retention and legal holds, the compliance dimensions; M1's per-operation timeline should be folded into the E1 store, not kept as a second ledger |
| M6 operational graph | (none in PLAN.md) | First slice: a tenant's service dependency graph read from the registry, and a bounded traversal that reports circles, limits and unknowns ([operational-graph.md](./operational-graph.md)). Read through `GET /tenant/graph/services/:service/reach` recorded once with each release's simulation and shown on the release detail page, with the business service and sensitivity a tenant records on its targets. Release, defer and staged rollout are set side by side from that reading, without a score. Teams, users and agents with OWNS and DELEGATES_TO are read through `GET /tenant/graph/ownership`; policy revisions and release evidence with GOVERNED_BY and EVIDENCES through `GET /tenant/graph/governance`; both are shown on the console's ownership page. Observations from an outside source can be imported by the host's operator (`aegis graph import`; a synthetic fixture only) and are walked while inside their window; a tenant reads its own through `GET /tenant/graph/observations` and the ownership page. Workflows and the tools their plans name are read through `GET /tenant/graph/workflows`. Three optional outside sources have an inbound contract and a fixture each ([outside-sources.md](./outside-sources.md)); none is connected. No comparison of options yet |
| M7–M10 | WS3, WS4, WS5, benchmarks | Not started |

## Migration status

| Version | Name | Type | Rollback |
|---|---|---|---|
| 9 | `governed_release` | Additive: 6 tables, 4 triggers. No existing table changed. | Steps in `governed-release.md` (runbook) and in the migration comment in `src/core/database.ts` |
| 10 | `tenant_registry` | Additive: 2 tables, 2 triggers, one nullable column (`governed_principals.owner_id`). | Drop the two `registry_events` triggers, drop `registry_events` and `tenants`, delete `schema_version` row 10. The column can stay. Steps in the migration comment |

## Public surface added (additive; nothing removed or changed)

- Routes: `POST /operations/releases`, `GET /operations`, `GET /operations/outcomes`, `GET /operations/:id`, `GET /approvals/inbox`, `POST /operations/:id/decision`, `POST /operations/:id/execute`, `POST /operations/:id/reconcile`, `GET /operations/:id/evidence`.
- Behaviour change on an existing route: `POST /plans/:planId/execute` answers `409 governed_plan` for plans created by the governed release service (no such plans existed before).
- CLI: `aegis release …`, `aegis keys export`. The CLI entry now uses `parseAsync`.
- Config: `GOVERNED_RELEASE_ENABLED`, `RELEASE_SERVICE_URL`, `RELEASE_SERVICE_TOKEN`, `RELEASE_APPROVAL_TTL_SECONDS`, `RELEASE_WRITE_TIMEOUT_MS`, `RELEASE_VERIFY_WINDOW_MS`.
- npm script: `demo:governed-release`. No dependency was added.
- `Executor.listHandlers()`.
- API reference: an operation that reads no body and no query carries `"x-request": "none"` (59 operations); exported `readsNothing()` beside `accepts()`.
- Every route whose refusal is the central `Validation error` answer: the answer gained `code: validation_error` beside `error`, `details` and `requestId`.
- Every route: a request body the server cannot read is answered 400 `validation_error`, 413 `body_too_large` or 415 `unsupported_body` where it was answered 500; these answers now carry a `requestId`.
- `answers(schema, statuses, mediaType)` takes an optional third argument, the media type of an answer that is not JSON; a route fact carries `responseMediaType`. The reference shows a 200 `text/plain` response for `GET /metrics`.
- The reference shows a body for the 400 of each of its 51 operations that have one; `src/api/openapi.ts` exports `BadRequestAnswerSchema`.
- The reference shows a body for the 401 and the 403 of every guarded operation; `src/api/openapi.ts` exports `UnauthorizedAnswerSchema`, `RoleRefusalSchema`, `TenancyRefusalSchema` and `ForbiddenAnswerSchema`.
- The reference shows a 200 response for `GET /cloud/status` and `POST /cloud/test`.
- The reference shows a 200 response for `GET /integrations/health`.
- The reference shows a 200 response for each of the five `/settings/ollama` routes.
- The reference shows a 200 response for `POST /settings/test-llm`.
- The reference shows a 200 response for `POST /workflows/:workflowId/resume`.
- The reference shows a 200 response for `POST /workflows/:workflowId/approve`.
- The reference shows a 200 response for `POST /channels/test`.
- The reference shows a 200 response for `GET /settings/model-usage`.
- The reference shows a 201 response for `POST /plans/:planId/execute`.
- The reference shows a 201 response for `POST /intents` and `POST /intents/:intentId/plan`. New test helper `tests/helpers/standin-model.ts` (not part of the application).
- The reference shows a 200 response for `GET /openapi.json` and `GET /settings/models`.
- The reference shows a 200 response for `GET /integrations/tools`, `GET /integrations/tools/:toolId` and `GET /integrations/search`.
- The reference shows a 200 response for `GET /registry/adapters` and `GET /registry/adapters/:adapterId`.
- The reference shows a 200 response for `GET /audit/events`.
- Exported `RopaRecordAnswerSchema` and `RopaRecordsAnswerSchema`; the reference shows a 201 response for `POST /compliance/ropa` and a 200 response for `GET /compliance/ropa` and `GET /compliance/ropa/:ropaId`.
- The reference shows a 200 response for `POST /plans/:planId/simulate` and `GET /simulations/:simulationId`.
- The reference shows a 200 response for `POST /workflows/:workflowId/cancel`.
- The reference shows a 200 response for `GET /intents/:intentId` and `POST /workflows/:workflowId/resolve-step`.
- The reference shows a 200 response for `GET /workflows/held`.
- Exported `IntentModelCostAnswerSchema` and `WorkflowModelCostAnswerSchema`; the reference shows a 200 response for `GET /workflows/:workflowId`, `GET /workflows/:workflowId/model-cost`, `GET /plans/:planId` and `GET /intents/:intentId/model-cost`.
- The reference shows a 200 response for `GET /compliance/dpia/templates`, `GET /compliance/dpia/templates/:templateId`, `GET /health/identity` and `GET /channels/status`.
- The reference shows a 200 response for `GET /policy/rules`.
- The reference shows a 200 response for `GET /feature-flags`, `GET /settings` and `GET /integrations/fallbacks`, and a 201 for `POST /feature-flags`.
- Exported `AuditCheckpointAnswerSchema`, `CheckpointCheckAnswerSchema`, `AuditExportAnswerSchema`, `LegalHoldsAnswerSchema` and `OneLegalHoldAnswerSchema`; the reference shows a 200 response for `GET /audit/checkpoint`, `/audit/export`, `/audit/verify`, `/audit/holds`, `POST /audit/checkpoint/check` and `POST /audit/holds/:holdId/release`, and a 201 for `POST /audit/holds`.
- Exported `WorkflowsAnswerSchema` and `TenantAuditExportAnswerSchema`; the reference shows a 200 response for `GET /tenant/graph/workflows` and `GET /tenant/audit/export`.
- The reference shows a 200 response for `GET /approvals/inbox`.
- Exported `TenantCheckpointAnswerSchema`; the reference shows a 200 response for `GET /tenant/audit/checkpoint`.
- Exported `OutcomeCostAnswerSchema`; the reference shows a 200 response for `GET /operations/outcomes/cost`.
- Exported `OneGrantAnswerSchema` and `GrantsAnswerSchema`; the reference shows a 200 response for `GET /delegations` and `POST /delegations/:grantId/revoke`, and a 201 for `POST /delegations`.
- Exported `TargetPutAnswerSchema`, `AgentRecordAnswerSchema`, `CredentialIssuedAnswerSchema` and `CredentialRevokedAnswerSchema`; the reference shows a 200 response for `PUT /tenant/targets`, `POST /tenant/agents/:agentId/approve`, `/activate` and `/credentials/:credentialId/revoke`, and a 201 for `POST /tenant/agents/:agentId/credentials`.
- Exported `OnePrincipalAnswerSchema`, `AgentPutAnswerSchema` and `RetiredAnswerSchema`; the reference shows a 201 response for `POST /tenant/users`, a 201 and a 200 for `PUT /tenant/agents`, a 200 for `POST /tenant/principals/:principalId/suspend` and `/reactivate`, and a 200 and a 202 for `/retire`.
- Exported `ProposalConfirmedAnswerSchema` and `ProposalRejectedAnswerSchema`; the reference shows a 200 response for `POST /tenant/proposals/:proposalId/confirm` and `/reject`.
- Exported `ProposalsAnswerSchema` and `RolesSetAnswerSchema`; the reference shows a 200 response for `GET /tenant/proposals`, and a 200 and a 202 response for `PUT /tenant/principals/:principalId/roles`.
- Exported `RegistryEventsAnswerSchema` and `AgentCredentialsAnswerSchema`; the reference shows a 200 response for `GET /tenant/registry-events` and `GET /tenant/agents/:agentId/credentials`.
- Exported `PrincipalsAnswerSchema`, `AgentAnswerSchema` and `TargetsAnswerSchema`; the reference shows a 200 response for `GET /tenant/principals`, `GET /tenant/agents/:agentId` and `GET /tenant/targets`.
- Exported `OneChangeAnswerSchema` and `ChangeApprovedAnswerSchema`; the reference shows a 201 response for `POST /tenant/policy/changes` and a 200 response for its `/approve` and `/reject`.
- `answers(schema, statuses)` takes the statuses an answer comes with; the reference shows a 201 and a 200 response for `POST /operations/releases` and a 200 response for `POST /operations/:operationId/decision`, `/execute` and `/reconcile`.
- Exported `DeclaredOperationsAnswerSchema` and `ModelUsageAnswerSchema`; the reference shows a 200 response for `GET /tenant/operations` and `GET /tenant/model-usage`.
- Exported `UsageCostAnswerSchema`; the reference shows a 200 response for `GET /tenant/model-usage/cost`.
- Exported `ModelCallsAnswerSchema`; the reference shows a 200 response for `GET /tenant/model-calls`.
- Exported `TenantPolicyAnswerSchema` and `PolicyChangesAnswerSchema`; the reference shows a 200 response for `GET /tenant/policy` and `GET /tenant/policy/changes`.
- Exported `EvidenceAnswerSchema`; the reference shows a 200 response for `GET /operations/:operationId/evidence`.
- Exported `OutcomesAnswerSchema` and `OptionsAnswerSchema`; the reference shows a 200 response for `GET /operations/outcomes` and `GET /operations/:operationId/options`.
- Exported `OperationViewSchema`; the reference shows a 200 response for `GET /operations` and `GET /operations/:operationId`.
- Exported `ControlsAnswerSchema` and `GapsAnswerSchema`; the reference shows a 200 response for `GET /compliance/controls` and `GET /compliance/gaps`.
- Exported `TenantEvidenceAnswerSchema`; the reference shows a 200 response for `GET /tenant/compliance/evidence`.
- Exported `ReachAnswerSchema`; the reference shows a 200 response for `GET /tenant/graph/services/:service/reach`.
- Exported `ObservationsAnswerSchema`; the reference shows a 200 response for `GET /tenant/graph/observations`.
- Exported `GovernanceAnswerSchema`; the reference shows a 200 response for `GET /tenant/graph/governance`.
- Exported `OwnershipAnswerSchema`; the reference shows a 200 response for `GET /tenant/graph/ownership`.
- Exported `AgentInventorySchema`; the reference shows a 200 response for `GET /tenant/agents`.
- Exported `answers(schema)` and `HealthResponseSchema`; the reference shows a 200 response for `GET /health` and `"x-refuses"` on five Ollama routes; the reference page has an Answer column.
- `POST /settings/test-llm` answers 400 `validation_error` where it answered 500: a `provider` that is not one of the five.
- `GET /integrations/tools` answers 400 `validation_error` where it answered 500: a `limit` that is not a number or is an object.
- `GET /audit/events` answers 400 `validation_error` where it answered 500: a `limit` or `offset` that is not a number, or a `startTime`, `endTime`, `intentId` or `workflowId` given twice or as an object. Nothing it accepted before is refused.
- M8 console browser check: npm script `check:console` (`scripts/console-check.ts`). No dependency was added; it uses a Playwright already on the machine and exits 2 when there is none.
- M8 service impact page: `/impact.html` and a link to it on every console page. No route was added.
- M8 compliance gaps page: `/gaps.html` and a link to it on every console page. No route was added.
- M8 policy decisions page: `/policy.html` and a link to it on every console page. No route was added.
- M8 agent inventory page: `/agents.html` and a link to it on every console page.
- M8 agent inventory: route `GET /tenant/agents` (administrator); `TenantRegistry.listAgents`; exports `agentInventory` and its types.
- M2 agent records: routes `GET /tenant/agents/:id`, `POST /tenant/agents/:id/approve|activate`; optional record fields on `PUT /tenant/agents`, which now also returns `record`; reason codes `agent_not_active`, `agent_not_governed`, `agent_review_overdue`, `autonomy_exceeded`, `over_agent_budget`; CLI `tenant agent|approve-agent|activate-agent`; migration 14. Behaviour change: an agent registered through the API cannot act until approved and activated.
- M2 delegation: routes `POST|GET /delegations`, `POST /delegations/:grantId/revoke`; CLI `delegation grant|list|revoke`; `delegationGrantId` in the `release_requested` record; `grants` per agent in the published registry; migration 15.
- M2 OIDC: settings `OIDC_ISSUER_URL`, `OIDC_JWKS_FILE`, `OIDC_ROLES_CLAIM`, `OIDC_SUBJECT_CLAIM`; CLI `token local-issuer`; `AuthSettings.algorithm` may now be `OIDC`. No new dependency.
- M2 tenant scoping: `tenantId` on `POST /compliance/ropa` is now optional for a registered caller and refused if it names another tenant; `AuditQuery.tenantId`. Behaviour change once the registry holds anyone: callers it does not know get 403 on `/intents*`, `/plans*`, `/simulations/*`, `/workflows*`, `/audit/events`, `/compliance/ropa*`, and another tenant's records answer 404. A single-tenant installation with no registry is unchanged.
- M2 operator duty: setting `AEGIS_HOST_OPERATORS`; error codes `installation_operator_required`, `role_missing`, `unknown_principal` on the older routes. Behaviour change once the registry holds anyone: a tenant administrator no longer reaches `/settings*`, `/feature-flags`, `/cloud/*`, `/channels/*`, `/build*`, `/metrics`, `/health/identity`.
- M2 tenant column: migration 16 (`tenant_id` on `intents` and `audit_events`); optional `tenantId` on audit events (signed when present) and on `AuditEventInput`; `verifyChain` takes a tenant; for a registered caller `GET /audit/verify` reports the caller's own event count.
- M2 tenant policy: role `policy_author` (token and registry); routes `GET /tenant/policy`, `GET|POST /tenant/policy/changes`, `POST /tenant/policy/changes/:id/approve|reject`; CLI `policy show|propose|approve|reject`; `policy` in the published registry; rules `release-deny-tenant-freeze`, `release-deny-over-tenant-cost-limit` (policy revision 2026-12-27.3); migration 17.
- M2 below the API: migration 18 (`tenant_id` on `plans` and `workflows`); metric family `aegis_release_events_by_tenant_total{tenant,event}`; `MetricsRegistry.incLabelled`.
- M3 slice 1: `StepExecutionResult.errorCode` (`executor_unavailable`), exported `EXECUTOR_UNAVAILABLE`; workflow `error` may now carry `compensation_incomplete: …`. Behaviour change: a workflow run with no step executor now fails instead of completing.
- M3 slice 2: `StepUnavailableError`; error codes `simulation_only`, `capability_unavailable`; counter `aegis_tool_simulation_only_refused_total`. Behaviour changes: a step on a stand-in adapter fails instead of completing; no fallback adapter is substituted at execution (`fallbackApplied` is always false); a Zapier answer with `success: false` fails the step.
- M3 slice 3: `src/executor/authorized-step.ts` (`authorizedStepExecutor`, `stepRefusal`); step error codes `plan_mismatch`, `policy_denied`, `tenant_not_active`; counter `aegis_step_authorization_refused_total`. Behaviour changes: a workflow step that differs from the stored plan, belongs to a denied intent or to a suspended tenant fails instead of running.
- M3 slice 4: `src/workflow/approval-records.ts` (`recordWorkflowApproval`, `usableWorkflowApproval`, 24-hour `WORKFLOW_APPROVAL_TTL_MS`); migration 19 (`plan_checksum` on `approvals`); step error code `approval_required`. Behaviour changes: `POST /plans/:planId/execute` no longer skips step approvals; an approval older than 24 hours, or given before the plan changed, no longer counts; an approved workflow now runs its approval-required steps instead of pausing again.
- M3 slice 5: Rego package `aegis.step` (`src/governance/policy/opa/step.rego`), 8 catalog mappings; `STEP_POLICY_PATH`; `StepExecutionResult.policyDecision`; step error code `policy_unavailable`; counter `aegis_step_policy_decisions_total`. Behaviour changes: running a workflow step now needs the policy decision point to answer (it already did for creating an intent); a high-risk step, or a medium-risk step that changes something, does not run without a recorded approval even if its plan was stored as needing none.
- M3 slice 6: migration 20 (`policy_decision` on `audit_events`); `AuditEvent.policyDecision` (signed when present; events without one are signed as before); step audit events now carry `errorCode`.
- M3 slice 7: `adapterWarning` (planner); plan `warnings` now name steps on stand-in or unknown adapters; the planning prompt lists only `http`, `webhook` and `zapier` as available.
- M3 slice 8: `policy_revision` in `aegis.step` and `aegis.gateway` decisions (`2026-12-27.1`); `PdpDecision.policyRevision`; the step audit event's decision reads `policy@revision/rule/outcome`.
- M3 slice 9: behaviour change: an `http` or `webhook` step answered outside 2xx now fails with `http_status_<n>` instead of completing with the status in its outputs.
- M3 slice 10: `src/executor/manifests.ts` (`HTTP_MANIFEST`, `WEBHOOK_MANIFEST`, `manifestFor`, `operationFor`, `parameterProblem`); step error code `invalid_parameters`. Behaviour changes: an `http` / `webhook` step with a parameter the handler would have ignored (anything but `url`, `method`, `headers`, `body`), a non-http URL, an unknown method, or a body on a read now fails before anything is sent; a step labelled a read that calls a writing method is decided by policy as a write.
- M3 slices 11–12: decision point accepts `REQUIRE_APPROVAL`; rule `step-approval-generic-write` (`aegis.step` revision `2026-12-27.2`, mapped in the catalog); `isGenericWrite`; `generic` on step manifests. Behaviour change: a low-risk `http` POST/PUT/PATCH/DELETE or any `webhook` step now waits for a recorded approval.
- M3 slice 13: `GET /policy/rules` adds `policies` (the gateway's and the step policy's rules, each with what it decides); its earlier fields are unchanged. `STEP_CATALOG_PATH`.
- M3 slice 14: behaviour change: a workflow whose step is refused with `approval_required` now waits at that step (`awaiting_approval`) instead of failing and undoing its earlier steps; `POST /workflows/:id/approve` resumes it.
- M3 slice 15: rule `step-allow-compensation` (`aegis.step` revision `2026-12-27.3`, mapped in the catalog). Behaviour change: undoing a step now needs the policy to answer; with OPA unreachable the undo does not run and the workflow records `compensation_incomplete`.
- M3 slice 16: behaviour change: the audit event for a step held for approval has type `approval_requested` (it was `step_failed`); its code stays `approval_required`.
- M3 slice 17: `ZAPIER_MANIFEST`. Behaviour changes: a `zapier` step is decided by policy as a write through a generic adapter and waits for a recorded approval; one with no action name fails with `invalid_parameters`.
- M3 slice 18: `aegis workflow approve` prints that no approval was recorded (its effect on the workflow is unchanged). Known gap, recorded in `execution-paths.md`: approvals given through the CLI or a chat channel do not let an approval-required step run; only the API route does.
- M3 slice 19: `POST /workflows/:id/approve` adds `approval` (`approvalId`, `approverId`, `planChecksum`, `expiresAt`) to its answer when it records one; `workflow` is unchanged.
- M4 fix, no interface change: a cancel given to another engine on the same database (the host's command line, a second API instance) stops the engine that runs the workflow. Measured against the code before the fix, two engines on one SQLite file: the running engine wrote its state over the cancel and sent the two remaining writes (`tests/workflow/cancel.test.ts`). A second commit closes the window between the engine's read of the status and its next write: its write of `running` reads the stored status under the same write lock and takes a cancel it finds (measured before that commit with a cancel placed in the window: all three writes were sent). Limit: its writes of other states (a hold, a completion) do not look.
- M4 fix, no interface change: a cancel is honoured when the step in flight then fails. The workflow ends cancelled, earlier steps are not undone, and a read that failed in a way that may pass is not asked again. Measured against the code before the fix: the undo of the first step was sent after the cancel (`tests/workflow/cancel.test.ts`), and a cancelled read was asked 6 times, to its retry limit (`tests/workflow/retry-classes.test.ts`). Without a cancel the same failure still undoes the earlier step. A second fix of the same kind: a step refused for want of an approval after the cancel left the workflow waiting for approval (measured: status `awaiting_approval`), where it could be approved and run; it now stays cancelled.
- M4 fix, no interface change: a workflow held because a completed write has no audit record, resumed twice at the same moment once the ledger works again, got that record twice (measured: the ledger held `step_completed` twice for the one write). The record was written before the run was claimed. It is now written after the claim, by the one resume that got it; if it still cannot be written the workflow is put back on hold with its reason unchanged (`tests/workflow/evidence-before-send.test.ts`).
- M4 fix, no interface change: an engine that starts (any `aegis` command starts one) no longer fails a run that another engine claimed a moment ago and that has no attempt yet. It had no sign of life to go by and marked the run `failed`, "Interrupted by system restart", while the other engine went on to send its steps. Such a run now counts as possibly alive for 30 seconds after its row was last written and is looked at again after that (`tests/workflow/reconcile-by-asking.test.ts`). Effect on a real restart: a run interrupted before its first attempt is marked failed up to 30 seconds later than before.
- M4 fix, with a change of behaviour on two routes: one workflow of a plan runs at a time. Two requests to run the same plan at the same moment each got a workflow and both ran: measured with two engines, the plan's write was sent twice (`tests/workflow/step-attempts.test.ts`). The statement that claims a run now refuses it while another workflow of the plan is running or being undone. `POST /plans/:planId/execute` and an approving `POST /workflows/:workflowId/approve` answer 409 `plan_in_progress` with the running workflow's id; an approval refused this way is not recorded. A workflow made for a request that then loses the claim is cancelled. Not changed: a plan whose workflow has ended can be run again, which is the owner's open decision. The channels and the CLI get the engine's error text, not a code.
- M4, additive interface: each entry of `GET /workflows/held` has an `explicitState` field (`uncertain` or `manual_review`), and `aegis workflow status <id>` prints the workflow with an added `explicitState` field. Nothing existing changed name or meaning.
- M4 test only: a real process is killed (SIGKILL) after its write was handed to the executor and before any answer. The next engine holds the workflow at that step with the attempt marked as of unknown outcome, sends nothing when started again, and completes the workflow once a person says the write happened; 3 runs of 3 passed (`tests/workflow/competing-processes.test.ts`). The executor in it is a function that records the send, not a real service.
- M4 fix, no interface change: approving, rejecting and cancelling a workflow each change its status in one conditional statement and touch nothing else in its row. Each used to write back the whole workflow as it had read it. Measured with a reading made stale on purpose (`tests/workflow/cancel.test.ts`), before the fix: an approval brought a workflow that had been rejected in between back to waiting to run; a rejection ended a workflow that had been approved and had completed; a cancel rewrote a completed workflow as cancelled with no completed steps. After it each is refused or does nothing, and the stored workflow is unchanged.
- M4 fix, no interface change: of two people who resolve the same held workflow at the same instant, one saying the write happened and one that it did not, only the first is taken. The resolution was written without checking that the attempt was still unresolved. Measured with two real processes (`tests/workflow/competing-processes.test.ts`): before the fix, in 7 of 10 rounds both took effect: the rest of the plan was sent and the earlier step was undone. After it, in each of 30 rounds (runs of 10 and 20) one took effect and the other was refused with nothing recorded or run. The suite runs 3 rounds.
- M4 fix, no interface change: two engines in two processes that start the same workflow at the same instant no longer both send its write. Each looked for an earlier send and then wrote its own attempt down as two separate statements, so both could find nothing. Measured with real processes (`tests/workflow/competing-processes.test.ts`, `tests/tools/engine-runner.ts`): before the fix the write was handed to an executor twice in 3 of 10 rounds; after it, once in each of 40 rounds (runs of 10 and 30). The suite runs 3 rounds. A following commit claims the run itself in one conditional statement: the engine that does not get it is told `Workflow is already running` and changes nothing. Measured before that commit, 10 rounds: in all 10 the other process reported the workflow as held although the write had completed; after it, in 20 of 20 rounds it was refused and the workflow was left completed. A run left as `running` by an engine that stopped is dealt with when an engine starts, as before.
- M4 fix, no interface change: every transaction made with the shared helper (`transaction` in `src/core/database.ts`, 28 uses) takes the write lock when it begins. Before, one that read and then wrote failed with `database is locked` whenever another process had written in between. Measured in `tests/release/registry-several-processes.test.ts`, three processes each recording 150 registry events for one tenant from the same moment: before the fix two of the three processes stopped with that error; after it all 450 events are recorded, numbered without a gap, and the chain checks; 3 runs of 3 passed. A writer now waits up to the driver's busy timeout (5 seconds) for its turn.
- M5 fix, a change of the command's exit code: `aegis audit --verify` exits 1 when the ledger does not verify. It printed `Valid: false` and exited 0 (measured by running the command against a ledger with one changed event), so a script could not tell. `tests/cli/audit-command.test.ts` runs the real command in its own process for `--verify`, `--checkpoint` and `--against`.
- M5 eighth slice, additive: signed checkpoints of the audit ledger (`src/audit/checkpoint.ts`). `aegis audit --checkpoint` prints one (how many events, the last event's id, the chain hash after it, when, signed with the installation's key) for the operator to keep somewhere other than the database; `aegis audit --against <file>` says whether the ledger still holds everything the checkpoint covers, and exits 1 if not. This shows what the limit pinned in the slice below could not: events removed from the end (`tests/audit/checkpoint.test.ts`). Run for real from the command line against a scratch database: with a persisted key the checkpoint checks out, exit 0; with no persisted key the next process cannot verify it and refuses it, exit 1. A following commit adds two routes for the installation's operators with the `admin` role, `GET /audit/checkpoint` and `POST /audit/checkpoint/check`; a tenant's administrator gets 403, because the checkpoint counts every tenant's events (`tests/api/release-routes.test.ts`). Limits: nothing takes checkpoints by itself or stores them elsewhere; a checkpoint shows that this installation's key signed it, not who holds that key; whoever holds both the database and the key can make a new ledger and a new checkpoint, which is why the checkpoint has to be kept by someone else.
- M5 seventh slice, migration 33 (`audit_events_append_only`; rollback: drop the two triggers and delete `schema_version` row 33; no data changes): the audit table refuses an update or a delete, as the release tables already did. This stops the program and a mistake in it, not someone who can write to the database file, who can drop the triggers. `tests/audit/ledger-tamper.test.ts` pins what verification shows after that: an event removed from the middle is a break at the event after it; with a different key no event verifies. And one limit, pinned so that it is not taken for coverage: events removed from the end do not show, because nothing kept outside the ledger says how far it went (no signed checkpoints yet). A retention purge, when one is built, has to drop the delete trigger on purpose. `tests/audit/append-only-migration.test.ts` runs the written rollback on a ledger that holds an event (no event lost, the chain still verifies) and applies the migration again.
- M5 sixth slice: test only. The brief's "1,000 concurrent appends for gaps and forks": four processes write 250 audit events each to one SQLite file, starting at the same moment (`tests/audit/two-processes.test.ts`). Measured: all 1,000 written, each writer's events complete and in its order, no two events with the same predecessor, the chain verifies; 3 runs of 3 passed. This is the audit ledger as it is: one chain for the installation, not the per-tenant stream with a sequence number that the brief describes, which is not built.
- M5 fifth slice: fix, no interface change: the audit event list (`GET /audit/events`, `aegis audit`) is newest first by time, and events of the same millisecond now follow in the reverse of the order they were written. Before, seven events written in one millisecond came back oldest first inside an otherwise newest-first list (measured in `tests/audit/ledger-record.test.ts`, by three different filters, paging two at a time).
- M5 fourth slice: fix, no interface change: an audit event's predecessor is read from the database inside the write transaction that stores the event, taken with the write lock first. Before, each ledger chained to the last event it had written itself, so two processes on one database (the API and a worker) built two chains and verification reported breaks. Measured in `tests/audit/two-processes.test.ts`, two processes writing 300 events each at the same moment: before the fix 599 distinct predecessors for 600 events (both started from the empty chain and never met); after it 600, and the chain verifies; 5 runs of 5 passed.
- M5 third slice: fix, no interface change: the audit chain is verified, and continued after a restart, in the order events were written (`rowid`) and not by timestamp. Before, a clock set back, or two events in one millisecond read the other way round, made an untouched chain report breaks, and a restart after a clock step chained the next event to the wrong one. Measured in `tests/audit/ledger-record.test.ts`: two false breaks before the fix, none after.
- M5 second slice: additive: `GET /audit/verify` takes optional `from` and `to` (event ids) and then answers with a `range` object; `verifyChain`'s first two arguments, ignored until now, are honoured. No caller passed them.
- M5 first slice: behaviour change: `GET /audit/verify` (and `verifyChain`) now also verifies each event's signature over its stored fields and reports an event edited in place; a tenant is told of its own by id and of others by count. No new fields.
- M3 slice 20: `AEGIS_CONNECTOR_OPERATIONS_FILE`; adapter names `op:<id>`; `src/executor/named-operations.ts` (`parseNamedOperations`, `loadNamedOperationsFile`, `setNamedOperations`, `listNamedOperations`, `namedManifest`, `buildNamedRequest`, `runNamedOperation`); `namedOperationsPrompt` in the planner. With the variable unset nothing changes. With it set and the file not valid, the executor does not start.
- M3 slice 21: `AEGIS_CONNECTOR_SECRETS_DIR`; optional `credential` (`secret`, `header`, `scheme`) on a declared operation; `credential` (name and header) on its manifest; `readConnectorSecret`, `checkConnectorSecrets`, `REDACTED_CREDENTIAL`. `timeoutMs` of a declared operation is now applied to its request. With no credential declared nothing changes.
- M3 slice 22: migration 21 (`tenant_policy.trusted_operations`); `trustedOperations` on the tenant policy, on `GET /tenant/policy` and accepted by `POST /tenant/policy/changes`; CLI `policy propose --trusted-operations`; rule `step-approval-credentialed-write` (`aegis.step` revision `2026-12-28.1`, mapped in the catalog); `operation` and `tenant_policy` in the step policy's input for named operations. Behaviour change: a named operation that writes with a credential now waits for a recorded approval unless the tenant trusts it.
- M3 slice 23: `obligations` in the `aegis.step` decision (revision `2026-12-28.2`), `obligation_catalog`; step error codes `obligation_unsupported`, `obligation_unmet`; `policyDecision.obligations` on a step result; `readObligations`, `StepObligation`. Behaviour changes: the audit string of an allowed read now ends `+max_output_bytes`; a read whose outputs exceed 1 MiB as JSON fails and is not kept; a named operation declared with `cui`, `financial`, `phi` or `pii` returns a hash in place of its answer.
- M3 slice 24: policy `aegis.connect` (7 rules and a default deny, revision `2026-12-28.1`, mapped in the catalog); audit event type `connection_tested`; `POST /cloud/test` can answer 403 `policy_denied` (with `ruleId`) and 503 `policy_unavailable`; `GET /cloud/status` reports `Not tested: ...` for a provider whose test was refused. Behaviour changes: request-named hosts must be in `SANDBOX_ALLOWED_DOMAINS`; a `kubeconfig` or GCP `keyFile` path in the request is refused; an Azure tenant id must look like one; both routes need the policy engine.
- M3 slice 25: `POST /channels/test` answers `success: false`, `verified: false` and `error` (`not_verified` or `missing_configuration`) where it answered `success: true` for any non-empty value; the console shows that as a warning. The SSH port test refuses blocked addresses (`Not tested: ...`) and a port outside 1 to 65535 (port 0 used to mean 22).
- M3 slice 26: the Docker API and Kubernetes API connection tests answer `Not tested: Egress blocked ...` where the egress guard refuses, do not follow redirects, and the Docker test requires a version document in the answer. A host that is not in `SANDBOX_ALLOWED_DOMAINS` (or loopback with `SANDBOX_ALLOW_LOCALHOST`) is refused by the guard as well as by the policy.
- M2, governance proxy: `createGovernanceRoutes` takes a required seventh argument (`access`); 23 routes answer 401 or 403 without an installation operator's token; `POST /approvals/:requestId/vote` no longer accepts `approver_id` or `approver_role`; `POST /approvals/webhook/slack` answers 403; new environment variables `OPERATOR_JWT_ALGORITHM`, `OPERATOR_JWT_SECRET`, `OPERATOR_JWT_PUBLIC_KEY_FILE`, `OPERATOR_JWT_ISSUER`, `OPERATOR_JWT_AUDIENCE`; the proxy does not start without a way to verify operators. The `compression` middleware was removed: the package was never a dependency, so the process could not start.
- Audit event types `build_requested` and `build_stopped`. The `zapier` adapter: a response body can no longer set `success` or `status` in the step's outputs, a 200 that reports an `error` is a failure, an answer that is not a JSON object is a failure, and a redirect is not followed.
- Model calls: setting `AEGIS_APPROVED_MODELS`; audit event type `model_called`; `POST /intents` can answer 403 `policy_denied` or 503 `policy_unavailable` for the model call, and the gateway's `errorCode` gained those two values; a new policy `aegis.model` (5 rules) in the catalog mappings. Behaviour change: with no policy engine reachable, no prompt is sent, so intent parsing and planning by model stop (before, the prompt was sent and the intent denied afterwards). `POST /settings/test-llm` no longer replaces the active provider. Behaviour change: the output guardrails now run on intent parsing, planning and builds (they ran on none), so a completion they block fails that request; new exports `reportUsage`, `applyOutputGuardrails`, `testProviderConnection`.
- The app builder: a new policy `aegis.build` (5 rules) and setting `AEGIS_BUILDER_ALLOW_PRODUCTION`; `POST /build` can answer 403 `policy_denied` or 503 `policy_unavailable`. Behaviour change: with the builder's flag on and `NODE_ENV=production`, builds are refused until that setting is true, and no build starts without a reachable policy engine.
- Named operations per tenant: migration 22 (`tenant_policy.enabled_operations`); `enabledOperations` on the tenant policy, on `GET /tenant/policy` and accepted by `POST /tenant/policy/changes`; CLI `policy propose --enabled-operations`; rule `step-deny-operation-not-enabled` in `aegis.step` (revision `2026-12-28.3`). Behaviour change: in an installation with tenants, a tenant's plan can no longer use a named operation until that tenant enables it.
- Reviewed declarations: migration 23 (`tenant_policy.enabled_operation_digests`); `enabledOperationDigests` on the tenant policy and on a proposed change (set by the server); `GET /tenant/operations`; CLI `policy operations`; rule `step-deny-operation-changed` (`aegis.step` revision `2026-12-28.4`); proposing an undeclared id is a 400, approving after the declaration changed is a 409; `TenantPolicyService` takes an optional second constructor argument.
- Approved models per tenant: migration 24 (`tenant_policy.approved_models`); `approvedModels` on the tenant policy and accepted by `POST /tenant/policy/changes`; CLI `policy propose --approved-models`; rule `model-deny-unapproved-by-tenant` (`aegis.model` revision `2026-12-28.2`); the model call gate sends `tenant_approved_models`.
- Model usage: migration 25 (table `model_usage`); `GET /tenant/model-usage`, `GET /settings/model-usage`; CLI `policy model-usage`.
- Token limit: migration 26 (`tenant_policy.daily_token_limit`); `dailyTokenLimit` on the tenant policy and accepted by `POST /tenant/policy/changes`; CLI `policy propose --daily-token-limit` / `--no-daily-token-limit`; rule `model-deny-tenant-token-limit` (`aegis.model` revision `2026-12-28.3`); the gate sends `tenant_usage`.
- Builder trail: events `build_file_written` and `build_command_run`; `files` on a build's status (`GET /build/:id`).
- Step attempts: migrations 27 and 28 (table `step_attempts` and its resolution columns); step error code `outcome_uncertain`; `POST /workflows/:workflowId/resolve-step`; `GET /workflows/held` (`src/workflow/held.ts`); CLI `held list` and `held resolve`; `AnswerLostError` (`src/executor/egress.ts`); the Temporal workflow function schedules writes for one attempt (stand-in tested only, not run against Temporal); optional `resolveUncertainStep` on the engine interface; `tests/workflow/step-attempts.test.ts`.
- M2 evidence: optional `registry` section in the evidence package (`aegis.release-evidence/v1`, additive; older packages still verify); `registryRecords` in the verification result.
- M2 agent credentials: routes `POST|GET /tenant/agents/:id/credentials`, `POST /tenant/agents/:id/credentials/:credentialId/revoke`; optional `credentialRequired` on `PUT /tenant/agents`; optional `agentCredential` on `POST /operations/releases`; error code `agent_credential_invalid`, reason code `agent_credential_revoked`; CLI `tenant issue-agent-credential|revoke-agent-credential` and `AEGIS_AGENT_CREDENTIAL`; migration 13.
- M2 retirement and proposals: routes `POST /tenant/principals/:id/retire`, `GET /tenant/proposals`, `POST /tenant/proposals/:id/confirm|reject`; `PUT /tenant/principals/:id/roles` and retire answer `202` with a proposal when a second administrator is needed, and the roles route now returns `{principal, proposal}`; `retiredAt` on principals; CLI `tenant retire|proposals|confirm|reject`; migration 12.
- M2 roles: route `PUT /tenant/principals/:id/roles`; optional `roles` on `POST /tenant/users`; `roles` on returned principals; CLI `tenant set-roles` and `tenant host-set-roles`; reason code `role_missing`; migration 11 (`governed_principals.roles`). Behaviour change: a token role now also needs the registry role.
- M2: routes `GET /tenant/principals`, `POST /tenant/users`, `PUT /tenant/agents`, `POST /tenant/principals/:id/suspend`, `POST /tenant/principals/:id/reactivate`, `GET|PUT /tenant/targets`, `GET /tenant/registry-events` (admin role; same capability switch). CLI `aegis tenant bootstrap|suspend-tenant|reactivate-tenant|principals|suspend|reactivate`.

## Limitations

- The only provider is a local fixture. Nothing has been run against a sandbox or production system, and no result here counts as live success.
- Release execution is synchronous inside the API request, with no durable worker; a crash leaves a visible in-flight operation that must be reconciled by a person (M4).
- The registry cannot retire or delete a principal, has no 2-person rule, and a tenant with no second administrator cannot suspend its only one (by design; a host operator can suspend the tenant).
- A tenant's registry records are in the evidence package of each of its releases, with their chain (`tests/release/evidence-registry.test.ts`), and are read by its administrator at `GET /tenant/registry-events`. They are not in `GET /audit/export`, which is the audit ledger, a chain of its own, and the tenant's view of evidence by control (`GET /tenant/compliance/evidence`) does not count them (measured on 2026-12-31: 32 records, all 32 in a release's evidence, none in the other two). This line said until then that they were in no exportable package, which was out of date.
- Roles (`operator`, `approver`, `admin`) come from the token; the registry does not yet hold them.
- Evidence completeness (truncation at the end) is not established (M5).
- The console (redesigned 2026-12-23) was checked by driving it in headless Chromium at 390 px and 1440 px: no console errors, no horizontal overflow. There is no automated browser test and no formal accessibility audit. The main console (`index.html`) had three layout bugs fixed but was not redesigned; `frontend/js/app.js` is not loaded by any page.
- The legacy execution path and its weaknesses listed above remain.

## Open questions (none block the next action)

1. ESLint 10 upgrade (Dependabot PR #22) needs a new `@eslint/js` dev dependency.
2. Remove the unused `openai` dependency?
3. Replace the OWASP agentic catalog's pending-verification source with OWASP's own PDF when it is reachable.
4. License choice.
5. OWASP LLM 2026 catalog, once a dated document exists.
6. Should the demonstration and fixture stay under `src/` (they compile into `dist/`; the fixture refuses to start in production) or move to a tools folder outside the build?
7. Should Playwright become a dev dependency so that `npm run check:console` can run in CI? Today the check uses one already on the machine and reports NOT RUN where there is none.
8. `GET /audit/events` and `GET /integrations/tools`: should `limit` have a largest value and be digits only? Today a negative `limit` returns every event of the tenant in one answer, and `5abc` is read as 5.
9. Logs written before 2026-12-30 may hold the raw text of request bodies the server could not parse (malformed JSON sent to any route). Should deployed logs be searched or aged out? Nothing in this repository can tell whether any exist.
10. `POST /settings/ollama/pull` passes on a `model` that is not text (a number, an object) and answers that it was pulled. Should a model that is not text be refused? It is pinned as it is today.
11. `GET /settings/models` echoes a `provider` that is not one name (given twice, or an object) back as it was sent, with no models. Should it be refused?
12. Where tenants are registered, `GET /audit/verify` refuses an administrator of the installation who belongs to no tenant (403 `unknown_principal`, measured 2026-12-30), so nobody can verify the whole chain through the API; `aegis audit --verify-export` on a copy from `GET /audit/export` still can. Should the installation's administrators be answered for the whole chain there? Unchanged until decided.
13. `GET /settings` sends `server.port` as text when PORT is set and as the number 3000 when it is not, and `llm.temperature` as null when LLM_TEMPERATURE is not a number. Should both be made one type? Changing either changes the answer the console reads. Unchanged until decided.
14. `GET /channels/status` sends fixed text and reads neither the channel flags nor any channel. Should it report the flags (and say "not checked" for whether a channel works), or be removed with the channels behind their default-off flags? Unchanged until decided.
15. A simulation of a read-only plan with risk 0 answers `humanReviewRequired: true`, and the audit event of a simulation names `system` as the actor, not the operator who asked, and carries no tenant, so the tenant's own assessor does not see it in `GET /audit/events`. Should review be asked only above a risk, and should the event name the caller? Unchanged until decided.
16. `POST /compliance/ropa` makes a record of processing and writes no audit event, so who recorded it and when is only on the record's own timestamps. Should it write one, as other writes do? Unchanged until decided.
17. `GET /integrations/search` sends each matching entry as indexed, with its word counts (`terms`), its vector of 200 numbers and its `norm`. Should a search answer leave those out and keep the entry's name, key, kind and scores? Unchanged until decided, because it would change a public answer.
18. `GET /settings/models` answers a list of model ids written into the code, with no date and no check against a provider, so it goes out of date without anyone noticing. Should the list carry the date it was last checked, be read from configuration, or be removed in favour of the approved list (`AEGIS_APPROVED_MODELS`)? Unchanged until decided.
19. Every workflow read from the store answers `approvalRequired: false`, also one whose status is `awaiting_approval`: the flag is not stored. Should the answer be derived from the status, should the flag be stored (an additive migration), or should the field be dropped from workflow answers? It changes the value of a public answer, so unchanged until decided.
20. A 403 from a route that is for installation operators names its required role twice (`requiredRoles: ["admin", "admin"]`), seen on 2026-12-30 while measuring. Cosmetic, but it is in a public answer, so unchanged until decided: should the list be made distinct?
21. `GET /integrations/health` answers one list for the installation to any tenant's operator or approver (measured on 2026-12-31: the other tenant's operator reads the same entries). An entry's `lastError` can be the message of whatever failed when an adapter was called. Should the route be for installation operators only, or the list be kept per tenant? Unchanged until decided.
22. A 400 has five sets of fields across the routes, and `details` is a list in some and one sentence in others (measured on 2026-12-31: 39 refusals; counts under "What a 400 answers"). Every one says `error` as text, which is all the reference claims. Should the routes be brought to one body, `{error, code, details, requestId}`? It would change public answers, so nothing is changed until decided.
23. Should a tenant's view of evidence by control (`GET /tenant/compliance/evidence`) count its registry records (user created, roles changed, suspended, retired, agent approved, credential issued or revoked, delegation granted or revoked), and for which controls of which catalogs? Today it reads the audit ledger only. The M5 slice that follows waits on the answer.
24. The app listens on every interface of the machine unless `AEGIS_LISTEN_HOST` is set. Should loopback be the default, with every interface asked for by name? It would change what an existing installation does on upgrade, so it is not done.
25. The governance proxy answers a request from any website with `access-control-allow-origin: *`; the app gives that header only to the origins in `CORS_ORIGINS`. Should the proxy follow the app's rule? It would change what the proxy answers to browsers, so it is not done.
26. The governance proxy's `GET /ready` answers `ready: true` when it cannot reach its policy engine and has no policy bundles, and it then denies everything. Should it answer not ready (503) so that a load balancer takes it out? It would change what a deployment's health checks see, so it is not done.
27. The governance proxy has a setting, `FAIL_CLOSED=false`, with which an error it does not know is answered "allowing (fail-open)". It is off unless set. Should the setting be removed, or refused in production? Removing it changes a documented option, so it is not done.
28. A plan that is made is recorded in the audit ledger with actor `system`; who asked for it is not in the event. Should the person who asked be the actor (as for refused plans since 2026-12-31)? And an intent the policy engine could not decide on is answered 403 "Intent denied by policy", the same words as a real denial; should it be 503 `policy_unavailable`, as for the model call policy?
29. A request turned away at the door (no valid token, 401; a valid token without the role, 403) leaves no record in the audit ledger. Should a 403 for the role be recorded there, with who asked? A 401 has nobody to record, and anyone can cause one.
30. A feature flag set through `POST /feature-flags` is kept in memory: it is lost when the app restarts and each instance of the API has its own. Should flags set this way be stored, or should the route be removed in favour of `FEATURE_FLAGS_JSON` alone?
31. The Dashboard counts from the audit record, which only an assessor or an administrator may read, so an operator sees dashes. Should there be a count an operator may read (their own intents and workflows), and should `frontend/js/app.js` and `frontend/js/dashboard.js`, which no page loads, be deleted?
32. (Narrowed again on 2027-01-01: no page of the console asks an Ollama from the browser any more; the question about the content security policy remains.) `index.html` asked a local Ollama (`http://localhost:11434/api/tags`) from the operator's browser on every load, and the content security policy allows any `http://localhost:*`. Should the browser ask only this server, which asks the configured Ollama, and the policy be narrowed to the page's own origin?
33. The console now opens on the Dashboard, and the setup wizard opens from Settings or `index.html#setup`. Should a first visit show the wizard again, or should the wizard go behind a default-off flag as decision D6 says?
34. `GET /cloud/status` and `POST /cloud/test` answer connected / success for AWS and Google Cloud without contacting them (a check of form only). Should they answer that the provider was not contacted, as `POST /channels/test` does? The next action assumes yes.
