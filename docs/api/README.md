# API reference

`openapi.json` in this folder is an OpenAPI 3.0.3 document **generated
from the routes themselves** (`src/api/openapi.ts`). It is not written by
hand and a test fails when it and the router differ
(`tests/api/openapi.test.ts`).

What it holds is what the router states, and no more:

- every path and method under `/api/v1` (110 operations on 102 paths at
  the time of writing), routes of routers mounted inside the main one
  included;
- whether a bearer token is needed: everywhere except `GET /health`;
- the roles a route's guard names, in `x-required-roles`. A token with
  the admin role passes every role guard;
- path parameters, and the 401 and 403 answers that follow from the
  above;
- for a route that names the schema it validates with, the request body
  and query parameters, generated from that same schema. A route does
  this with `accepts({ body, query })` in its definition. Twenty-four
  routes do so far: the release routes, delegation, the tenant's policy
  changes, the tenant registry (users, agents, credentials, roles,
  proposals, targets), the cost per verified outcome, the model
  call ledger and the workflows of the ownership view. A test sends every one of the twenty with a body
  schema a body that schema does not allow and checks each is refused
  with 400 (`tests/api/release-routes.test.ts`).

Every route that takes a body, thirty-two of them, also shows one
example request, and a test fails for a body without one. The three
connection tests take keys; their examples name what to test and
leave every key out. Each example is
named on the route beside its schema, holds synthetic values only, and
a test parses it with that schema (`tests/api/openapi.test.ts`), so an
example the schema would refuse cannot be published. Fitting the schema
is all an example claims: whether the route then carries the request
out depends on the tenant's own registry and policy.

A schema's shape is what is shown. A rule a schema states outside its
shape is not: a policy change must change at least one thing, and the
document shows only that `reason` is required. A period's `from` and
`to` are shown as days; that the days must exist, be in order and span
at most 366 days is checked by the route and not shown. A query
parameter a route does not name is ignored and decides nothing.

A refusal's body is shown for the 401 and the 403 of every guarded
route. A 401 is `{error: "Unauthorized", reason}`. A 403 is one of
three: `{error: "Forbidden", requiredRoles}` when the token carries
none of the route's roles; `{error, code, requestId}` when the
tenancy check refuses the caller (`unknown_principal` for a caller
registered in no tenant); or a route's own refusal, which says at
least `error`. A test makes the first two refusals happen on every
route and parses them (`tests/api/openapi-responses.test.ts`). A 400
differs by route: every one says `error` as text, and some add a
`code`, the `details` of what did not fit (a list in some routes, one
sentence in others), the `requestId` or `success: false`. The
reference shows that much and no more, and the same test sends each
route an input its schema refuses and parses the 400. The console's
reference page shows the three bodies once, under the routes.

What it does not hold: the answer of any route that has not said what
it answers (all but a hundred and eight so far, see "A described answer" below), and
the request body or query of any route that has not named its schema. A route that
shows no request body may still take one. The document's own
description says so. For those, the route's behaviour is in the
documents under [../enterprise](../enterprise/) and in its tests.

## In the running server

`GET /api/v1/openapi.json` (any role; a token is needed, as for every
route but the health check) answers the same document, built from the
router of the server that is running, so it is that version's own. It
describes the server and holds nothing of any tenant; every caller gets
the same answer (`tests/api/tenant-graph-route.test.ts`).

The console page `/reference.html` reads that one route and writes no
route, role or schema of its own. It lists the routes by area, says who
may call each, shows the fields and the example where the route states
them and "Not described" where it does not, and can be narrowed by
role, by path or to the described routes. It says so when the server
cannot be reached or the caller has no role, and then shows nothing
from before. Checked by hand in a browser at 1280 and 390 pixels wide
with synthetic callers; the page's files are checked by
`tests/api/ui-assets.test.ts`.

Regenerate after adding or changing a route:

```bash
npm run api:reference
```

`npm run cli -- api-reference` prints it without writing.

## A route that reads nothing

Some writes take no body and no query: the path says everything
(`POST /workflows/:id/cancel`, for one). Such a route carries
`readsNothing()`, the document marks it `"x-request": "none"`, and the
reference page says "Nothing to send" where it used to say "Not
described". 59 operations carry it. A test reads every function on
each such route as it runs, except the role guard (which reads the
token) and the mark itself, and fails if one names the body or the
query, or hands the whole request to something else: `req` may appear
only as the parameter and as `req.params` or `req.headers`
(`tests/api/openapi.test.ts`). A handler made by the release routes'
wrapper keeps the function it wraps, and that is what is read. The
test was shown to fail when a route that reads its query was marked.
A route with neither a schema nor this
mark is still shown as not described, which proves nothing about it.

Four Ollama routes take nothing, but a guard on them reads the query
and the body to refuse a `url` (the server uses its configured
address). They carry `readsNothing(['url'])`: the document adds
`"x-refuses": ["url"]` and says so in the 400 answer, and the page
adds "Refused if sent: url". The guard itself carries the names it
refuses, and the test fails if a route's mark and its guards disagree;
`POST /settings/ollama/pull`, which also has a body, says the same.

## A described answer

A route says what its answer looks like when it succeeds by carrying
`answers(schema)`. The document then shows that schema as the 200
response, and the page shows it in the Answer column. The marker
checks nothing by itself: `tests/api/openapi-responses.test.ts` calls
every route that carries one on a running server and parses the real
answer with the same schema, and it fails when a route carries a
schema and the test has no call for it. So far a hundred and eight routes are
described (`GET /health`, `GET /tenant/agents`, the four graph reads
under `/tenant/graph`, `GET /tenant/compliance/evidence`, `GET
/compliance/controls`, `GET /compliance/gaps`, the release reads `GET
/operations`, `/operations/outcomes`, `/operations/:operationId` and
its `/options` and `/evidence`, `GET /tenant/policy`,
`/tenant/policy/changes`, `/tenant/operations`, `/tenant/model-usage`,
`/tenant/model-usage/cost`, `/tenant/model-calls`,
`/tenant/principals`, `/tenant/targets`, `/tenant/registry-events`,
`/tenant/proposals` and `/tenant/agents/:agentId` with its
`/credentials`), and `GET /delegations`; every other operation says
"Not described". With `GET /operations/outcomes/cost`, `GET
/tenant/audit/checkpoint`, `GET /tenant/audit/export`, `GET
/tenant/graph/workflows`, `GET /approvals/inbox` and the installation's
`GET /audit/checkpoint`, `/audit/export`, `/audit/verify` and
`/audit/holds`, `GET /feature-flags`, `GET /settings`, `GET
/integrations/fallbacks` and `GET /policy/rules` (checked only where
an `opa` binary can read the rule catalogs; otherwise that check is
reported as skipped), `GET /health/identity`, `GET /channels/status`
(fixed text, whatever is configured) and `GET
/compliance/dpia/templates` with its `/:templateId`, and the reads of
workflows that ran in the test, one to completion and one left
held (`GET /workflows/held`, `GET /workflows/:workflowId` and its
`/model-cost`, `GET /plans/:planId`, `GET /intents/:intentId` and
its `/model-cost`) `GET /simulations/:simulationId`, `GET /compliance/ropa` with
its `/:ropaId`, `GET /audit/events`, and `GET /metrics` (the one answer that is
text and not JSON, shown under `text/plain`), `GET /registry/adapters` with its
`/:adapterId`, `GET /integrations/tools`, its `/:toolId` and `GET
/integrations/search`, `GET /openapi.json` (this reference itself)
`GET /settings/models`, `GET /settings/model-usage`, the three
`/settings/ollama` reads, `GET /integrations/health` and `GET
/cloud/status` (checked with no provider configured), those are
sixty-eight reads. Forty
writes are
described too: `POST /workflows/:workflowId/approve` (checked by a
rejection, which starts nothing, and by an approval whose one step
runs on a stand-in executor that sends nothing) and `/resume`,
`POST /settings/test-llm` and the `/settings/ollama` pull and delete
(checked against a local stand-in server), `POST /cloud/test`
(checked only for what names nothing to try), `POST /channels/test` (which
contacts no channel and never answers a success), `POST /intents` (201) and `POST
/intents/:intentId/plan` (201), checked through a model provider
that stands in and reaches nothing, `POST /plans/:planId/execute`
(201, checked only for a plan that waits for approval, so nothing is
sent), `POST /compliance/ropa` (201), `POST /workflows/:workflowId/resolve-step` (a
person's finding on a held workflow) and `/cancel`, `POST
/plans/:planId/simulate` (every step answered from a canned
response; nothing is sent), `POST /feature-flags` (201), `POST /audit/checkpoint/check`, `POST /audit/holds`
(201) and `POST /audit/holds/:holdId/release`, `POST /delegations`
(201) and `POST /delegations/:grantId/revoke`, `PUT
/tenant/targets`, `POST /tenant/agents/:agentId/approve` and
`/activate`, `POST /tenant/agents/:agentId/credentials` (201, the one
answer that holds a credential) and its `/revoke`, `POST
/tenant/users` (201), `PUT /tenant/agents` (201 for a new agent, 200
for a change), `POST /tenant/principals/:principalId/suspend`,
`/reactivate` and `/retire` (200 for an agent, 202 for a user, whose
retirement waits for a second administrator), `PUT
/tenant/principals/:principalId/roles` (200 when the roles changed,
202 when the change only became a proposal), `POST
/tenant/proposals/:proposalId/confirm` and `/reject`, `POST /tenant/policy/changes` (201) with its
`/approve` and `/reject`, and `POST /operations/releases` (201, and 200 when the
same request was made before; `answers(schema, [201, 200])`) and
`POST /operations/:operationId/decision`, `/execute` and `/reconcile`.
The test makes those writes in its setup, against a local fixture
service only, and checks each answer and each status. A part of an answer the test could not make the server
send is named in the schema's own comment.
