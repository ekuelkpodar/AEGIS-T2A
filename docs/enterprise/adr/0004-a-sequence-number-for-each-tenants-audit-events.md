# ADR 0004: A sequence number for each tenant's audit events

Status: accepted, 2026-12-29. Scope: migration 36, `src/audit/index.ts`.

## Context

The audit ledger is one hash chain for the installation. A tenant can ask
whether the chain holds and how many of its events are in it, but a copy
of only its own events cannot show that none is missing from the middle:
the chain's links run through other tenants' events, which it may not see.
The brief asks for "versioned append-only records with tenant, monotonic
stream sequence".

## Decision

1. **A number per tenant, on the event.** A new event that belongs to a
   tenant carries `tenantSeq`: 1 for that tenant's first numbered event,
   then 2, 3, ... with no gaps. An event that belongs to no tenant carries
   none.
2. **Inside what the signature covers.** `tenantSeq` is part of the signed
   event, like `tenantId`. A number cannot be changed, or given to another
   event, without the signature failing. It is left out when there is
   none, so events of no tenant are signed exactly as before.
3. **Assigned under the ledger's write lock.** The number is read (highest
   so far for the tenant, plus one) in the transaction that reads the
   chain's head, signs and writes. Two processes cannot give out the same
   number; a unique index on `(tenant_id, tenant_seq)` makes the database
   refuse it if code ever tried.
4. **Older events get no number.** They are signed; giving them a number
   would mean signing them again, which is rewriting the ledger. A tenant's
   numbering starts with its first event after migration 36. Verification
   treats an unnumbered event as "from before numbering" and requires only
   that the numbered ones run 1, 2, 3, ... in the order written.
5. **The installation's chain stays as it is.** The numbers add to it and
   replace nothing: one chain, one order, one place to verify.

## Consequences

- Verification of the whole ledger, and of a tenant's view of it, also
  reports a gap, a repeat or a step back in a tenant's numbers.
- This prepares, and does not yet provide, a copy of one tenant's events
  that verifies by itself. Such a copy can then show a gap in the middle
  from the numbers alone; what is missing from the end still needs a
  checkpoint that names the tenant's highest number.
- Rollback is not free once numbered events exist: code from before this
  change does not put `tenantSeq` back into what it verifies, so those
  events would fail verification under it. The column can be dropped only
  on a ledger that holds no numbered event.
- One more indexed read per append for an event with a tenant.

## Rejected

- **A chain per tenant instead of one for the installation.** Loses the
  single order across tenants that the checkpoints and the release
  evidence rely on, and would need the existing events re-signed.
- **The number outside the signature.** Whoever can write the table could
  renumber after removing an event.
- **Numbering old events.** Rewrites signed history.
