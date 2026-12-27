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
| Evidence for the older workflow path (audit export) | Not looked at in this pass | Review |
| Simulations, step executions, approvals of the older workflow path, the idempotency-key table, ephemeral credentials, Temporal workflow ids | No tenant column and no tenant in their keys. Reached only through a plan or workflow, which carries its tenant and is scoped at the API, but nothing below the API checks these tables themselves. Not tested with Temporal switched on | A tenant column or key prefix, and tests below the API |
| Knowledge, memory and ontology stores (`src/knowledge`, `src/memory`, `src/ontology`) | No tenant column. Reviewed: no API route, command, job or model prompt reads or writes them; only two pure text helpers (`knowledge/tokenize`, `knowledge/vector`) are used elsewhere. So nothing crosses tenants today, and `tests/core/unscoped-stores.test.ts` fails if anything outside those folders starts using a store | A tenant column before any of them is given a caller |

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
- An audit event's signature is not re-checked by `/audit/verify`, which
  checks only that the chain links (as before this work).
- The scoping is in the API layer. Code that calls the stores directly (the
  command line on the host, background jobs) is not limited by it.
- Tested with SQLite, one process, two synthetic tenants. Not tested under
  load or against a shared cache, because there is none yet.
