# Recovery: what to copy, and what to check after a restore

Maturity: a procedure and a tested check. No backup tooling ships with
AEGIS, nothing here is scheduled, and where copies are kept is the
owner's to decide (see `STATUS.md`).

## What an installation consists of

| What | Where | Without it |
|---|---|---|
| The database | `DATABASE_PATH` (SQLite, with its `-wal` and `-shm` files while open) | Everything is gone: the ledger, plans, workflows, tenants, policies, holds |
| The key store | `AEGIS_KEYSTORE_DIR`, opened with `AEGIS_KEK` | No stored signature can be checked by the installation, and nothing new is signed with the old keys. The key-encryption key is not in the directory: keep it where the directory's copies are not |
| Kept checkpoints | `AEGIS_AUDIT_CHECKPOINT_DIR` | A restored ledger cannot be shown to be complete |
| Public keys handed out | `aegis keys export` | Outside verifiers still have theirs; a new export only repeats what the key store says |

The checkpoint directory is what tells a restored ledger from a complete
one, so it must not live only inside the same backup as the database: a
restore that takes both back to the same moment has nothing to be
compared with.

## Taking a copy

Copy the database as it is at one moment. With the server stopped, copy
the database file (after a clean stop there is no `-wal` file). With it
running, use SQLite's own snapshot (`VACUUM INTO '<new file>'`, or the
`sqlite3` tool's `.backup`); copying the file alone while it is being
written can give a copy that is not whole. Copy the key store directory,
and keep `AEGIS_KEK` apart from it.

## After a restore, before serving anyone

1. `aegis audit --verify`. The ledger's chain and every signature. Exit 0
   and `Valid: true` say the restored ledger is whole *as far as it
   goes*. A ledger restored from an old copy passes this.
2. `aegis audit --against <newest kept checkpoint>`. This is the step
   that shows loss. `Holds: true` with a count of events written after
   the checkpoint: nothing the checkpoint covers is missing. `Holds:
   false` and exit 1: the restored ledger is short of the checkpoint, and
   the message says how many events it holds against how many the
   checkpoint covers. Events written after the newest kept checkpoint and
   before the failure cannot be shown either way; the checkpoint interval
   (`AEGIS_AUDIT_CHECKPOINT_INTERVAL_MINUTES`, default 60) is the most
   that can be lost without it showing.
3. `aegis audit --verify-checkpoints <dir>`. The kept checkpoints
   themselves, with public keys alone; it needs neither the database nor
   the key store, and can be run somewhere else entirely.

If step 1 reports for every event that "the key that signed it is not in
this key store", the database was restored without its key store, or with
another installation's: restore the key store that belongs to it. This is
reported apart from an event that was changed after it was written.

If step 2 does not hold, do not start the server on that database as if
it were complete. What was lost is evidence; decide with whoever owns the
records before any new event is appended after the gap.

## Secret-looking text already in the ledger

`aegis audit --scan-secrets` reads every event's stored text through the
redaction patterns and lists the events that match, by id and field
name, never the text; exit 1 if any does. Earlier code signed a failed
step's error text into the ledger as given
(`redaction-paths.md`), so an installation that ran it may have such
events. An event cannot be changed or removed. For each match: read the
event where access to it is controlled, treat any credential in it as
disclosed, and rotate that credential. Exports of the ledger taken
before carry the same text. The scan finds what the patterns find and
no more.

The same command lists the workflows and step executions whose stored
error text matches, by table and id. Those rows can be corrected:
`aegis audit --redact-stored` rewrites that text through the same
patterns and never touches the ledger. It writes one audit event first
(`stored_text_redacted`: who ran it, taken from the machine's user name,
and how many rows of each table), and rewrites nothing if the event
cannot be written. Rows of a workflow that is still running are left,
since the engine holding it would write its own copy back; run the
command again once it has ended. A row whose text changed between the
reading and the writing is left alone. Run with the server stopped or
running; it takes the same write lock everything else does.

## What this does not cover

- Workflows that were running at the moment of the copy: on start, the
  engine's own recovery takes them over (see `execution-paths.md`); a
  write sent after the copy was taken is not known to the restored
  database and is not reconciled by anything here.
- Legal holds are rows in the database and come back with it; a hold
  placed after the copy was taken is lost with everything else after it.
- Temporal's own store, Vault and OPA bundles, where those are used.

Tested in `tests/cli/recovery.test.ts`, with the real command against
copies of a database taken at two moments: a current copy holds (two
events after the checkpoint are counted), an early copy verifies by
itself and fails against the kept checkpoint, a restore without the key
store is reported as that, and the kept checkpoints verify with no
database and no key store.

## Imported graph observations

Observations imported with `aegis graph import` live in the application
database (`graph_observations`, migration 39) and are restored with it.
An import is safe to repeat, so after a restore the same files can be
imported again: what is already there is reported unchanged. An import
never removes anything. Rolling migration 39 back (drop the table, then
delete schema_version row 39) loses the observations and keeps the audit
events that record each import
([ADR 0006](./adr/0006-imported-graph-observations.md)).

## The recovery queue in the console

`/recovery.html` reads `GET /api/v1/workflows/held` (approver) and
lists the caller's own tenant's held workflows, newest first. What a
held workflow's record holds, and so what the page shows: the workflow,
the reason (`unknown_outcome` or `audit_record_missing`), the step, the
attempt with no known end and when it was sent (or "not recorded"), and
the error text stored with the hold. The page says in words why each
kind is held and what ends the hold, and shows a reason it has no words
for as exactly that.

For a workflow held for an unknown outcome the page offers one action,
*Record outcome*, which uses `POST /api/v1/workflows/:id/resolve-step`
(approver; body `{ happened, note }`, the note 3 to 500 characters; the
resolver is taken from the token). The form says what each answer sets
off, as the engine states it: "it happened" counts the step as
completed and the rest of the plan runs; "it did not happen" counts it
as failed and the earlier steps are undone. A second screen repeats
exactly what will be recorded and by whom, and only its button sends
the answer, once. The server's refusals are shown in words and say
nothing was recorded: the caller requested the workflow, it is no
longer held, it is held for a missing audit record, it is not the
caller's tenant's. When no answer comes back the page says it is not
known whether the answer was recorded and does not offer to send it
again until the list is refreshed. A workflow held for a missing audit
record gets no action on the page; resuming it is an operator's API
call. An empty
list says only that no workflow is held. A caller without the approver
role, an unregistered caller and an unreachable server each get an
explanation and no rows. The server lists at most two hundred and does
not say when it stopped there, so the page says there may be more when
it shows two hundred.

Checked by `tests/api/ui-assets.test.ts` and by hand in a browser at
1280 and 390 wide with two synthetic tenants, each seeing only its own. In the
same check an approver's answer for their own request was refused and
nothing was stored; an answer for another person's request, reviewed,
gone back from once and then confirmed with a double click, was sent
once and stored on the attempt with the approver's name and note.
