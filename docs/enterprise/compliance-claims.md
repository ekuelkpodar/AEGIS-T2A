# Compliance claims: what each dimension is, and what carries it today

The brief asks that these be shown as distinct dimensions and never
folded into one "compliant" mark: applicable, mapped, partially
supported, tested, evidence current, expired, independently assessed.
This table says where each one stands. Nothing in AEGIS says a control
is met, certified or legally satisfied; that is the assessor's
judgement.

## Dimensions

| Dimension | What it would mean | Carried today | By what |
|---|---|---|---|
| Applicable | The assessed organisation has said this control is in scope for it | No | Nothing. It is the organisation's statement, per tenant; the program cannot derive it. Needs the owner's decision on who may record it |
| Mapped | A policy rule is mapped to the control | Yes | `compliance/catalog/mappings/aegis-policies.json`; `GET /compliance/controls` (`mappings`), `GET /compliance/gaps` (controls with none) |
| Partially supported | How far the rule goes toward the control | Yes | `coverage` on each mapping: `implements`, `partial` or `supports`, with a written `rationale`. No entry is `implements`, because a rule covers only actions that pass through AEGIS |
| Tested | A test exercises the rule | Narrowly | `tested` and `test_file` on each mapping, from `compliance/catalog/tested-rules.json`. It records that a test of the rule's own policy names the rule id (a comment, or another policy's test, does not count). `aegis catalog rules`, run in CI, fails if the record and the Rego disagree. It does not show the rule is right, and says nothing about the control |
| Evidence current | A tenant's ledger holds a recent decision made under the rule | Dates and counts only | `GET /tenant/compliance/evidence`: per mapped rule, how many of the caller's tenant's events record a decision under it (`policy_decision`, inside each event's signature), by outcome, with first and latest time. Nothing is called current: that needs a period. A rule no action has reached shows zero, which is not a failing |
| Expired | The evidence is older than the period it is good for | No | Needs that period, which is the owner's decision (see retention in `STATUS.md`) |
| Independently assessed | An assessor outside the installation has recorded a finding | No | Nothing, and nothing in the program may set it on its own. It needs a record that names the assessor and the artifact they signed |

Measured on this tree: 102 rules across 10 policies, each mapped exactly
once, each named in a test of its own policy.

## Fields each claim needs

| Field | Carried today | Where |
|---|---|---|
| Framework version | Yes | `version` on each framework file and in both views |
| Source | Yes | `source` on each framework: title, URL, published, retrieved, notes. A source that could not be checked says so in `notes` (the OWASP agentic list is marked PENDING VERIFICATION) |
| Owner | No | No field names who answers for a mapping |
| Scope | In prose only | The mapping file's description and each rationale say "actions that pass through AEGIS"; there is no field |
| Review date | No | `source.retrieved` is when the framework text was fetched, not when a mapping was last reviewed |
| Artifact reference | Partly | The rule (`policy_id`, `rule_id`), its rationale, the test file that names it, and per tenant the count and dates of its recorded decisions. The events themselves are in the tenant's audit export, not referenced one by one |

## Where a person sees it

`/evidence.html` in the console shows the tenant's view: one row per
mapped rule under its control, with coverage, test and the ledger's
count in separate columns and no combined mark. A rule with no recorded
decision reads "None recorded" in the same grey as any other absence,
not as a failing. A framework no rule is mapped to is named, and a
source pending verification keeps its label. Checked in a browser
against a local server with two synthetic tenants: each saw only its
own counts; a caller without the role, of no tenant, or with a refused
token got an explanation and no table; nothing was requested from
another origin; no sideways overflow at 1280 or 390 pixels wide. That
check was run by hand with a browser already on the build machine and
is not part of the test suite, which has no browser dependency;
`tests/api/ui-assets.test.ts` covers what can be checked without one.

## What this does not let anyone say

- "Tested" on a mapping is about the rule, not the control.
- A mapping with coverage `partial` or `supports` and a passing test is
  still not a met control.
- `/compliance/controls` and `/compliance/gaps` are the same for every
  tenant: they describe the policies shipped with the installation, not
  what a tenant did. `/tenant/compliance/evidence` is the one view of what
  a tenant's ledger holds.
- A decision recorded under a rule shows the rule was applied to an
  action. Many decisions are not stronger proof of a control than few.
- Decisions made under a policy and rule the catalog does not map (a
  policy service that did not answer, for one) are listed apart, and
  decision text that cannot be read is counted and not guessed at.

## The compliance gaps page

`/gaps.html` shows the catalog's gap report to an assessor and makes
no claim of its own. It reads `GET /api/v1/compliance/gaps` for the
report and `GET /api/v1/compliance/controls` for each framework's
publisher and source, and writes nothing. Per framework it shows the
server's counts (controls counted, with no rule mapped, and one count
per coverage word), the controls with no rule mapped, and the controls
with a rule mapped together with the coverage word and the rule ids.
It adds up nothing and shows no share or score. The server's note is
shown first, beside "A mapped control is not a met control", and the
page says it is a reading of the catalog shipped with the server, the
same for every tenant, and not a certification or a legal finding. A
framework whose source notes begin with the catalog's PENDING
VERIFICATION label carries the text label "Source pending
verification", and every framework's source notes can be read in full
on the page. A source's address is shown as text and is not followed.
Checked by `tests/api/ui-assets.test.ts`, which also refuses the words
"compliant" and "certified" anywhere in the page, and by hand in a
browser at 1280 and 390 wide.
