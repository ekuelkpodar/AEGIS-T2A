# What a refused request leaves behind

For an assessor: when AEGIS refuses a request, where is that written,
and what does the record hold? This page lists every refusal on the
routes that create, plan, run, approve, settle, resume, cancel,
execute or reconcile. It describes what the software does. It makes
no claim about any control being met.

`tests/docs/refusal-records.test.ts` checks that every event type and
code in the tables below is one the source still uses. The behaviour
itself is tested where each section says.

## Four places a record can be

- **Audit ledger.** A signed, chained event (`GET /api/v1/audit/events`
  for an assessor; the tenant's own export for its administrator).
  A refusal is an event that is not successful, with a code and a
  fixed sentence for its reason.
- **The operation's events.** A governed release keeps its own
  timeline. It is in the operation's evidence package and on its page
  in the console.
- **The tenant registry's events.** The registry of a tenant's people
  and agents keeps its own signed, chained record
  (`GET /api/v1/tenant/registry-events` for its administrator).
- **A counter.** `aegis_requests_turned_away_total`, on the metrics
  page, by reason. No record of who.

## What a refusal record holds, and what it leaves out

It holds who asked (from the authenticated token, never from the
body), what they asked about, when, the code, and the policy decision
where the policy was asked.

It leaves out the words of the request, a model's answer or error,
and a reviewer's note. The reason is one of a fixed list of
sentences. The tests put a marker in each of those texts and find it
in no record.

A refusal stands whether or not its record can be written. A ledger
that fails is counted in `aegis_audit_record_failures_total` and the
caller gets the same refusal. (For an action it is the other way
round: no record, no action.)

## Refusals kept in the audit ledger

Tested in `tests/api/routes-auth.test.ts`, and for steps in
`tests/executor/authorized-step.test.ts`.

| Request | Refused because | Status | Event | Code |
| --- | --- | --- | --- | --- |
| Create an intent | Blocked by the prompt injection check | 403 | `intent_rejected` | `prompt_injection_blocked` |
| Create an intent | The model fails, or its answer cannot be read | 503 | `intent_rejected` | `intent_parser_unavailable` |
| Create an intent | The model call policy gives no decision | 503 | `intent_rejected` | `policy_unavailable` |
| Create an intent | The model call policy refuses | 403 | `intent_rejected` | `policy_denied` |
| Create an intent | The intent is denied by policy | 403 | `intent_rejected` | `intent_denied_by_policy` |
| Create an intent | The policy engine gives no decision on the intent | 403 | `intent_rejected` | `intent_policy_unavailable` |
| Plan an intent | The intent was denied by policy | 403 | `plan_generated` | `intent_denied` |
| Plan an intent | No plan could be made | 400 | `plan_generated` | `plan_not_generated` |
| Run a plan | The plan belongs to a governed release | 409 | `workflow_started` | `governed_plan` |
| Run a plan | A workflow of the plan is held | 409 | `workflow_started` | `plan_held` |
| Run a plan | A workflow of the plan is running | 409 | `workflow_started` | `plan_in_progress` |
| A step | The intent was denied, or the step policy denies the step | workflow fails | `step_failed` | `policy_denied` |
| A step | The policy engine gives no decision | workflow fails | `step_failed` | `policy_unavailable` |
| A step | The policy allows only under a condition that cannot be met | workflow fails | `step_failed` | `obligation_unsupported` |
| A step | The stored plan was changed after the workflow was made | workflow fails | `step_failed` | `plan_mismatch` |
| A step | The tenant is suspended | workflow fails | `step_failed` | `tenant_not_active` |
| A step | An approval is needed and none is on record | workflow waits | `approval_requested` | `approval_required` |
| Approve a workflow | The approver is the requester | 403 | `approval_denied` | (action `self_approval_refused`) |
| Approve a workflow | The body names an approver | 400 | `approval_denied` | `approver_in_body` |
| Approve a workflow | Another workflow of the plan is running | 409 | `approval_denied` | `plan_in_progress` |
| Approve a workflow | Who requested it cannot be determined | 409 | `approval_denied` | `requester_unknown` |
| Approve a workflow | It is not waiting for approval | 409 | `approval_denied` | `not_awaiting_approval` |
| Reject a workflow | It has run or ended | 409 | `approval_denied` | `not_rejectable` |
| Settle a held write | The resolver is the requester | 403 | `resolution_refused` | `self_resolution` |
| Settle a held write | Who requested it cannot be determined | 409 | `resolution_refused` | `requester_unknown` |
| Settle a held write | The plan was not found | 409 | `resolution_refused` | `plan_not_found` |
| Settle a held write | Held for a missing audit record instead | 409 | `resolution_refused` | `resume_instead` |
| Settle a held write | Not held for an unknown outcome | 409 | `resolution_refused` | `not_held` |
| Resume a workflow | Not held for a missing audit record | 409 | `workflow_resumed` | `not_resumable` |
| Resume a workflow | It cannot be resumed here | 409 | `workflow_resumed` | `not_supported` |
| Cancel a workflow | It is held | 409 | `workflow_cancelled` | `held` |
| Cancel a workflow | It has ended | 409 | `workflow_cancelled` | `not_cancellable` |

An event of a type that also records success (`plan_generated`,
`workflow_started`, `workflow_resumed`, `workflow_cancelled`) is a
refusal when it is marked not successful and carries a code.

## Refusals kept on a governed operation

Tested in `tests/release/controls.test.ts` and
`tests/release/acceptance.test.ts`.

| Request | Refused because | Status | Event | Code |
| --- | --- | --- | --- | --- |
| Decide | The reviewer is the requester | 403 | `approval_refused` | `self_review` |
| Decide | The plan digest does not match | 409 | `approval_refused` | `digest_mismatch` |
| Decide | The plan has expired | 409 | `plan_expired` | `plan_expired` |
| Decide | The operation already has a decision | 409 | `approval_refused` | `already_decided` |
| Decide | The operation is not pending review | 409 | `approval_refused` | `invalid_state` |
| Decide | The operation is a simulation | 409 | `approval_refused` | `simulation_only` |
| Execute | The caller is not the requester | 403 | `execution_refused` | `not_requester` |
| Execute | It is not yet approved | 409 | `execution_refused` | `approval_required` |
| Execute | It is a simulation | 409 | `execution_refused` | `simulation_only` |
| Execute | Stopped by the checks before dispatch | 200, state denied | `dispatch_blocked` | (the check's own code) |
| Reconcile | Neither the requester nor an administrator | 403 | `reconcile_refused` | `not_requester_or_admin` |

## Refusals kept on the tenant registry's record

A change that would put one person on both sides of it, or pass on
more than the person holds. Tested in
`tests/release/registry-two-person.test.ts`,
`tests/release/agent-records.test.ts`,
`tests/release/tenant-policy.test.ts`,
`tests/release/delegation.test.ts` and
`tests/api/release-routes.test.ts`. The record names who tried, what
about, the action and the code. The reason the caller typed is not
kept.

| Request | Refused because | Status | Event | Code |
| --- | --- | --- | --- | --- |
| Approve an agent | The caller owns the agent | 403 | `change_refused` | `owner_approval` |
| Suspend or reactivate a person | It is the caller | 403 | `change_refused` | `self_status_change` |
| Change a person's roles | It is the caller | 403 | `change_refused` | `self_role_change` |
| Retire a person | It is the caller | 403 | `change_refused` | `self_retirement` |
| Confirm a proposed change | The caller proposed it | 403 | `change_refused` | `confirmation_by_proposer` |
| Confirm a proposed change | The change is to the caller | 403 | `change_refused` | `confirmation_of_own_change` |
| Reject a proposed change | The change is to the caller | 403 | `change_refused` | `rejection_of_own_change` |
| Approve a change to the tenant's policy | The caller proposed it | 403 | `change_refused` | `approval_by_proposer` |
| Turn down a change to the tenant's policy | Neither an administrator nor its author | 403 | `change_refused` | `not_admin_or_author` |
| Grant a delegation | The caller is not one of the agent's delegators | 403 | `change_refused` | `not_a_delegator` |
| Grant a delegation | The caller does not hold the grant they name | 403 | `change_refused` | `grant_not_held` |
| Grant a delegation | It is wider than what the caller holds | 400 | `change_refused` | `grant_beyond_held` |
| Grant a delegation | It is to the caller | 400 | `change_refused` | `grant_to_self` |
| Grant a delegation | The grantee already holds the right above the caller | 400 | `change_refused` | `grant_loops_back` |
| Grant a delegation | The chain would be too long | 400 | `change_refused` | `grant_too_deep` |

Not recorded on the registry's record: its refusals for a state that
does not allow the change (409), for a person or agent that is not in
the caller's tenant (404), and for a request it cannot read (400,
which includes a grant that would last too long).

## Refusals that are counted only

Tested in `tests/api/routes-auth.test.ts` and
`tests/api/release-routes.test.ts`.

| Turned away because | Status | Reason on the counter |
| --- | --- | --- |
| No bearer token | 401 | `missing_token` |
| A token that does not verify | 401 | `invalid_token` |
| The token does not carry the role | 403 | `role_not_in_token` |
| The tenant's registry does not give the role | 403 | `role_missing` |
| The caller is not in the registry | 403 | `unknown_principal` |
| The caller or the tenant is suspended | 403 | `forbidden` |
| The request names another tenant | 403 | `tenant_mismatch` |
| An installation setting, asked for by a tenant's administrator | 403 | `installation_operator_required` |

## A change that is recorded before it is made

Not a refusal, but found in the same sweep: `POST /feature-flags`
left no record until 2026-12-31. It now writes `feature_flag_set`
first, with who and which flag, and makes no change when that record
cannot be written (503 `audit_unavailable`). Tested in
`tests/api/routes-auth.test.ts`.

The same for the installation's Ollama: a model pulled or deleted
through `POST /settings/ollama/pull` or
`DELETE /settings/ollama/models/:modelName` left no record until
2026-12-31. Each now writes `local_model_changed` first, and Ollama
is not asked when that record cannot be written. Tested in
`tests/api/f10-routes.test.ts`.

## Refusals that leave no record

- A body or query the route cannot read (400). Nothing was attempted.
- A thing that is not the caller's to see (404). A record would have
  to be written to a tenant that is not theirs, or to none.

## The governance proxy

The separate governance proxy (`src/governance/server.ts`) keeps its
own audit events. Since 2026-12-31 it keeps one for every outcome of
a request to act once the agent's token is validated: a decision of
the policy engine, a denial because the engine could not be reached
or failed, a refusal for the rate limit or the budget, and an action
let through by an override token. A request with no valid token
leaves none. Tested in `tests/governance/proxy-audit-outcomes.test.ts`
and `tests/e2e/governance-proxy.test.ts`.

## Open

Whether a request turned away for its role belongs in the audit
ledger, and whether a plan that is made should name the person who
asked for it rather than `system`, are the owner's decisions:
questions 28 and 29 in `docs/enterprise/STATUS.md`.
