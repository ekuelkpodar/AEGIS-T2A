# Model governance and cost (Enterprise M7)

Status: **in progress**. What is recorded about a model call today, what
it costs, and what the brief asks for that is not there.

## What a model call records

Every model call goes through one gate (`src/providers/llm/governed.ts`).
It asks the policy first, and writes a `model_called` audit event
whether or not a request was sent.

| The brief asks to record | Today | Where |
| --- | --- | --- |
| Model provider | recorded | `model_calls.provider`, `model_called` event |
| Model version | partly: the model name the provider answered with; no separate version or digest | `model_calls.model` |
| Approved deployment region | not recorded | |
| Prompt template digest | recorded: sha256 of the system messages as sent | `model_calls.prompt_template_digest` |
| Tool schema versions | not recorded on the call; named operations carry a digest of their own | `src/executor/named-operations.ts` |
| Evaluation dataset version | not recorded; there are no evaluations | |
| Provenance | not recorded | |
| Data classification | recorded where the call is for a stored intent: the intent's sensitivity | `model_calls.data_classification` |
| Owner | not recorded per model | |
| Which models may be called | recorded: an installation list and a tenant's own list, enforced by policy | `src/governance/policy/opa/model.rego`, `tenant_policy.approved_models` |
| Tokens used | recorded as the provider reported them, per call and as totals per tenant and day; a call with no reported counts says so | `model_calls`, `model_usage` |
| A limit on use | recorded: a tenant's daily token limit, enforced by policy | `tenant_policy.daily_token_limit` |

The audit event keeps hashes of a call's sizes and token counts, not
the values, so they cannot be read back from it. The per-call ledger
([ADR 0008](./adr/0008-model-call-ledger.md)) is where they can be read.

## The call ledger

`GET /api/v1/tenant/model-calls?from=&to=&intentId=&maxCalls=`
(operator, approver, assessor or policy author; the caller's own
tenant; the thirty UTC days ending today unless a period is given; 100
calls unless `maxCalls` says otherwise, at most 500) returns one row per
request sent to a provider, newest first: when, provider and model,
purpose, the actor, the stored intent, how it ended (`answered`,
`blocked` by the output checks, `no_answer`), the reported token counts
or null, the prompt template digest, the intent's classification, the
policy decision, and its cost or the reason it has none
(`tokens_not_reported`, `no_rate_card_for_day`,
`model_not_on_rate_card`).

No prompt and no reply is kept. A call the policy refused and a
completion the prompt cache served sent nothing and are not rows. Calls
from before the ledger was added are in the per-day totals only. The
answer lists these under `notHere`.

Tests: `tests/providers/model-call-ledger.test.ts`,
`tests/api/release-routes.test.ts`.

## The daily token limit when calls arrive together

Measured by `tests/providers/token-limit-concurrency.test.ts`, with a
limit of 15 tokens and calls that each report 10:

| How the calls arrive | Sent | Refused | Day's total | Over the limit by |
| --- | --- | --- | --- | --- |
| Five, one after another | 2 | 3 | 20 | 5 (less than one call) |
| Five at once | 5 | 0 | 50 | 35 |

One after another, the limit holds to within one call: the call that
crosses it is not stopped, the next is. At once, every call is judged
against a total that none of them has added to yet, so all go through.
The limit is seen again as soon as they have answered. Nothing is held
back before a call is made; that is the brief's "reserve budget
atomically before paid work", and it is not built. It needs a decision
first: how many tokens to hold for a call whose size is not known until
it answers.

## The model cost of one piece of work

`GET /api/v1/intents/<id>/model-cost` and
`GET /api/v1/workflows/<id>/model-cost` (operator, approver or assessor;
seen by whoever may see the intent or workflow, and a 404 otherwise,
the same answer a missing one gets) add up the ledger rows that name
the intent, in the intent's own tenant:

- how many requests were sent and how each ended, and how many reported
  no token counts;
- the reported tokens;
- the cost per currency under the recorded rate cards, the number of
  calls whose cost is unknown, and `complete`, which is false when any
  call is left out of the totals or there is no call at all.

An intent with no row says so in `tied: false` and in its note: no
model call in the ledger is tied to it, which is not a cost of zero.
Calls from before the ledger existed and calls made for no stored
intent are tied to nothing. A workflow is led to its intent by its own
stored row. A governed release that names no intent has no model call
tied to it.

One known gap: an intent stored before intents carried a tenant has
none on its row, while its calls are stored under its caller's tenant;
such an intent reads as having no call tied to it.

In the console, the ownership page has a *Show* control on each
workflow's row that reads that workflow's model cost when asked: the
calls sent and how they ended, the tokens, the amount per currency, and
how many calls have no known cost, in which case it says the amount is
not the whole cost. A workflow with no call tied to it says so and that
this is not a cost of zero. Checked by hand in a browser with two
synthetic tenants.

Tests: `tests/providers/model-call-ledger.test.ts`,
`tests/api/tenant-graph-route.test.ts`.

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

## Cost per verified outcome

`GET /api/v1/operations/outcomes/cost?from=YYYY-MM-DD&to=YYYY-MM-DD`
(any member of a tenant; the caller's own tenant; the thirty UTC days
ending today when no period is given, at most 366 days) returns
(`src/release/outcome-cost.ts`):

- **Outcomes in the period**, kept apart: live releases that ended
  verified, recovered, failed, ended some other way (denied, canceled,
  left for a person), or have not ended; and simulation-only runs. A
  simulated run is never a verified outcome, whatever its state.
- **The tenant's priced model cost in the period**, with what is
  unknown and the card versions used.
- **Cost per verified outcome**, only when all of this holds: at least
  one live release ended verified, every usage row in the period is
  priced, every call reported its tokens, there is some cost, and it is
  in one currency. Otherwise `available: false` with the reasons
  (`no_verified_outcomes`, `cost_unknown_for_some_usage`,
  `no_cost_recorded_in_period`, `several_currencies`).
- **What is and is not in it.** Only model tokens at the recorded card.
  Connector charges, infrastructure and people's review time are not.
  No baseline or saving is recorded, so none is shown.

What it is not: the cost of any one release. Model usage is kept per
tenant and day and nothing ties a model call's tokens to a release
(a test pins the usage table's columns so this cannot change
unnoticed). The figure is the tenant's whole priced model cost in the
period over its verified live releases in the period. A release is
placed in the period by when its record last changed. When the division
does not come out even the amount is cut to twelve decimals and
`exact` is false.

Tests: `tests/release/outcome-cost.test.ts`,
`tests/api/release-routes.test.ts`.

## The page

`/cost.html` in the console shows both answers for the caller's own
tenant and a chosen period (`frontend/cost.html`, `frontend/js/cost.js`).
It works nothing out: amounts are shown as the server gave them, an
unknown cost is shown as unknown with its reason, and "Unavailable" is
shown with each reason in words. A period the server refuses leaves the
figures on the page and says they are not for the period asked for.
Checked by the asset test (`tests/api/ui-assets.test.ts`) and by hand in
a browser on two synthetic tenants at 1280 and 390 wide: each saw only
its own usage; a token with no fitting role and an unregistered caller
each got an explanation and no figures; no request left the server's
origin; no overflow.

Below the usage, the page lists the period's single calls from the
ledger, newest first: when, the model, the purpose, how the call ended
(answered; answered and the reply withheld by an output check; sent and
no answer came back), the tokens or "not reported", the cost or why it
is unknown, and the intent the call was for or "none recorded". It is a
read of its own, so when it fails the figures above stay and the list
says it could not be read and shows no earlier rows. A list cut at its
limit says so and that earlier calls may be missing. An empty list says
that this does not by itself mean no call was made, and names what the
list does not hold. Checked by hand in a browser with two synthetic
tenants, each seeing only its own calls.

## Not done

From the brief's M7, with nothing built yet: recording region, tool
schema versions, provenance and owner per call; offline evaluation, shadow mode, limited rollout,
suspension and rollback of a model configuration; reserving budget
before paid work and reconciling it; deduplicated billing events;
connector and infrastructure charges and review time; a baseline for cycle time and labor.

Known and left alone: the older in-memory tracker
(`src/governance/budget/token-usage.ts`) prices an unknown model at a
default and adds binary fractions. A test pins that. It feeds the older
budget service only; the tenant cost above does not use it.
