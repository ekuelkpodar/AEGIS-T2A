# ADR 0006: Imported graph observations

Status: accepted, 2026-12-29. Scope: migration 39,
`src/graph/observations.ts`. The brief (M6): "Use stable external IDs
and idempotent imports", "Store source, observed time, validity window,
confidence and authorization scope", "Avoid graph infrastructure until
measurements show a need", and, before adding infrastructure, "a short
architectural decision record".

## Context

Everything the graph shows so far is read from records the tenant
already keeps: release targets, principals and releases
([operational-graph.md](../operational-graph.md)). A dependency that
someone other than the registry's administrator observed (a service
catalogue, a tracing system) has nowhere to go. The registry's own
dependency list is rewritten whole when a target is put, so it cannot
hold observations from several sources with their own times.

## Decision

1. **One additive table in the application database,
   `graph_observations`.** No graph database and no new dependency: the
   graph is small, read per tenant, and nothing measured says SQLite is
   short of what it needs.
2. **A row is one observed dependency between two services of one
   tenant in one environment**, with the source's own name, the
   source's own id for the observation (`external_id`), the relation as
   the source words it, when it was observed, and the window the source
   says it holds for (`valid_from`, `valid_until`, either may be
   absent).
3. **Importing is safe to repeat.** The key is tenant, source and
   external id. The same observation again changes nothing; a changed
   one replaces the row; nothing is duplicated. An import never deletes:
   an observation that a source stops sending stays, with its last
   observed time, and goes stale by that time.
4. **The tenant is the caller's.** The import function takes the tenant
   from its caller (a host operation today), never from the observations
   themselves, and an observation that names a tenant is refused. The
   authorization scope of a row is its tenant: it is read only through
   functions that take a tenant.
5. **Confidence is the source's statement, kept as text.** Nothing here
   works out a confidence or a probability; if the source states none,
   none is stored.
6. **An import writes an audit event first** (`graph_observations_imported`,
   with the source and the counts, not the observations).
7. **Imported observations are listed beside the registry's graph and
   are not yet part of the traversal.** Merging them changes what the
   reading recorded with a release holds, so it is its own slice with
   its own tests.

## Rollback

`DROP TABLE graph_observations;` then delete schema_version row 39.
Version 38 code runs unchanged; the imported observations are lost and
the audit events that record the imports stay.

## Not decided here

Which outside sources are connected, and who in a tenant may import, are
the owner's. Today only a synthetic fixture is imported, in tests.

## Since

The traversal now follows imported observations that are inside their
window (point 7 above was the first slice only): see
[operational-graph.md](../operational-graph.md), "Imported
observations". A graph with nothing imported has the digest it had.
