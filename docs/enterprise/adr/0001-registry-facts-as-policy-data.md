# ADR 0001: The release policy reads registry facts from published data

Status: accepted, 2026-12-25. Scope: `aegis.release` and `src/release/`.

## Context

Until now the release service read the requester, agent and target from its
database and put their status, scopes, tenant and an `allowlisted` flag into
each policy request. The policy believed whatever it was sent. A mistake in
the code that builds a request (the wrong row, a stale object, a merged field)
could state a scope or status that the registry does not hold, and the policy
could not tell.

## Decision

1. The service publishes each tenant's registry to OPA as a base document at
   `data.aegis_registry.tenants[<tenant id>]`: every principal (kind, status,
   scopes, delegators), every target (allowed artifacts, adapter) and the
   tenant's status, with a digest of that content.
2. A policy request carries ids only (requester, agent, target key, artifact)
   plus the plan's cost and recovery fields. The policy looks the facts up in
   the published registry. Fields such as `agent.scopes` in a request are
   ignored.
3. Each request names the digest of the registry the service just read from
   its database. The policy denies with `release-deny-registry-not-current`
   unless it holds exactly that snapshot. On that answer the service
   publishes and asks once more; it never asks a third time.
4. If the snapshot cannot be published, the result is the same as an
   unreachable policy engine: no plan is created and nothing is dispatched.
5. The checks in code (suspension, delegation, allowlist, tenant) stay. The
   policy and the code must both agree before a write.

No new service, dependency or port is added. This uses OPA's existing data
API on the connection the service already has.

## Alternatives considered

- **Keep facts in the request, add tests.** Cheapest, but the policy would
  still have no way to notice a wrong request.
- **Publish on every registry change instead of at decision time.** Leaves a
  window after an OPA restart or a missed write in which the policy holds old
  data. The digest check removes that window, and publishing at decision time
  needs no hook in every code path that can change the registry.
- **Have OPA read the database.** Needs a plugin or a bundle server, which is
  new infrastructure.

## Consequences

- One extra write to OPA when a tenant's registry has changed since the last
  decision in this process, and one extra round trip after an OPA restart.
- The snapshot is built by the same service, from the same database, as
  before. This protects against a wrong *request*; it does not protect
  against a wrong registry or a compromised service.
- Anyone who can write to OPA's data API could replace a snapshot. A replaced
  snapshot whose digest differs is detected; one with the digest copied would
  not be. OPA must stay reachable only by the service (loopback or an
  authenticated listener), as it already must for its policies.
- The whole tenant registry is sent, so its size bounds the write. Not
  measured; tenants here are small and synthetic.
- Policy revision was `2026-12-25.1` when this was adopted (`2026-12-26.1` since roles were added). Plans approved under an earlier revision
  are refused at dispatch with `policy_changed` and need a new review.

## Rollback

Revert `release.rego`, `release_test.rego`, `src/release/service.ts`,
`src/release/registry-publication.ts` and the three catalog mappings. No
database change is involved.
