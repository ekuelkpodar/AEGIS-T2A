# ADR 0007: Rate cards for model usage

Status: accepted, 2026-12-30. Scope: migration 40,
`src/providers/llm/rate-card.ts`. The brief (M7): "Version rate cards
and currency. Use integer minor units or exact decimal arithmetic",
"Missing prices are unknown, never zero by default", and, before adding
infrastructure, "a short architectural decision record".

## Context

Measured token counts are kept per tenant and day (`model_usage`,
migration 25). Nothing durable says what they cost. The older in-memory
tracker (`src/governance/budget/token-usage.ts`) carries a price list in
source, prices a model it does not know at a default, and adds binary
fractions (`tests/providers/rate-card.test.ts` pins both). It is left as
it is: it feeds the older budget service and changing it is a separate
decision.

## Decision

1. **One additive table, `rate_cards`, in the application database.** A
   row is one version of a card: currency, the first UTC day it applies
   to, where the prices came from in the recorder's words, the prices,
   a digest, and who recorded it and when.
2. **AEGIS ships no prices.** A card is recorded by the host operator
   from a file (`aegis rates record --file`). Until one is, every cost
   reads as unknown. The only card in the repository is a test fixture
   in the currency code reserved for testing (XTS).
3. **A version is never changed.** The same content again is left alone;
   other content under a recorded version is refused. A changed price is
   a new version with its own starting day, and two cards cannot start
   on the same day, so the card in force on any day is never in doubt.
4. **Prices are decimal text; arithmetic is in whole numbers.** A price
   per million tokens has at most six decimals. Cost is
   tokens x price, held as a whole number of 10^-12 units of currency,
   so nothing is divided and nothing is rounded. Amounts are returned as
   exact decimal text. A number in a card is refused.
5. **A missing price is unknown.** No card for the day, or no entry for
   exactly that provider and model, gives `status: unknown` with the
   reason. It is in no total. No default price, no nearest name.
6. **Currencies are kept apart.** One total per currency; nothing is
   converted.
7. **It is a computed charge, not an invoice,** and the answer says so:
   discounts, minimums, taxes and charges that are not per token are not
   in it. Calls whose provider reported no token counts are counted and
   named as left out.
8. **Recording a card is an audit event** (`rate_card_recorded`) with
   the card's id, version, digest and who ran the command.

## Consequences

- Usage from before a card's first day stays unknown unless a card with
  an earlier day is recorded. That is the recorder's choice to make.
- One card applies to the whole installation. Prices that differ by
  tenant (a tenant's own contract) are not expressible; that would need
  a decision about who may record them.
- Nothing is reserved against a budget and nothing is deduplicated per
  billing event here: usage is a per-day total, not a ledger of events.
  Those parts of the brief are not done.

## Rollback

`DROP TABLE rate_cards;` then delete `schema_version` row 40. Version 39
code runs unchanged. Recorded cards are lost; the `rate_card_recorded`
audit events are not.
