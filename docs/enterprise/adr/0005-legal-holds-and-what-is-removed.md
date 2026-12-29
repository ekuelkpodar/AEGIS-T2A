# ADR 0005: Legal holds, and what the installation removes

Status: accepted, 2026-12-29. Scope: migration 37, `src/audit/legal-hold.ts`,
the two purges named below. The brief: "Include retention, access
controls, legal holds and recovery procedures."

## Context: what is removed today

Read from the code (every `DELETE FROM` and file removal under `src/`):

| Held in | Removed by | When |
|---|---|---|
| `audit_events` | nothing; triggers refuse update and delete (migration 33) | never |
| Kept checkpoints and key files (`AEGIS_AUDIT_CHECKPOINT_DIR`) | nothing; files are never written over | never |
| `intents`, `plans`, `workflows`, `step_attempts`, `workflow_runs`, release operations, `model_usage`, policy versions | nothing | never |
| `workflow_outbox`, `workflow_outbox_consumed` | `purgeDeliveredOutbox`, from the outbox consumer | delivered rows older than 7 days, except each workflow's newest |
| `workflow_payloads` (plan payloads handed to Temporal) | `purgeExpiredPayloads`, and on reading an expired one | after the row's own `expires_at`, when it has one |
| `ephemeral_credentials` | the secrets broker | after expiry. A record that a credential existed, not evidence of what was done; its issue is in the ledger |
| In-memory indexes and token tables | their own clean-up | not stored, not evidence |

So no setting removes evidence of record, and two purges remove working
copies of things the ledger also records. There is no retention period
anywhere, and nothing to stop a purge when records must be preserved.

## Decision

1. **A hold is a record, placed by an installation administrator, on one
   tenant or on the whole installation.** `legal_holds`: who placed it,
   when, why, and who released it and when. A hold is never deleted;
   releasing one sets its release fields. The reason is free text an
   administrator writes; it is stored as given and is not put in the
   ledger (only the hold's id, its scope and the acts are).
2. **Placing and releasing are audit events, written first.** If the
   ledger cannot take the event, the hold is not placed or released.
3. **While a hold is active, both purges pass over what it covers.**
   Outbox rows by their `tenant_id`; plan payloads by their plan's
   tenant. A hold on the installation covers every row, including rows of
   no tenant. An expired payload under a hold still reads as expired; it
   is only not removed.
4. **No retention periods are set here.** How long each kind of record
   must be kept is the owner's to decide, per contract and regulator.
   Until then nothing new is removed, and the 7 days of the outbox stay a
   constant.
5. **Not a tenant's own act, for now.** A tenant's administrator cannot
   place or release a hold. Whether they should see holds on their tenant
   is left open: a hold can be something its subject is not told of.

## Consequences

- A later purge of any other table has to ask the same question; the
  check is one function (`holdCovers`) and one SQL fragment
  (`NOT_HELD_SQL`).
- A hold does not stop an administrator of the database or the disk. It
  stops this program's own removals.
- Backups, restoring from them, and who may read what (the brief's
  "access controls" and "recovery procedures") are not decided here.

## Rollback

`DROP TABLE legal_holds`, then delete `schema_version` row 37. Version 36
code runs unchanged and purges as before; any hold in force stops being
respected, so release or note holds before rolling back.
