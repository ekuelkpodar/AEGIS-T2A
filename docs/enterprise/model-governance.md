# Model governance and cost (Enterprise M7)

Status: **in progress**. What is recorded about a model call today, what
it costs, and what the brief asks for that is not there.

## What a model call records

Every model call goes through one gate (`src/providers/llm/governed.ts`).
It asks the policy first, and writes a `model_called` audit event
whether or not a request was sent.

| The brief asks to record | Today | Where |
| --- | --- | --- |
| Model provider | recorded | `model_called` event, `model_usage.provider` |
| Model version | partly: the model name the provider answered with; no separate version or digest | `model_called` outputs |
| Approved deployment region | not recorded | |
| Prompt template digest | not recorded (message count and character count only) | `model_called` inputs |
| Tool schema versions | not recorded on the call; named operations carry a digest of their own | `src/executor/named-operations.ts` |
| Evaluation dataset version | not recorded; there are no evaluations | |
| Provenance | not recorded | |
| Data classification | not recorded on the call | |
| Owner | not recorded per model | |
| Which models may be called | recorded: an installation list and a tenant's own list, enforced by policy | `policies/model.rego`, `tenant_policy.approved_models` |
| Tokens used | recorded as the provider reported them, per tenant and day; a call with no reported counts is counted as such | `model_usage` |
| A limit on use | recorded: a tenant's daily token limit, enforced by policy | `tenant_policy.daily_token_limit` |

## What usage costs

`GET /api/v1/tenant/model-usage/cost` (operator, approver, assessor or
policy author; the caller's own tenant) returns the tenant's measured
usage with its cost under the installation's recorded rate cards
([ADR 0007](./adr/0007-rate-cards.md)).

- **No card, no cost.** AEGIS ships no prices. The host operator records
  a card with `aegis rates record --file card.json` and lists them with
  `aegis rates list`. A recorded version is never changed.
- **A missing price is unknown, never zero.** A row is `priced` with an
  amount, currency and the card version used, or `unknown` with the
  reason (`no_rate_card_for_day`, `model_not_on_rate_card`). Unknown
  rows are in no total and are counted separately.
- **Exact.** Prices are decimal text; amounts are exact decimal text
  worked out in whole numbers. Nothing is rounded.
- **One total per currency.** Nothing is converted.
- **`complete` is false** when any row is unknown or any call reported
  no token counts.
- **Not an invoice.** The answer says so in `note`.

A card:

```json
{
  "schema": "aegis.rate-card/v1",
  "cardId": "synthetic-card",
  "version": "1",
  "currency": "XTS",
  "effectiveFrom": "2026-12-01",
  "source": "Synthetic prices for tests. XTS is the code reserved for testing; no real provider or price.",
  "prices": [
    { "provider": "synthetic", "model": "synthetic-small",
      "inputPerMillionTokens": "0.075", "outputPerMillionTokens": "0.3" }
  ]
}
```

Tests: `tests/providers/rate-card.test.ts`,
`tests/api/release-routes.test.ts`.

## Not done

From the brief's M7, with nothing built yet: recording region, prompt
template digest, tool schema versions, provenance, classification and
owner per call; offline evaluation, shadow mode, limited rollout,
suspension and rollback of a model configuration; reserving budget
before paid work and reconciling it; deduplicated billing events;
connector and infrastructure charges, retries and review time; cost per
verified outcome; a baseline for cycle time and labor.

Known and left alone: the older in-memory tracker
(`src/governance/budget/token-usage.ts`) prices an unknown model at a
default and adds binary fractions. A test pins that. It feeds the older
budget service only; the tenant cost above does not use it.
