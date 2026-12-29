# Paths that can act outside AEGIS

Enterprise M3 asks for one policy and execution boundary. This page lists
every place in `src/` found to make an outbound request, start a process
or call a tool handler, and says what stands in front of it today. It was
built by searching the source for outbound-request helpers, `fetch(`,
process launches and the step-executor setters on 27 December 2026; a path
this search missed is not listed. Rows marked "not examined" were found but
not read through.

Do not describe AEGIS as having a single execution boundary until every row
in the second table has moved to the first.

## Behind a gate

| Path | What stands in front of it | Proved by |
|---|---|---|
| Workflow steps, native engine: `POST /plans/:planId/execute`, `POST /workflows/:id/approve`, CLI, Slack / Telegram / WhatsApp channels | `authorizedStepExecutor` (`src/executor/authorized-step.ts`): the step is the stored plan's, the plan matches its checksum, the intent was not denied, the tenant is active, and an approval the plan, step or policy decision calls for is on record for this workflow and plan (signed, 24-hour expiry, not the requester's own). Then the executor: feature flag, the operation's parameter schema for `http` / `webhook` / `zapier` and for named operations (`src/executor/manifests.ts`, `src/executor/named-operations.ts`; see `connector-operations.md`), input DLP, sandbox guard, egress guard for `http` / `webhook`, audit event per step. Stand-in adapters and missing handlers are refused; no adapter is substituted | `tests/executor/authorized-step.test.ts` (includes a check that every call site uses the gate, and the shipped policy on a real OPA), `src/governance/policy/opa/step_test.rego`, `tests/executor/handler-capabilities.test.ts`, `tests/security/egress.test.ts`, `tests/security/input-dlp.test.ts` |
| Workflow steps, Temporal worker (`src/workflow/temporal/worker.ts`) | The same gate and executor. The worker needs the same database as the application; without it every step is refused (`plan_mismatch`) | Wiring only (the call-site check above). **Not run against Temporal in these tests** |
| Governed releases (`src/release/`) | Its own, stricter path: registry facts from published policy data, a policy decision at request and again before each provider write, an approval bound to the plan digest by a different person, evidence signed per event | `tests/release/`, `tests/api/release-routes.test.ts`, the `demo:governed-release` scenarios |

After those stored checks the gate asks the policy decision point about the
step (`aegis.step`: the adapter, action, side effect and risk level as
stored, the operation's own effect, whether it is a write through a generic
adapter, and whether an approval is on record). Anything but ALLOW stops the
step, including no answer (`policy_unavailable`). A step held for approval
(`approval_required`) pauses its workflow at that step; nothing is undone,
and it resumes once an approval is on record. The decision is written on
the step's audit event and signed with it (`policy@revision/rule/outcome`), with the
refusal code when the step was refused. (Native engine; the Temporal path
was not run.) Undoing
a step that already ran is checked against the stored plan and put to the
policy marked as a compensation: the policy does not hold it for an
approval, but a deny, or no answer, stops it, and the workflow records what
was not undone.

### Obligations

An ALLOW from `aegis.step` can come with obligations: conditions the gate
meets itself, after the step has run and before its result goes anywhere
else. Their names are recorded on the step's audit event, after the
outcome (`.../step-allow-read/ALLOW+max_output_bytes`).

| Obligation | Attached by the shipped policy when | What the gate does |
|---|---|---|
| `max_output_bytes` (`value`) | The step only reads. `value` is 1048576 | If the step's outputs, as JSON, are larger, the step fails with `obligation_unmet` and the outputs are dropped. The read itself did happen |
| `hash_outputs` | A named operation's declaration names a data class the policy lists as sensitive (`cui`, `financial`, `phi`, `pii`) | Replaces the outputs with `{ withheld, sha256 }`. The answer is not stored, audited or handed to later steps |

If a decision carries an obligation this version does not know, or one it
cannot read, the step does not run (`obligation_unsupported`). So a policy
can be given a new obligation before the code that meets it, and nothing
runs under it in the meantime. Obligations on anything but an ALLOW are not
read.

Limits: both obligations are met at the gate, on the step's outputs. They do
not bound or hide what the handler itself received in memory, the size limit
is not applied to writes, and a step decision carries no expiry (it is asked
for and used once, immediately; approvals are what expire, after 24 hours).

Not yet the same under Temporal: the Temporal workflow
(`src/workflow/temporal/workflows.ts`) treats a step refused with
`approval_required` as a failed step and starts compensation, where the
native engine waits. Nothing has been run against Temporal, so this is
read from the code, not observed.

## Where a usable approval comes from

The gate accepts one kind of approval: a signed record for this workflow
and the plan as stored, unexpired, from someone other than the requester
(`src/workflow/approval-records.ts`). Only one entry point writes it:

| Entry point | Records a usable approval | Why |
|---|---|---|
| `POST /api/v1/workflows/:id/approve` | Yes | The approver is the authenticated caller, who must hold the `approver` role |
| `aegis workflow approve` (CLI) | No | The command has no signed-in identity. It releases the workflow from waiting and says that no approval was recorded |
| Slack, Telegram and WhatsApp approval buttons | No | Telegram and WhatsApp approve as the person who asked, which the gate would refuse anyway; Slack's approver is a Slack user id that is not tied to a registry identity. Off unless their feature flags are on |

So through the CLI or a channel, a step that needs an approval stays held
(`approval_required`); nothing runs. A test fails if another file starts
writing approval records.

## Attempts at a step (native engine)

Each time the native engine hands a step to the executor it first writes a
row in `step_attempts` (workflow, step, attempt number, whether the step
writes, and an operation id: the SHA-256 of the plan id, the step id and
the step's idempotency key) and closes the row when the step ends:
`completed`, `failed`, `refused` (nothing was run; the refusal's code is
kept) or `uncertain`. A step that cannot be written down is not sent.

- A step that only reads is tried again after an error or a timeout, up to
  its retry limit, as before.
- A step that writes is sent once. If the executor throws or the step
  outlasts its timeout, the send may already have been accepted, so the
  step ends as `outcome_uncertain` and is not sent again. Until this
  change it was sent again, up to three more times, with the earlier send
  still under way.
- A step that writes is not sent while an earlier attempt at it in the same
  workflow is still `running` (the process died mid-send), `uncertain` or
  `completed`. The table also refuses a second completion of a writing
  step in one workflow.

- The executor reports the same thing without throwing when a writing
  step's handler was started and gave no answer: it outlasted the step's
  timeout, or its HTTP request left in full and the answer was lost (a
  timeout, a dropped connection, an answer cut short; `AnswerLostError`
  from the request function in `src/executor/egress.ts`). A request that
  cannot have left (nothing listening, a name that does not resolve, an
  address the egress rules refuse) and an answer outside 2xx stay known
  failures.
- After such a step the workflow is held (`paused`, at that step, with an
  error that starts `outcome_uncertain:`). Nothing is undone and nothing
  more is sent; resuming it does not send the step again. Until this
  change the workflow failed and the earlier steps were undone, though the
  write might have happened.
- A person other than the requester says what they found, with a note:
  `POST /api/v1/workflows/:workflowId/resolve-step` with
  `{ "happened": true | false, "note": "..." }` (role `approver`; the
  resolver is taken from the token). "It happened": the step counts as
  completed, with no outputs since none were seen, and the rest of the plan
  runs through the step gate. "It did not happen": the step failed and the
  earlier steps are undone as after any failure. Either way the step is not
  sent again, the attempt row keeps the resolution, who gave it and the
  note, and a signed audit event (`resolve_uncertain_step`) is written.
- An undo is an attempt too, written down first. An undo that is refused
  (by the step gate, for one) or fails did not undo anything, whether the
  executor throws or reports it: the workflow's error then ends with
  `compensation_incomplete: not undone: <step> (<why>)`. Until this change
  only an undo that threw was noticed, and the executor reports failures
  without throwing, so a refused or failed undo was logged as done. The
  Temporal workflow function has the same check (stand-in tested only).
- The same from the command line: `aegis held list` and
  `aegis held resolve <workflowId> --happened | --did-not-happen --note "..."`.
- A resolution, like an approval, is refused (409) when the stored intent
  does not say who asked: with no known requester, "not the requester"
  cannot be checked.
- A held workflow cannot be dismissed: cancelling leaves it held, and
  rejecting (`POST /workflows/:id/approve` with `rejected`) is now refused
  with 409 `not_rejectable` for any workflow that is not waiting for
  approval or pending. Until this change a rejection, which the requester
  may give, set a held, running or finished workflow to `cancelled`.
  The native engine itself now refuses such a rejection, so a rejection
  made through the host CLI cannot do it either.
  Approving a workflow that is not waiting for approval answers 409
  `not_awaiting_approval` (it was an unhandled error, HTTP 500) and records
  nothing.
- While a workflow of a plan is held, `POST /plans/:planId/execute` for
  that plan answers 409 `plan_held` with the held workflow's id, so the
  write is not sent a second time through a new workflow.
- While a workflow of a plan is running or being undone, the same route,
  and an approval that would start another workflow of that plan, answer
  409 `plan_in_progress` with the running workflow's id. The rule is kept
  in the statement that claims a run, so two requests at the same moment
  cannot both get through; the workflow made for the one that loses is
  cancelled.
- `GET /api/v1/metrics` (installation admin) carries
  `aegis_workflows_held` and `aegis_workflows_held_oldest_seconds`, read
  from the stored state when the page is asked for. They cover the whole
  installation, with no tenant label. Nothing sends an alert; a monitoring
  system that scrapes the page can.
- `GET /api/v1/workflows/held` (role `approver`) lists the held workflows
  of the caller's tenant: the step, the attempt and when it was sent. The
  step's own audit event carries `outcome_uncertain`, so the ledger shows
  when a workflow became held.

### Reading a workflow's attempts

`GET /api/v1/workflows/:workflowId` (roles `operator`, `approver`,
`assessor`; the caller's tenant only) returns `workflow` and `attempts`:
each send of each step, oldest first, with `stepId`, `attempt`, `writes`,
`state`, `errorCode`, `startedAt`, `endedAt`, the resolution a person
recorded (`resolution`, `resolvedBy`, `resolvedAt`, `resolutionNote`), and
the `receipt` of a completed declared write. At most 500 are returned. An
undo's attempts are there too, under `<stepId>-compensation`. The Temporal
engine records no attempts, so the list is empty for its workflows.

### The order of undos (native engine)

Steps run in dependency order, and undos run in the reverse of the order
the steps ran, so a step is undone before the steps it depends on, also
when the plan lists them the other way round.

A step whose undo was not done (it failed, was refused, or a person found
it did not happen) is still in place. The steps it depends on, directly or
through other steps (reads included), are then not undone either: their
undos are not sent, and each is listed in the workflow's error as
`<step> (not sent: <dependant> depends on it and is still in place)`.
Undos of unrelated steps still run. Until this change the engine went on
to undo a step although one that depends on it could not be undone.

Limits. This goes by the `dependencies` the plan declares; a dependency the
plan does not declare is not known to the engine. A write that has no undo
at all does not hold back the undo of what it depends on. Workflows whose
undo list was stored before this change carry no dependencies and are
undone as before. The Temporal engine is not changed. Tests:
`tests/workflow/undo-order.test.ts`.

### Cancelling a workflow (native engine)

Cancelling stops what has not been sent. It undoes nothing, and it does not
dismiss a held workflow. `POST /api/v1/workflows/:workflowId/cancel` (role
`operator`):

| The workflow is | Cancelling it |
|---|---|
| Not started, or waiting for approval | Cancelled. It can no longer be approved or started. Until this change nothing happened: it kept waiting and could be approved and run later |
| Running | The step in flight finishes; nothing after it is sent; then it is cancelled. If that step was the last one, the workflow completes instead |
| Running, and the step in flight then fails | Cancelled, not failed. Earlier steps are not undone: a failure after a cancel does not start their undos. The error names the steps left in place and the step that failed. Until this change the failure started the undos and the workflow ended as failed |
| Running, and the step in flight is then refused for want of an approval | Cancelled. Until this change it went back to waiting for approval, and could then be approved and run |
| Running in another process than the one asked to cancel (the host's command line, another instance of the API) | The engine that runs it reads the stored status after each step and before each retry, and stops as above. Until this change it wrote its own state over the cancel and sent the remaining steps. The engine's own write of `running` reads the stored status under the same write lock and takes a `cancelled` it finds there, so a cancel that lands between two of its reads is not written over either. What is not covered: the engine's writes of other states (a hold, a completion) do not look, so a cancel landing in the instant before one of those is written over; a held workflow is not cancellable anyway, and a workflow whose last step was already sent completes |
| Running, and a read is being asked again after a failure that may pass | The read is not asked again. Until this change it was asked up to its retry limit after the cancel |
| Held (unknown outcome, at an undo, or audit record missing) | Refused, 409 `held`. It is settled or resumed |
| Completed, failed, already cancelled, or being undone | Refused, 409 `not_cancellable` |
| Not found, or another tenant's | 404 |

A cancelled workflow whose earlier steps ran says so in its error:
`cancelled: N step(s) already done were left in place, not undone: <ids>`.
Who cancelled it is written to the audit ledger (`workflow_cancelled`,
action `cancel_workflow`) before the workflow is changed. Until this change
the route answered 200 for any workflow, changed or not, and recorded
nothing.

Approving, rejecting and cancelling each change the status in one
conditional statement and nothing else in the workflow's row, so a decision
made from a reading that another process has since overtaken is refused, or
does nothing, and does not write old state back.

Limits. There is no "cancel and undo". The workflow shows as cancelled as
soon as the call returns, while the step in flight may still be running.
The Temporal engine's cancel is not changed. Tests:
`tests/workflow/cancel.test.ts`, `tests/api/routes-auth.test.ts`.

### What is sent again (native engine)

A write is never sent again by the engine. A read is, within the step's
`maxRetries`, and only for a failure that may pass by itself
(`src/workflow/retry.ts`):

| Failure of a read | Sent again |
|---|---|
| Answered 408, 429, 502, 503 or 504 | Yes |
| Timed out, or the connection was lost, reset or refused | Yes |
| Any other status (400, 401, 403, 404, 409, 422, 500, ...) | No |
| Refused before it ran (any result with an error code: policy, approval, parameters, ...) | No |
| Any other thrown error | No |

Until this change it was the other way round in two places: a read that
reported a 503 was not asked again at all, and any thrown error was
retried, an error in this program included.

The wait before a retry is the policy's `backoffMs`, multiplied by
`backoffMultiplier` per attempt, capped at 30 seconds, then cut by a random
share of up to half. No retry starts later than 5 minutes after the step's
first attempt began.

Each try passes the step gate again and reads its credential again, so
what was taken away between two tries is not used by the second
(`tests/workflow/revocation-during-retry.test.ts`): with the credential's
file removed the second try is not sent at all; with the policy now
denying, or the tenant suspended, it is refused (`policy_denied`,
`tenant_not_active`) and the handler is not called again.

Limits. The 30 seconds and the 5 minutes are fixed in code. The 5-minute
limit is tested with a clock that jumps ahead during the first try
(`tests/workflow/retry-classes.test.ts`); nothing waits five real minutes. A 500
is not retried: it more often means the request itself cannot be served. A
`Retry-After` header is not read. A read that is retried after its timeout
may still be running the first time. The Temporal engine has its own retry
policy and is not changed. Tests: `tests/workflow/retry-classes.test.ts`.

### A write and its audit record (native engine)

Until this change a step's audit event was written after the step, and a
failure to write it was logged and nothing else: a test with a failing
ledger showed two writes sent and the workflow completed with no audit
events at all. Now:

- **Before a write is handed to the executor**, the engine writes a signed
  `step_started` event (no parameter values, only the hash of the step's
  idempotency key). If that cannot be written the write is not sent: the
  step fails with `evidence_unavailable`, its attempt is closed as refused,
  and the workflow fails. The same holds for each undo, so an undo that
  cannot be recorded first is listed as not undone.
- **`step_started` does not say the write was sent.** The step gate may
  still refuse the step, or hold it for approval; the step's next event
  says how it ended.
- **After a write completed, if its `step_completed` event cannot be
  written**, the workflow is held (`paused`, error starting
  `evidence_not_recorded:`). The step record and the attempt already say it
  completed. Resuming the workflow first writes the missing event from the
  stored step record; while that fails the workflow stays held and nothing
  further is sent. The event is written by the resume that claimed the run,
  so two resumes at the same moment write it once.
- **Reads** are not held back by the ledger, as before.
- Each failure to write a step's audit event adds to
  `aegis_audit_record_failures_total`.

- **Seeing and resuming it.** `GET /api/v1/workflows/held` and
  `aegis held list` show both kinds of hold, each with a `reason`:
  `unknown_outcome` (a second person settles it) or `audit_record_missing`
  (it is resumed). `POST /api/v1/workflows/:workflowId/resume` (role
  `operator`), or `aegis held resume <workflowId>`, resumes the second
  kind only (`not_resumable` otherwise). Who resumed it is written to the
  audit ledger first; with the ledger still failing the answer is 503
  `audit_unavailable` and nothing is done. `resolve-step` refuses such a
  workflow with `resume_instead`, and its plan is not run again while it
  is held (`plan_held`). The gauge `aegis_workflows_audit_record_missing`
  on the metrics page counts them.

Limits. Nothing resumes such a workflow by itself. A failed or uncertain
write whose event cannot be written is not
held for that reason. The event written on resume carries the time it was
written, not the time the step ran. This is not an outbox: there is no
separate queue of events to deliver, and the Temporal engine does none of
it. Tests: `tests/workflow/evidence-before-send.test.ts`.

### A run's fencing token (native engine)

An engine that stalls (a frozen container, a long pause) looks stopped to
another engine, which after 30 seconds of silence ends or holds its run.
The first engine may then wake. Measured before this was built: woken
between two steps, it sent every remaining step of the plan and wrote its
own state over what the other engine had stored.

Each workflow has a number in `workflow_runs` (migration 35). The claim of
a run raises it, in the claim's transaction, and the engine keeps the
number it got. An engine that takes a run over as interrupted raises it
again. The engine that holds a run compares its number with the stored
one, under the write lock, in two places: every time it stores the
workflow's state, and when it writes down the attempt at a step, which is
the last thing before a step leaves. If the number has changed it stores
nothing, sends nothing and stops with `RunTakenOverError`.

Together with what was there before (an engine whose open attempt was
closed by another stops with `AttemptTakenOverError` when its step
returns):

| The engine stalled | What it does on waking |
|---|---|
| inside a step | the step's late answer is not recorded or acted on; nothing more is sent |
| between two steps | its checkpoint is refused; the next step is not sent |
| after storing which step is next, before sending it | the attempt is not written down and the step is not sent |

In each case the stored state is what the engine that took over left.
Tests: `tests/workflow/run-fence.test.ts`.

Limits. The token cannot call back a request that had already left when
the engine stalled: that step's outcome is handled as before (a write is
held as uncertain by the engine that took over). The check and the send
are not one act, so a stall of more than 30 seconds between the check and
the request leaving the process is not caught; the provider would need to
check the token for that, and no declared operation sends it. The step
record and the audit record of a step that had already returned are still
written by the stalled engine before it reaches the refused checkpoint;
they say what happened and are not the workflow's state.

The API answers a request whose run ended this way with 409 and the code
`run_taken_over`; the workflow, read afterwards, shows the state the other
engine left.

With a process that is really frozen
(`tests/workflow/frozen-process.test.ts`): a runner process stops itself
with SIGSTOP between two steps of a four-step plan, and the kernel reports
it stopped. An engine in another process takes the run over and ends it.
The runner is woken with SIGCONT: it ends with `RunTakenOverError`, the
count of steps sent stays at one, and the stored row is unchanged. A
runner frozen the same way and woken with no takeover carries on and
completes.

### The workflow outbox

Each change of a workflow's stored status adds a row to `workflow_outbox`
in the transaction that makes the change (two database triggers,
migration 34; [ADR 0003](./adr/0003-workflow-outbox-in-the-application-database.md)).
It covers every way a status changes: the engine's own checkpoints, the
claim of a run, approve, reject, cancel, and a change made by another
process. A checkpoint that leaves the status as it was adds nothing.

A row holds the workflow, plan and intent ids, the status, the status
before it, the current step id and a time. It never holds error text,
parameters or outputs. Its id, `<workflow id>:<seq>`, is stable.

`src/workflow/outbox.ts` hands rows to a consumer:

| Property | How |
|---|---|
| At least once | a row is handed out again when its holder's lease (30 s by default) ends without a report |
| In order within a workflow | a row is not handed out while an earlier row of the same workflow is undelivered; other workflows go on |
| No lock while working | taking a row and reporting it are two short transactions; the consumer's work is between them |
| Fencing | the attempt number goes with the row; a holder whose lease ran out, another attempt number, or another owner cannot mark it delivered or failed |
| A failing receiver | the row waits 1 s, 2 s, 4 s ... at most 5 minutes between attempts, with a stable code recorded and no text |
| Acting once | `consumeOnce(consumer, row, effect)` stores the mark and a database effect in one transaction |

Not promised: exactly-once delivery to anything outside the database. A
receiver there can get a row twice and must dedupe on its id.

Tests: `tests/workflow/outbox.test.ts` drives the real engine and the
rules above with a set clock;
`tests/workflow/outbox-several-processes.test.ts` runs three consumer
processes over 200 rows and kills one with SIGKILL while it holds a row:
every row is acted on once, in order within its workflow, and the held row
goes to another consumer after its lease.

**The first consumer** (`src/workflow/outbox-metrics.ts`) starts with the
API server and stops with it. Once a second it takes what waits and counts
each change on the metrics page as
`aegis_workflow_status_changes_total{status="..."}`, whichever process
made the change: this server, a second instance, or a command-line cancel.
A status it does not know is counted as `other`, so the label is one of a
fixed set. A row is counted by the one process that took it; with several
servers the counts add up across them. A server that stops between
counting a row and reporting it leaves the row to another, so a count can
be one high per such stop. The counter is in memory, as every counter on
that page is, and starts from zero with the process. The page also shows
the backlog, read from the stored rows when it is asked for:
`aegis_workflow_outbox_undelivered` and
`aegis_workflow_outbox_oldest_seconds`. A tick that fails adds to
`aegis_workflow_outbox_consumer_errors_total` and is tried again a second
later.

**Purging.** About once an hour the consumer removes delivered rows older
than 7 days, with the marks consumers kept for them. The newest row of
each workflow always stays, delivered or not: it is what says which status
was announced last, and the next row's number follows from it. Undelivered
rows are never removed. Tests: `tests/workflow/outbox-metrics.test.ts`.

Limits. Nothing outside the process receives outbox rows: there is no
webhook or notification consumer yet. The interval, the lease and the
retention are constants, not settings. The command line does not start
the consumer, so with no server running rows wait. Only status changes
are announced, so a workflow that stays `paused` while the reason for its
hold changes announces nothing. Workflows stored before migration 34
announce their next change with no status before it. The Temporal engine
has not been run with it.

### What changes while a workflow is held (native engine)

A held workflow can wait for days. When it goes on, each remaining step and
each undo passes the step gate as things stand then, not as they stood when
the workflow began. `tests/workflow/changes-while-held.test.ts` holds a
three-step workflow at its second step, changes one thing, and then has a
person settle the step:

| Changed while held | Settled as "happened" | Settled as "did not happen" |
|---|---|---|
| The step policy now denies | The third step is not sent. The workflow fails with `policy_denied`, and the undos of the first two steps are refused too: both are listed as not undone, with why | The undo of the first step is refused and listed as not undone |
| The tenant was suspended | The same, with `tenant_not_active`; the policy is not asked | The same |
| The approval on record ran out | The workflow waits (`awaiting_approval`) at the third step. Starting it is refused until a new approval is recorded; then the third step is sent, and nothing is sent twice | The first step is undone: an undo is not held back by a missing approval |
| The tenant no longer enables the operation the third step calls | The policy is asked with the tenant's list as it is now. The operation is not sent; the first two steps are undone | (not tested) |

Limits. A policy that denies everything, or a suspended tenant, also stops
the undos, so what already happened stays in place until a person undoes it
by hand; the workflow names each such step. The first, second and fourth
rows use a stand-in for the policy engine with the step policy's shape (the
Rego rules have their own tests). Not covered: a credential revoked while a
workflow is held, and the Temporal engine.

**What is recorded of a refused step's parameters.** The redaction pass
over a step's parameters (input DLP) now runs before anything can refuse
the step. Until this change it ran after the checks for a missing handler,
a stand-in adapter and undeclared parameters, so a step refused by one of
those had its parameters stored as given in `step_executions.inputs`: a
test showed an SSN, an API key and a token there. They are now stored
redacted, with the findings, like any other step's; the parameter names
stay. If the redaction pass itself fails, no values are recorded. Not
changed: the plan itself is stored as written (`plans.steps`), a step the
step gate refuses records no parameters at all, and with `DLP_SHADOW_MODE`
on nothing is redacted anywhere. Test: `tests/security/input-dlp.test.ts`.

**What counts as a write.** A step writes if the plan says so
(`sideEffect`) or if the operation it calls is a write by its own manifest
(`stepWrites` in `src/executor/manifests.ts`): a named operation declared
`effect: write`, or a built-in adapter call its manifest classes as one.
The plan can add caution, never remove it. Until this change the executor
and the engine went by the plan's label alone, while the step gate already
went by the manifest: a write the plan had labelled a read, whose answer
was lost, failed the workflow and had earlier steps undone, and its
attempt was not recorded as a write. The conformance check for declared
operations found this.

### An undo whose outcome is not known (native engine)

Undos run newest step first. Until this change an undo that threw was
listed as "not undone" and the next undo ran, though the first might have
been taken. Now an undo that throws, reports `outcome_uncertain`, or gives
no answer within its time (60 seconds unless the plan says otherwise; an
undo had no time limit before) holds the workflow at that undo:

- The workflow is `paused` at `<stepId>-compensation`, its error starts
  `outcome_uncertain:`, and the undos still to come are not sent. It is on
  the held list, cannot be rejected, and its plan cannot be run again.
  Resuming or starting it runs nothing.
- `POST /workflows/:id/resolve-step` (or `aegis held resolve`) settles it,
  under the same rule as for a write: a second person, not the requester.
  "It happened": the undo counts as done. "It did not": the step is listed
  as still in place, with who found that; the undo is not sent again.
  Either way the remaining undos then run, and the workflow ends `failed`
  with the error it failed with.
- An undo with a completed attempt on record is never sent again, and one
  known to have failed or been refused in an earlier pass is listed, not
  retried.
- An undo known to have failed or been refused does not hold anything: the
  others run, and the workflow says which step is still in place.

No declared read is asked about an undo; only a person settles it. Tests:
`tests/workflow/step-attempts.test.ts`, with stand-in executors, and
`tests/api/routes-auth.test.ts` for the list and the resolve route with a
workflow held at an undo.

**A workflow that has ended is not started again.** `startWorkflow` now
refuses a workflow that is `failed`, `cancelled` or `compensating`, with
an error that starts "A workflow that has ended cannot be started again";
nothing is sent. Before, it would have sent the step that failed and
those after it, although the earlier steps had been undone. No route did
that; a caller of the engine could. To run a plan again, execute it again
as a new workflow.

### Asking the provider (native engine)

A named write operation may declare a read that tells whether the write
happened (`verify`, see `connector-operations.md`). When such a write has
an unknown outcome, the engine runs that read once, as a step of its own
(`<stepId>-verify`), through the same step executor and so the same gate:

- The gate does not take the read from the caller. It builds it from the
  stored plan step and the write's declaration and refuses anything else
  (`plan_mismatch`): another operation, other parameters, a step that is
  not in the plan, a step whose operation declares no read. The plan's
  approval, the tenant's enabled operations and the step policy apply to it
  as to any step.
- If the read completes (2xx and its `success` condition met), the write's
  attempt is recorded as `completed`, resolution `happened`, resolved by
  `verify:op:<id>`, and the plan goes on. The write's own answer was lost,
  so its outputs are only `{ outcome: "confirmed_after_unknown" }`.
- Anything else, a clear "not there", an error, a refusal by the gate,
  leaves the workflow held exactly as before, with what was asked and why
  it did not confirm added to the workflow's error. A person can still
  resolve it. Resuming a held workflow asks the read again and does not
  send the write again.
- The read has its own row in `step_attempts` and its own audit event
  (action `verify`).
- It is not asked while the write's earlier attempt is still marked
  `running`: without a lease another engine may be in the middle of it.

### When the engine stops in the middle of a step (native engine)

When the native engine starts, it looks at every workflow still marked
`running`. Until this change each was marked `failed` with "Interrupted by
system restart", whatever it had been doing, and nothing was undone or
asked: a write the provider had taken was left as a failed workflow that
no list showed. Now:

- **A write was being sent** (its attempt is still `running`): the attempt
  becomes `uncertain` and the workflow is held at that step, on the held
  list like any other. Resuming it asks the declared read if there is one,
  and never sends the write again; otherwise a person resolves it.
- **A write's answer had been written down but the workflow had not
  recorded it**: held at that step. That it happened is on record, so "it
  happened" is the only resolution accepted; the rest of the plan then runs.
- **A read was in flight, or nothing was**: `failed` with "Interrupted by
  system restart" as before; a read's open attempt is closed as `failed`
  (`interrupted`). Earlier steps are not undone.
- **An undo was being sent**: its attempt becomes `uncertain` and the
  workflow is held at that undo (see below).
- **The engine stopped between two undos**: the workflow is `failed`, and
  its error says that undos with no completed attempt on record were not
  sent. They are not sent later either.

**Telling a stopped engine from a working one.** Each attempt carries the
engine that opened it (`owner`, a new id each time the process starts) and
`heartbeat_at`, which that engine renews every 5 seconds while the attempt
is open (migration 29). An engine that starts does not treat a workflow as
interrupted while another engine has shown a sign of life on it, a
heartbeat or a closed attempt, in the last 30 seconds; it looks again 30
seconds later, and never at the workflows it is running itself. A run with
no attempt at all yet counts as alive while its own row was written in the
last 30 seconds: that is a run another engine claimed a moment ago and is
about to send. So a
restart within 30 seconds of a crash holds or fails the interrupted
workflows about 30 seconds after it starts, not at once.

If an engine was only slow, silent for more than 30 seconds, and comes
back after another engine has taken its step over, it finds its attempt
no longer open. It then stops that workflow where it is and stores
nothing more (`AttemptTakenOverError`); the record is the other engine's.
The API call that was running the workflow fails with that error.

The same age decides the other case: a write attempt still `running`
under an engine that has been silent that long is treated as an unknown
outcome when the step is next reached, and its declared read is asked.

Not covered: a workflow marked `running` with no attempt on record yet,
and attempts written before migration 29 (no owner), are treated as
interrupted as before. The two ages are fixed in the code
(`setAttemptTiming` changes them for a test); they are not settings.
Liveness is read from one shared SQLite file and the clocks of the
processes using it. The tests write the state a stopped engine leaves
behind, or hold a real engine in the middle of a step; no engine process
is killed in them (`tests/workflow/step-attempts.test.ts`).

Tests: `tests/workflow/reconcile-by-asking.test.ts`, against a loopback
stand-in. No real provider has been asked.

Limits: only a named operation that declares a read is asked about, and the read can only confirm, never rule a write out; for the rest the resolution is one
person's word, checked only for not being the requester's. A write left `running` is asked about only after the engine has been started again. The Temporal engine does none of this. Nobody is
alerted that a workflow is held (the metrics page has the count for a
monitoring system to watch); the list has to be read, and it shows the
caller's newest 200. A
later step that needs the resolved step's outputs gets none. Only the request function the `http`, `webhook` and named-operation
handlers share tells a lost answer from a request that never left; an
integration with its own client (Zapier, the cloud SDK stand-ins) reports a
lost answer as an ordinary failure unless the step's own timeout passes
first. An answer that arrived whole and says the write failed is believed. Two engines started on the same workflow at once send a write once: the
run is claimed in one statement, so the one that comes second is refused
with `Workflow is already running`, sends nothing and changes nothing
(`tests/workflow/step-attempts.test.ts`, and with two real processes
`tests/workflow/competing-processes.test.ts`). Behind that, a write's attempt
is claimed under one write lock, and the heartbeat keeps an engine that
starts later from taking a live step over. Two workflows of the same
plan do not run at the same time (`plan_in_progress`). One after the other
they are separate runs: a plan whose workflow completed or failed can be
run again and its writes are sent again, and only the shared operation id
shows the repeat. The CLI's local `workflow` commands do not make the
`plan_held` check; the one-at-a-time rule holds for them too, since it is in the engine. No provider receipt is kept, because a step result
carries none. The Temporal engine
does not use this table and does not hold workflows (the route answers 409
`not_supported`). Its workflow function now asks for one attempt at a step
that writes (a step that reads keeps five), and after a write with an
unknown outcome, reported or because the one attempt gave no result, it
ends the workflow as failed with nothing undone and a note that what
happened has to be checked by hand. That is tested by calling the function
with stand-ins for Temporal (`tests/workflow/temporal-workflow-steps.test.ts`);
it has not been run against a Temporal service, and its undo steps keep
the five-attempt retry. An undo known not to have been done is written on the
workflow and nothing else follows from it: no one is alerted. An undo whose
own outcome is not known holds the workflow (see "An undo whose outcome is
not known"). `src/executor/resilient-executor.ts` tries a failed step again whether or
not it writes; nothing in the application uses it
(`tests/core/unreached-outbound.test.ts`), and it must not be wired in as
it is. Nothing is
promised about a provider doing a write exactly once.

### One explicit state for a workflow

The stored status of a native workflow has eight values, and two of them
hide differences that matter: `paused` covers a workflow a person paused
and one held because a write's outcome is unknown, and `failed` covers a
failure that was undone and one that left steps in place.
Each entry of `GET /workflows/held` carries it too (`uncertain` or
`manual_review`), and `aegis workflow status <id>` prints it as an added
`explicitState` field of the workflow. `GET /workflows/:workflowId` therefore also returns `explicitState`,
worked out from the status, the note the engine left and the attempts
(`src/workflow/explicit-state.ts`). Nothing is stored for it and no stored
status changes.

| Explicit state | Stored status | When |
|---|---|---|
| `pending` | `pending` | created, not started |
| `pending_review` | `awaiting_approval` | waiting for an approval |
| `running` | `running` | |
| `uncertain` | `paused` | a write or an undo was sent and whether it happened is not known |
| `manual_review` | `paused` | a write completed and its audit record could not be written; a person resumes it |
| `paused` | `paused` | any other pause |
| `recovering` | `compensating` | the steps already done are being undone |
| `recovered` | `failed` | at least one undo completed (or a person found that it happened) and none is recorded as left in place |
| `partially_recovered` | `failed` | some undo completed and at least one step is recorded as still in place |
| `failed` | `failed` | no undo completed: there was nothing to undo, or none succeeded |
| `denied` | `cancelled` | an approver rejected it before it ran |
| `canceled` | `cancelled` | |
| `completed` | `completed` | |

Of the states the brief lists, four have no counterpart here and are not
reported: `reconciling` (asking the declared read happens inside one call
and is not a stored state), `verifying` and `verified` (the native engine
does not verify a completed workflow; `completed` means every step
reported that it completed, no more), and `simulated`. The governed release
service has its own states, including those four.

Limits: `recovered` means the undos reported that they completed; nothing
checks the provider afterwards. The state is read from the engine's note
by its leading marker, so a workflow whose note was written by code before
those markers existed is reported by its stored status alone. Native
engine only.

### What an attempt says it was made under

Each attempt also records, when it is opened (migration 32, three nullable
columns; rollback: drop them and delete `schema_version` row 32):

| Field | What it is |
|---|---|
| `planChecksum` | The stored plan's checksum at that moment: which revision of the plan the attempt belongs to |
| `deadlineAt` | The attempt's start plus the step's timeout: when the engine stops waiting for it |
| `approvalId` | The usable approval on record for the workflow at that moment, or null |

They are returned with the attempts by `GET /workflows/:workflowId`.
Limits: `approvalId` is the approval that was on record, not a statement
that the step needed one; the step gate makes its own check when the step
runs. `deadlineAt` is when this engine stops waiting, not a deadline the
provider knows of. An attempt made before migration 32 has null in all
three. Native engine only.

### The M4 exit scenarios and where each is tested

The brief names the failure cases M4 must be tested against. For the
native engine and the release service, each one and the test that
exercises it. "Not covered" means no test exists; none of these runs
against a Temporal service.

| Scenario | Covered by | State |
|---|---|---|
| Duplicate submission (two requests to run one plan at once) | `tests/workflow/step-attempts.test.ts` (two workflows of one plan started at once: one runs, the other is refused and sends nothing), `tests/api/routes-auth.test.ts` (409 `plan_in_progress`) | Covered for the native engine: one workflow of a plan runs at a time, kept in the statement that claims the run. A plan whose workflow has ended can still be run again (owner's decision pending) |
| Duplicate submission | `tests/release/controls.test.ts` (same key and request gives the same operation; a different request is rejected); `tests/workflow/step-attempts.test.ts` (a workflow that has ended is not started again) | Covered for a release and for one workflow. Running a finished plan again as a new workflow is sent again: an open decision in [STATUS.md](./STATUS.md) |
| Competing workers | `tests/workflow/step-attempts.test.ts` (two engines started on the same workflow at once send the write once; an engine that starts during another's write leaves the workflow alone; a silent engine is taken over) | Covered, two engines in one process on one SQLite file, and two engines in two processes starting the same workflow at the same instant (`tests/workflow/competing-processes.test.ts`). Before the attempt was claimed under one write lock, the two-process test measured the write sent twice in 3 of 10 rounds; after it, once in each of 40 rounds. The run itself is claimed in one statement, so the second engine is refused with `Workflow is already running` and changes nothing. A worker that is frozen and not dead, taken over and then woken, sends nothing more and leaves the stored state alone (`tests/workflow/run-fence.test.ts`; with a process frozen by SIGSTOP, `tests/workflow/frozen-process.test.ts`) |
| Worker crash before provider acceptance | `tests/workflow/reconcile-by-asking.test.ts` (at a write the provider never took) | Covered |
| Worker crash after provider acceptance | `tests/workflow/reconcile-by-asking.test.ts` (at a write: held, and the declared read settles it without a second send; after the answer was written down and before the workflow recorded it) | Covered. With a real process: one that is killed (SIGKILL) after its write was handed over; the next engine holds the workflow at that step, sends nothing when it is started again, and completes it once a person says the write happened (`tests/workflow/competing-processes.test.ts`). The crash in the other tests is simulated inside one process |
| Out-of-order callbacks | none for a provider's callbacks; for the engine's own announcements, `tests/workflow/outbox.test.ts` and `tests/workflow/outbox-several-processes.test.ts` | Not covered for callbacks: the engine takes none from a provider. The announcements it makes itself (the workflow outbox) are handed out in order within a workflow, also when a row is handed out a second time and when three processes consume at once |
| Policy changes during pause | `tests/workflow/changes-while-held.test.ts` | Covered |
| Revocation during retry | `tests/workflow/revocation-during-retry.test.ts` | Covered for a credential, the policy's consent and the tenant's standing |
| Approval expiry | `tests/workflow/changes-while-held.test.ts` (the approval ran out); `tests/release/acceptance.test.ts` (a plan past its expiry cannot be approved) | Covered |
| Connector unavailability | `tests/workflow/retry-classes.test.ts` (a read is tried again for a 502, 503, 504, a timeout or a lost connection, within its retries; a write never) | Covered, with the 5-minute limit on all tries of a step |
| Failed compensation | `tests/workflow/step-attempts.test.ts` (an undo that is refused or fails is written as not undone; an undo known to have failed does not stop the others); `tests/workflow/undo-order.test.ts` | Covered |
| Uncertain provider state | `tests/workflow/step-attempts.test.ts` (after a write whose outcome is not known; an undo with no known end); `tests/workflow/reconcile-by-asking.test.ts` | Covered. Two people resolving the same held step at the same instant, in two processes and in opposite ways: the first is taken, the second refused (`tests/workflow/competing-processes.test.ts`) |
| Actual Temporal workers against a disposable Temporal service | none | Not covered: there is no Temporal service here, and `@temporalio/testing` is not a dependency (adding it needs the owner's approval) |

## Behind the connection test gate

The cloud and on-premises connection tests (`POST /cloud/test`,
`GET /cloud/status`) do not run a plan, so they do not pass the step gate.
They pass their own (`src/api/connection-tests.ts`), after the `admin` role
check, the installation-operator check and the offline refusal:

1. The server describes the test from the request: its kind, whether it
   opens a connection, the destination host and who named it (the code, the
   installation's configuration, or the request), and whether the request
   names a file on the server. No configuration value is part of it.
2. The `aegis.connect` policy decides. Only an ALLOW lets the test be made;
   no answer from the policy engine is a 503 and no test.
3. One signed audit event (`connection_tested`) is written per attempt, made
   or refused, with the decision. It holds the description above and whether
   the test worked; not the provider's message, which can quote
   configuration.

What the shipped policy decides:

| Test | Decision |
|---|---|
| Opens no connection (AWS key format, local Docker) | Allowed |
| Reaches the provider's own endpoint (Azure token endpoint, GCP metadata server) | Allowed |
| Reaches a destination from the installation's configuration | Allowed |
| Reaches a host the request names (SSH port, Docker API, Kubernetes API) | Allowed only when the host is in `SANDBOX_ALLOWED_DOMAINS`; otherwise 403 `connect-deny-unlisted-destination` |
| Names a file on the server in the request (`kubeconfig`, GCP `keyFile`) | 403 `connect-deny-caller-path` |

Behaviour that changed when the gate went in: a request-named host that is
not on the allowlist is no longer probed; a request can no longer make the
server check whether a file exists (GCP `keyFile`) or run `kubectl` with a
kubeconfig it names; these routes now need the policy engine.

Limits: the gate decides whether a test is made, not what the test function
then does, so it relies on each test doing only what was described. The
allowlist check is on the name in the request. After an ALLOW, the tests
of request-named hosts keep the step executor's rules as well. The SSH test
applies its address rules (never link-local or metadata addresses, loopback
only with `SANDBOX_ALLOW_LOCALHOST`) to a literal address and to every
address a name resolves to. The Docker API and Kubernetes API tests are sent
through the egress guard itself (`egressFetch`): the same address rules, the
allowlist, http or https only, no redirect followed, a bounded answer. The
Azure and GCP tests still use a plain guarded fetch to their fixed
endpoints, and were not run against the real endpoints here.

`POST /channels/test` is not behind this gate because it contacts nothing:
it reports whether the fields are present. It used to answer `success: true`
("validated") for any non-empty value. It now answers `success: false`,
`verified: false`, `error: "not_verified"`, since no check against the
provider is made. `GET /channels/status` returns fixed values (every
channel inactive); that matches the code, since nothing in the application
starts a channel (`src/channels/*.ts` is imported nowhere).

## Behind the model call gate

Intent parsing (`src/gateway/intent-parser.ts`), planning
(`src/planner/index.ts`) and the app builder (`src/api/routes.ts`) are the
three places that send a prompt to a language model. Each goes through
`governedComplete` in `src/providers/llm/governed.ts`:

1. The server describes the call: the configured provider's name, the model
   asked for (or `provider-default` when the caller left the choice to the
   provider), the purpose (`intent`, `plan` or `build`), the installation's
   approved list, and the approved list of the tenant the call is made for.
   That tenant is the stored intent's, or else the caller's as a registered
   principal; it is read from stored state, and nothing in the request or
   the prompt can name it. No prompt text is part of the description.
2. The `aegis.model` policy decides it. With no approved list
   (`AEGIS_APPROVED_MODELS` unset) the configured provider is used. With a
   list, only an entry `<provider>:<model>` or `<provider>:*` allows the
   call; `provider-default` needs the provider's wildcard. A tenant can set
   a list of its own by a two-person policy change
   (`aegis policy propose --approved-models ollama:llama3,anthropic:*`). It
   narrows the installation's list for calls made for that tenant (rule
   `model-deny-unapproved-by-tenant`) and cannot widen it.
3. On anything but an ALLOW, or with no answer from the policy engine,
   nothing is sent. `POST /intents` answers 403 `policy_denied` or 503
   `policy_unavailable`; the keyword fallback (F16) does not stand in for a
   refused call.
4. Every attempt is one signed `model_called` audit event: actor, intent,
   `model_call:<purpose>`, `<provider>:<model>`, the policy decision, and an
   error code (`policy_denied`, `policy_unavailable`, `model_error`) when no
   answer came back. The ledger keeps hashes of inputs and outputs; what is
   hashed is the description, the prompt's size and the reported token
   counts, never the prompt or the completion.

5. The completion handed back has passed the output guardrails
   (`LLM_GUARDRAILS_ENABLED`, on by default): a blocked completion is not
   returned and is recorded as `output_blocked`; a redacted one is returned
   redacted. Before this the guardrails ran on none of the three paths,
   because the function that held them had no caller.
6. A completion from the prompt cache (`PROMPT_CACHE_ENABLED`) goes through
   the same steps: the call is decided first, the cached text is checked by
   the guardrails, and the event says it came from the cache. A refused call
   is not answered from the cache.
7. Every request a model answered is counted for the tenant the call was
   made for, per day, provider, model and purpose, with the token counts
   the provider reported (`model_usage`). A provider that reports none adds
   a call and no tokens; nothing is estimated. A tenant reads its own totals
   (`GET /api/v1/tenant/model-usage`, `aegis policy model-usage`); the
   totals that belong to no tenant are read by installation operators
   (`GET /api/v1/settings/model-usage`), who do not see a tenant's.
8. A tenant can set a daily token limit by a two-person policy change
   (`aegis policy propose --daily-token-limit 500000`). The gate sends the
   policy the tenant's measured total for the UTC day and the limit; once
   the total has reached the limit, further calls for that tenant are
   refused (rule `model-deny-tenant-token-limit`) until the next UTC day or
   a changed limit.

A test reads `src/` and fails if any file outside `src/providers` calls a
provider's `complete()` directly.

Limits: a list is per installation and per tenant, not per agent, role or
purpose. A tenant's empty list means no limit of its own, so a tenant
cannot refuse every model this way. The gate describes the model the caller asks for; it does not verify
which model the provider actually served. The token limit is checked before a call, on what has
been measured so far: the call that takes a tenant past its limit is not
stopped, calls in flight at the same moment can each pass, and usage a
provider does not report is not counted, so the limit is a brake and not an
exact cap. It also refuses a cached completion once the limit is reached.
There is no limit for the installation as a whole or per agent, and no cost
rule: the counts are tokens, not money. The older in-memory per-agent tracker
is still only fed by a call that carries an agent context, and none of the
three callers sets one. A completion the guardrails block is counted, since
the provider was asked. The guardrails are
the existing pattern checks in `src/security/llm-guardrails.ts`; their
detection quality was not measured here. `src/providers/llm.ts` is an older
copy that nothing imports. The policy has been run in a real OPA in the
tests, with stand-in providers; no real model endpoint was contacted.

## Not behind the step gate

| Path | What it can do | What stands in front of it today |
|---|---|---|
| The governance proxy (`src/governance/server.ts`, a separate process) | Its own token issue, policy evaluation, approvals, audit and budgets, 30 routes | Management routes need an installation operator's verified token; `/evaluate` needs an agent token. See `tenant-isolation.md`. Its decisions and audit trail are its own, in memory, and are not the step gate's. Not started by the main application |
| The builder (`/build*` routes, `src/api/builder-safety.ts`) | Writes model-generated files and runs `docker` on them | `admin` role, installation operators only, off unless its feature flag is on, argument-array process launches. A signed audit event is written before a build starts (`build_requested`) and when one is stopped (`build_stopped`); a build that cannot be recorded does not start. The `aegis.build` policy decides each request from its type and the installation's environment (403 `policy_denied`, 503 `policy_unavailable`; the decision is in the `build_requested` event): in production a build is refused unless `AEGIS_BUILDER_ALLOW_PRODUCTION=true`. Its prompt goes through the model call gate. Each file it writes is recorded (`build_file_written`: path, SHA-256 and size, not content; the build's status lists the same) and each `docker` command it runs (`build_command_run`: program and arguments, and the exit code or that it could not start; not its output); a file that cannot be recorded stops the build. Still not behind the step gate: those writes and commands are recorded, not decided one by one, the build directory it creates is not an event, the list of files lives in memory until restart, and there is no approval step |
| Model provider connection test (`POST /settings/test-llm` and `testConnection()` in `src/providers/llm/index.ts`) | Contacts the configured or a supplied model endpoint to see if it answers; sends no prompt from a request | Admin role and installation operator; offline mode and the egress guard. The provider tried is used for the test only (it used to become the active provider, so later prompts went to the endpoint and key from the request). No policy decision and no audit event |
| Channels (`src/channels/*.ts`) | Would send messages to Slack, Telegram, WhatsApp | Not started: nothing in the application imports them, and there is no route, script or flag that does (`tests/core/unreached-outbound.test.ts`). Examined as source: a started channel would send only through the offline guard, pass its requests to the gateway (so the model call gate applies) and run steps through the step gate. Before one is wired in it needs two things it lacks: its approve button approves a workflow with one person's click, which is not the two-person approval of the release routes, and the messages it sends leave no audit event |
| Identity attestors (`src/identity/attestors/*.ts`) | At start-up, outside offline mode, ask the cloud instance-metadata service who this machine is, with a plain `fetch` | Reviewed 2026-12-28, pinned by `tests/identity/attestors-reach.test.ts`: the AWS, Azure and GCP attestors ask fixed addresses only (`169.254.169.254`, `metadata.google.internal`), each with a time limit, and are not registered offline; the answer is logged at start-up and read by nothing else, so it grants nothing. `node-attestation.ts` is imported by nothing. Not behind the egress guard, no audit event. If the answer is ever used to decide anything, it needs verifying first: it is unauthenticated |
| Setup wizard and control-plane clients (`src/cli/setup-wizard.ts`, `src/controlplane/*.ts`) | The wizard writes `.env` and checks a model endpoint; the clients send requests, with an API key, to an optional control plane | Reviewed 2026-12-28, pinned by `tests/core/unreached-outbound.test.ts`: nothing in the application starts either. The wizard has no caller and no script; the clients are used only by the SOC 2 reporter, which nothing in `src/` asks for. Both are exported for library users and go through the offline guard there. No policy decision, no audit event; each needs a gate before the application starts using it |
| OIDC key discovery (`src/api/oidc.ts`) | Reads the issuer's discovery document and keys | The egress guard; https required except loopback outside production. Reads only |
