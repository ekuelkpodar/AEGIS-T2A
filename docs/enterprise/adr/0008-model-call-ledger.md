# ADR 0008: A ledger of model calls

Status: accepted, 2026-12-30. Scope: migration 41,
`src/providers/llm/calls.ts`, one write in
`src/providers/llm/governed.ts`. The brief (M7): "Record model provider,
version, approved deployment region, prompt template digest, tool
schema versions, evaluation dataset version, provenance, data
classification and owner", "Implement a tenant-scoped usage ledger",
"Deduplicate billing events".

## Context

A model call leaves two records today. The `model_called` audit event
keeps the actor, the intent, the provider and model, the policy
decision and **hashes** of the rest: the audit table stores
`inputs_hash` and `outputs_hash`, so token counts and sizes cannot be
read back from it. The `model_usage` table keeps totals per tenant, day,
provider, model and purpose: no call can be told from another, and
nothing ties tokens to an intent or a workflow. So neither the brief's
per-call fields nor a cost for one piece of work has anywhere to live.

## Decision

1. **One additive table, `model_calls`: one row per request sent to a
   provider.** Written by the one gate every model call goes through,
   after the call, beside the existing two records, which are unchanged.
2. **What a row holds:** its own id, the tenant (as the gate resolved
   it from stored state), the time, provider, the model the provider
   said answered, purpose, the actor, the stored intent if any, the
   outcome (`answered`, `blocked` by the output checks, or `no_answer`),
   the token counts the provider reported or NULL when it reported
   none, the policy decision, and two of the brief's fields that are
   known at the call:
   - **prompt template digest**: sha256 of the system messages as sent.
     Where a caller puts request data into a system message the digest
     differs per call; it is then a digest of that prompt, not of a
     template.
   - **data classification**: the stored intent's `sensitivity`, NULL
     when the call was for no stored intent.
3. **No prompt and no reply.** A test sends canary text through the gate
   and checks none is in the table.
4. **Only sent requests.** A call the policy refused or could not
   decide, and a completion the prompt cache served, sent nothing and
   have no row. A request that was sent and failed has a row with no
   counts: whether the provider charged for it is not known here.
5. **A row is one billing event.** The id is made once per sent request;
   a retry is another request and another row. Nothing is merged.
6. **Writing it never takes a completion away.** A failure to write is
   logged and the completion is returned, as for the per-day totals.
7. **Read per tenant only**, newest first, within a period, up to a
   reported limit, each call with its cost under the recorded rate
   cards ([ADR 0007](./0007-rate-cards.md)) or the reason it has none.

## Not decided here

- Region, tool schema versions, evaluation dataset version, provenance
  and an owner per model: there is no record to read them from. They
  stay "not recorded" until the owner says where each comes from.
- Retention. Rows hold ids, counts and digests, no text. They are not
  yet covered by the removal rules of
  [ADR 0005](./0005-legal-holds-and-what-is-removed.md).
- The per-day totals stay the source for the daily token limit and for
  the tenant cost report; the two are written separately and a failure
  of one write can leave them apart by a call.

## Rollback

`DROP TABLE model_calls;` then delete `schema_version` row 41. Version
40 code runs unchanged. The per-call rows are lost; the per-day totals
and the audit events are not.
