# ADR 0003: The workflow outbox is two tables and two triggers in the application database

Status: accepted, 2026-12-29. Scope: migration 34, `src/workflow/outbox.ts`.

## Context

The brief asks for a "durable outbox and deduplicated consumers using
existing storage first". Until now nothing announced a change of a
workflow's status: whoever wanted to know asked the `workflows` table, and
a change made by another process (a command-line cancel, a second API
instance) was invisible to anything that counted or reacted inside one
process.

The engine stores a workflow with `INSERT OR REPLACE` at every checkpoint,
and other code changes the status with single `UPDATE` statements
(approve, reject, cancel, the claim of a run). There are at least six such
places, in two engines' worth of code paths.

## Decision

1. **Existing storage.** The outbox is a table, `workflow_outbox`, in the
   application's SQLite database. No broker, queue service or new
   dependency is added.
2. **Written by the database, not by each caller.** Two triggers on
   `workflows` (after insert, after update of `status`) add a row when the
   stored status is not the one announced last for that workflow. The row
   is therefore written by the statement that makes the change, in its
   transaction: both are stored or neither is. A code path added later
   cannot forget to announce.
3. **Rows say little.** Ids, the status, the status before it, the current
   step id and a time. No error text, no parameters, no outputs: a consumer
   that needs more reads the workflow, under whatever access it has.
4. **At least once, in order within a workflow.** A consumer takes a row
   under a short lease in one short transaction, works with no lock held,
   and reports in another. The attempt number is a fencing token: a
   consumer whose lease ran out cannot report a row that was taken again. A
   row is not handed out while an earlier row of the same workflow is
   undelivered.
5. **Deduplication is the consumer's, with help.** `consumeOnce(consumer,
   row, effect)` records that a named consumer acted on a row in the same
   transaction as the effect, for consumers whose effect is a database
   write. For an effect outside the database the row's stable id
   (`<workflow id>:<seq>`) is what the receiver dedupes on. Exactly-once
   delivery to something outside the database is not promised.

## Consequences

- A trigger is logic outside the TypeScript code. It is small, covered by
  tests that drive the real engine, and listed with its rollback beside
  the migration.
- Only status changes are announced. A workflow that stays `paused` while
  the reason for its hold changes announces nothing.
- One writer at a time is SQLite's rule, so `seq` needs no further care. A
  move to another database would need the per-workflow sequence looked at
  again.
- Rows are never removed yet. A purge of delivered rows older than some
  age is needed before long-running use.
- The Temporal engine path writes the same `workflows` rows only where it
  uses this storage; it has not been run here, so nothing is claimed for it.

## Rejected

- **Writing the row from each code path.** Six places today, and the next
  one would be missed.
- **Polling `workflows` for changes.** Misses a status that changes twice
  between polls, and cannot say what the status was before.
- **A message broker.** New infrastructure, with its own failure between
  "stored" and "sent", which is the problem an outbox exists to remove.
