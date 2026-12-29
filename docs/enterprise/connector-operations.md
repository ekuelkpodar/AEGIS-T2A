# Named operations: calls with a fixed destination

Maturity: **local integration tested** for the mechanism (a local HTTP
server in `tests/executor/named-operations.test.ts`). Each operation an
installation declares is listed at **planned** maturity: nothing here has
called its real endpoint.

No statement here is a claim of certification or of legal or framework
compliance.

## Why

A step on the bare `http:request` adapter names its own URL, method, headers
and body. The egress allowlist limits the hosts, but any plan may reach any
allowed host in any way. A named operation is declared once by the
installation; a step calls it as `op:<id>` and supplies only the declared
parameters.

| | `http:request` / `webhook:invoke` | `op:<id>` |
|---|---|---|
| Host, method, path | Chosen by the plan | Fixed by the declaration |
| Headers | Chosen by the plan | None from the plan |
| Credential | In the plan's own headers, so in the stored plan and in reach of the planning model | Named in the declaration, read from a mounted file when the call is made, never in the plan |
| Parameters | `url`, `method`, `headers`, `body` | Only those declared, typed and bounded |
| What policy is told | A write is a *generic write*: it waits for a recorded approval whatever its risk | A write with a fixed destination: decided on its risk level |
| A 2xx answer that says the work failed | Not detected | Fails the step when the declaration says what success looks like |

## Declaring operations

Set `AEGIS_CONNECTOR_OPERATIONS_FILE` to a JSON file. An example is in
[`samples/connector-operations.example.json`](./samples/connector-operations.example.json).
The file is read once, when the executor starts. If it is configured and
cannot be read, is not JSON or is not valid, the executor does not start.
With no file configured there are no named operations and nothing else
changes.

Each operation:

| Field | Meaning |
|---|---|
| `id` | Dotted lower-case identifiers, such as `orders.add_note`. A step's `toolAdapter` is `op:` followed by this |
| `description`, `owner` | Shown to the planner (description) and kept in the manifest |
| `origin` | Scheme and host, and a port if needed. `https`; `http` only on loopback. No path, query or credentials |
| `method` | `GET`, `HEAD`, `POST`, `PUT`, `PATCH` or `DELETE` |
| `path` | Starts with `/`. A placeholder is a whole segment: `/orders/{orderId}/notes`. No `?`, `#`, `.` or `..` |
| `effect` | `read` or `write`. A `read` must be `GET` or `HEAD` |
| `parameters` | By name: `type` (`string`, `integer`, `number`, `boolean`), `in` (`path`, `query`, `body`), `required` (default true), and for strings `pattern` (the whole value must match), `maxLength` (default 2048), `enum`; for numbers `minimum`, `maximum` |
| `success` | Optional. `field` (a dotted path into the JSON answer) and exactly one of `equals` (a value the field must have) and `notEmpty: true` (the field must be a list with at least one item, for a lookup that answers 200 with an empty list when nothing matches). A 2xx answer that does not meet it fails the step |
| `verify` | Optional, for a `write`. `operation` (the id of a declared `read` that has a `success` condition) and `parameters` (for each of that read's parameters, the name of the parameter of this write whose value it takes). See "Asking whether a write happened" |
| `receipt` | Optional, for a `write`. `field`: the dotted path, in the answer's JSON body, of the provider's own reference for what was done. Kept with the step attempt; see "The provider's receipt" |
| `headers` | Optional. Up to 10 headers sent with every request of the operation, the same each time (an API version, an `Accept` type, a `User-Agent`). Names are letters, digits and hyphens; values are 1 to 200 printable ASCII characters. Not allowed: `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`, `Host`, `Content-Type`, `Content-Length`, the other headers the transport sets, and the credential's own header. Part of the digest, and shown as `fixedHeaders` in `GET /tenant/operations` to whoever decides to enable the operation |
| `credential` | Optional. `secret` (a name), `header` (default `Authorization`), `scheme` (a word placed before the value, such as `Bearer`). See below |
| `timeoutMs` | How long the request may take (default 30000) |
| `dataClasses`, `providerIdempotency` | Recorded in the manifest. Not enforced here |

## What is checked, and when

1. **At start-up**: the shape of the file, each origin and path, that path
   placeholders and path parameters match, and that ids are unique.
2. **At planning**: the planner is given each operation's name, description,
   effect and parameters, never its origin. A plan step that names an
   undeclared operation, or parameters the operation does not take, gets a
   warning on the plan.
3. **At the step gate**: the policy (`aegis.step`) is told the operation's own
   effect, so a step labelled a read that calls a writing operation is
   decided as a write.
4. **Just before the request**: the step's actual parameters against the
   declaration. Anything undeclared (`url`, `method`, `headers`, ...) is
   refused with `invalid_parameters` and nothing is sent. The error names
   the parameter, never its value.
5. **The request**: a path value fills exactly one URL-encoded segment, so
   `../admin` or `a?b=1` cannot change the path or add a query. The built
   URL must have the declared origin. It then goes through the egress guard
   like any other outbound call: the host must be on
   `SANDBOX_ALLOWED_DOMAINS` as well. A named operation narrows what a step
   may reach; it never widens it.
6. **The answer**: outside 2xx fails the step (`http_status_<n>`). With
   `success` declared, a 2xx answer without the declared value fails it too
   (`application_error`). The answer's content is not repeated in the error.

## Credentials

Decision record: [ADR 0002](./adr/0002-credentials-for-named-operations.md).

A declaration names a secret; it never holds one. The value is the content
of the file with that name in the directory `AEGIS_CONNECTOR_SECRETS_DIR`
(for `"secret": "orders_api_token"`, the file `orders_api_token`), which is
how container platforms and secret managers deliver secrets to a process.
Surrounding whitespace is trimmed; the file must be non-empty, at most 8192
bytes, and hold no line break or control character.

- **Start-up**: every secret the declarations name must be readable, or the
  executor does not start.
- **Each call**: the file is read again inside the handler, after the step
  has passed the gate and its parameters were validated. A rotated file is
  used by the next call; nothing is cached.
- **Where it goes**: one header on the one request to the declared origin.
  Redirects are not followed.
- **Where it does not go**: the plan, step parameters, the policy request,
  the planner's prompt, the manifest (which holds the name and header
  only), logs, audit events and the database. If the endpoint sends it
  back, it is replaced with `[REDACTED:credential]` in the answer's headers
  and body before they become the step's outputs.
- A step cannot supply a header or pick a different secret: neither is a
  parameter.

Each of those is tested, including a byte search of the database files
after a whole workflow has run (`tests/executor/named-operations.test.ts`).

### Which tenants may use an operation

Operations are declared once, for the installation, and some carry its
credentials. In an installation with tenants, a plan that belongs to a
tenant may use a named operation only when **that tenant has enabled it**.
The step gate tells `aegis.step` whether the plan belongs to a tenant
(`tenant_policy.scoped`) and which ids that tenant has enabled
(`tenant_policy.enabled_operations`), both from stored state. An operation
that is not on the list is denied before anything is sent (rule
`step-deny-operation-not-enabled`), whether or not the tenant trusts it and
whether or not an approval is on record. A tenant starts with nothing
enabled. A plan with no tenant (a single-tenant installation) is not
affected.

A tenant enables operations the way it changes its other policy: a policy
author proposes the whole list, a different administrator approves it, and
both are recorded.

```bash
aegis policy propose --enabled-operations inventory.get_item,orders.add_note --reason "order desk goes live"
aegis policy approve <changeId>      # an administrator other than the author
```

or `POST /api/v1/tenant/policy/changes` with `{"enabledOperations": [...], "reason": "..."}`.

The planner for a tenant's intent is told only of the operations that
tenant has enabled.

**What is enabled is the declaration that was reviewed.** Each declaration
has a digest: a SHA-256 over everything in it except its description and
owner, so over where it sends, with which method and parameters, and which
secret it carries. When enabling is proposed the server stores the digest
of each operation as declared at that moment; the approver can only approve
while the declaration is still the same (otherwise 409, and it is proposed
again); and the step gate sends the policy both the current digest and the
reviewed one. If the installation changes an operation afterwards, the
tenant's plans stop using it (rule `step-deny-operation-changed`) until the
tenant enables it again, which is a new two-person review. An id the
installation does not declare cannot be enabled (400).

```bash
aegis policy operations      # what is declared, where it sends, enabled or not, changed or not
```

or `GET /api/v1/tenant/operations`. It shows the destination and whether a
credential is carried, not which secret.

### What the policy decides about a credentialed operation

For a named operation the step gate sends `aegis.step` what the declaration
says it carries (`operation`: `id`, `uses_credential`, `data_classes`,
`owner`) and the ids the plan's tenant trusts
(`tenant_policy.trusted_operations`). Both come from the installation's
declaration and the tenant's stored policy, never from the plan.

- A **write that carries a credential waits for a recorded approval**
  (rule `step-approval-credentialed-write`), whatever its risk level.
- Unless the **tenant trusts that operation by name**. Then it is decided
  like any other write with a fixed destination: on its risk level. Trust
  waives this one rule only; a high-risk or destructive step still waits.
- A read with a credential, and a named operation with none, are not held
  by this rule.

A tenant sets its trusted list the way it sets its other policy: a policy
author proposes the whole list, a different administrator approves it, and
both are recorded.

```bash
aegis policy propose --trusted-operations orders.add_note,inventory.adjust --reason "order desk, reviewed"
aegis policy approve <changeId>      # an administrator other than the author
aegis policy propose --trusted-operations none --reason "contract ended"
```

or `POST /api/v1/tenant/policy/changes` with `{"trustedOperations": [...], "reason": "..."}`.

An operation that is not declared has no handler: `op:anything.else` fails
with `capability_unavailable`.

## Asking whether a write happened

A request that was taken and never answered leaves a write with an unknown
outcome, and the workflow held (see "Attempts at a step" in
`execution-paths.md`). A write may name a read that settles it:

```json
{ "id": "orders.add_note", "effect": "write", "method": "POST", "path": "/orders/{orderId}/notes",
  "parameters": { "orderId": { "type": "integer", "in": "path" }, "ref": { "type": "string", "in": "body" }, "text": { "type": "string", "in": "body" } },
  "verify": { "operation": "orders.get_note", "parameters": { "orderId": "orderId", "ref": "ref" } } }
```

The read is an operation of the same file, with its own fixed destination,
its own credential if it needs one, and a `success` condition that is true
only when the write is there. It has to be able to find this write and no
other, so the write should carry a value of the plan's own (a reference, a
client-chosen id) that the read looks up. Whether it does is the
declarer's to get right; nothing here can check it.

- The declaration is refused at start-up when `verify` names an operation
  that is not declared, is not a read or has no `success`; when a required
  parameter of the read gets no value; or when a value would come from a
  parameter of another type, an optional one or one the write does not
  declare.
- `verify` is part of the write's digest. A tenant that had enabled the
  write must enable it again after `verify` is added or changed, and sees
  `verifiedBy` in `GET /tenant/operations`.
- The read runs as a step through the step gate like any other: the tenant
  must have enabled it too, and the policy is asked about it (the input
  carries `verification: true`; no shipped rule uses that).

## The provider's receipt

A write can say where its answer carries the provider's own reference for
what was done:

```json
{ "id": "orders.add_note", "effect": "write", "...": "...", "receipt": { "field": "result.id" } }
```

When such a write completes, the step's attempt (`step_attempts.provider_receipt`,
migration 30) keeps the HTTP status of the answer and that reference:
`{"status":201,"reference":"N-42"}`. The reference is kept only if it is a
number or a string of 1 to 200 characters; otherwise the status is kept
alone, with `"reference": null`. Nothing else of the answer is kept there.
`receipt` is part of the operation's digest, so adding it to an operation
a tenant has enabled needs the tenant to enable the new declaration. Only
a write may declare it.

`GET /api/v1/workflows/:workflowId` returns, next to the workflow, its
`attempts`: every send of every step with its state, times, what a person
found about it, and this receipt.

Limits. The receipt is not in the held list and not used by the `verify`
read. It is not kept
when the step policy's `hash_outputs` obligation withholds the step's
outputs, nor for built-in adapters, undos, or writes that failed or whose
outcome is unknown. It is not signed (the attempt row is not; the audit
event is, and covers the outputs' hash). Test:
`tests/workflow/provider-receipt.test.ts`.

## Checking a declaration

`tests/helpers/operation-conformance.ts` runs every operation of a
declaration through the real executor, and every write through the native
engine, against a loopback stand-in, and reports per operation:

| Check | For |
|---|---|
| One request, to the declared method and path, carrying only declared query and body parameters, and no credential header when none is declared | every operation |
| A parameter that is not declared is refused before anything is sent, and the refusal does not repeat its value | every operation |
| The declared fixed `headers` are sent as declared | operations with `headers` |
| A path value cannot leave its segment | operations with a string in the path |
| An answer that is not 2xx fails the step | every operation |
| A 2xx answer that does not meet `success` fails the step, without repeating what the provider sent | operations with `success` |
| The credential is sent in the declared header and is not in the step's result or failure, even when the endpoint echoes it | operations with `credential` |
| A read whose answer is lost is a failure, not an unknown outcome | reads |
| A write whose answer is lost is sent once and holds the workflow, also when the plan does not label the step as a write | writes |
| The declared `receipt` is kept with the attempt, and nothing else of the answer is | writes with `receipt` |
| The declared `verify` read can confirm such a write | writes with `verify` |

The declared origins are replaced by the stand-in's and every secret by a
synthetic value in a temporary directory, so the check contacts no real
provider and reads no real credential. It tells you what this application
does with the declaration; it says nothing about the service behind the
real origin. A check that does not apply is reported as skipped with the
reason, and an operation whose `pattern` the check cannot find a value for
is skipped whole, not passed.

`tests/executor/operation-conformance.test.ts` runs it over
[`samples/connector-operations.example.json`](./samples/connector-operations.example.json):
20 checks pass and 7 do not apply (the sample declares no `receipt` and no
`headers`; a copy with a receipt is checked too).

To run it on a file of your own, from a checkout of this repository:

```bash
npm run -s conformance:operations -- path/to/operations.json
```

It prints one line per check and a count, and exits 0 when no check
failed, 1 when one did, and 2 when the file is not a valid declaration.
It uses a database file of its own in the temporary directory and removes
it; it does not read the installation's database, secrets or settings.
Measured on the four samples: 20 passed and 7 not applicable
(connector-operations), 14 and 2 (github), 23 and 4 (servicenow), 8 and 3
(slack); `tests/executor/check-operations-command.test.ts` pins those.

Limits: the command needs the repository's development dependencies
(`tsx`, and the check itself lives under `tests/`), so it is not in a
built release and there is no API for it. It does not go through the step
gate or the policy, which have their own tests.

## A GitHub example: reading a deployment

[`samples/github-operations.example.json`](./samples/github-operations.example.json)
declares two reads of `https://api.github.com` and no write:

| Operation | Request |
|---|---|
| `github.get_deployment` | `GET /repos/{owner}/{repo}/deployments/{deploymentId}`: the commit a deployment deployed, its ref and environment |
| `github.list_deployment_statuses` | `GET /repos/{owner}/{repo}/deployments/{deploymentId}/statuses` |

`owner` and `repo` are held to patterns and `deploymentId` to an integer of
1 or more, so a value cannot change which path is asked. The token is the
secret `github_token`, sent as `Authorization: Bearer`. Each request also
carries three fixed headers: `Accept: application/vnd.github+json`,
`X-GitHub-Api-Version: 2022-11-28` and `User-Agent: aegis-t2a`.

Maturity: **local integration tested**. `tests/executor/github-operations.test.ts`
runs both through the executor against a local fixture that answers in
the shape GitHub documents (cut to the fields used), and through the
conformance check (14 checks pass, 2 do not apply). Nothing has been run
against github.com, so it is not verified that GitHub accepts the request
as this application sends it; the fixture checks only that the token and
the three headers arrive as declared. Measured against the fixture: an
operation that fixes no headers sends no `User-Agent`, `Accept` or API
version header at all, so a declaration for a service that expects one
has to fix it. A token for it should be read-only
(deployments: read) and limited to the repositories concerned. Nothing
uses these reads yet: the release workflow does not call them.

## A ServiceNow example: opening and reading an incident

[`samples/servicenow-operations.example.json`](./samples/servicenow-operations.example.json)
declares three operations on the incident table of ServiceNow's Table API:

| Operation | Request |
|---|---|
| `servicenow.create_incident` | `POST /api/now/table/incident` with `short_description`, a `correlation_id` the plan chooses, and optionally `description`, `urgency` and `impact` (each `1`, `2` or `3`). A write; the receipt is `result.sys_id` |
| `servicenow.get_incident` | `GET /api/now/table/incident/{sysId}`, where `sysId` is 32 lower-case hex digits |
| `servicenow.find_incident` | `GET /api/now/table/incident?correlation_id=...`: the incidents that carry that correlation id. It succeeds only when `result` is a list with at least one item, and is the create's `verify` read |

Only the declared fields can be sent: a plan cannot set `assigned_to`, the
record's class or any other column. The origin in the sample
(`https://example.service-now.com`) is a placeholder for an instance's own
address. The token is the secret `servicenow_token`, sent as
`Authorization: Bearer`.

Maturity: **local integration tested**. `tests/executor/servicenow-operations.test.ts`
runs all three through the executor against a local fixture, and through
the conformance check (23 checks pass, 4 do not apply). The fixture's answers
were written from the Table API's documented shape (`{"result": {...}}`,
201 for a created record) as recalled, not copied from an instance.
Nothing has been run against ServiceNow, so the paths, the field names,
filtering the table by `correlation_id` as a query parameter and
bearer-token access are unverified there.

A create whose answer is lost is settled by the lookup: the engine asks
`servicenow.find_incident` with the create's own `correlation_id`, and an
incident found counts as the create having happened. That is only as good
as the correlation id is unique: a plan that reuses one would have a
second create confirmed by the first one's incident. An empty list leaves
the workflow held for a person, as for any verify read.

Limits. There is no update,
close or comment operation. Jira is not covered: its create call takes
nested fields, which a declaration's flat body parameters cannot express.

## A Slack example: posting a message

[`samples/slack-operations.example.json`](./samples/slack-operations.example.json)
declares one operation, `slack.post_message`: `POST
https://slack.com/api/chat.postMessage` with a `channel` (a channel id of
the form `C...`, not a name) and a `text` of up to 3000 characters. Slack
answers 200 whether or not the message was posted, so the declaration's
success condition is `ok` equals `true`; the receipt is `ts`, Slack's id
of the message. The token is the secret `slack_bot_token`.

Only the two declared fields can be sent: no blocks, attachments, thread
or user id. An installation that wants messages to go to certain channels
only can replace the pattern with an `enum` of their ids.

Maturity: **local integration tested**. `tests/executor/slack-operations.test.ts`
runs it through the executor against a local fixture, and through the
conformance check (8 checks pass, 3 do not apply). The fixture's answers
were written from the documented shape of `chat.postMessage` as recalled.
Nothing has been sent to Slack, and no test does.

Limits. No `verify` read is declared, so a post whose answer is lost is
held for a person, who can look in the channel. Being a write, it is never
sent a second time by the engine. This is separate from the Slack channel
integration under `src/channels`, which stays behind its default-off flag.

## Limitations

- A `verify` read can only confirm. An answer that says the write is not
  there leaves the workflow held, because a write still on its way looks
  the same; nothing waits and asks again by itself.

- One credential per operation, as one static header. No OAuth token
  exchange, request signing, mutual TLS or per-tenant credential.
- The application does not check the secrets directory's ownership or file
  modes. Whoever can write that directory or the declaration file can send
  a secret to an origin of their choosing.
- Removing an echoed credential is an exact match on its value; an endpoint
  that returns it encoded or split is not caught.
- Declarations themselves are still one file for the installation: a
  tenant chooses among them and cannot declare its own. Every tenant's
  members can read the whole list, destinations included. The digest covers
  the declaration, not the secret's value or what the endpoint does: a
  rotated or replaced secret file, or a changed service behind the same
  address, is not a change it sees. Nobody is notified when a declaration
  changes; the tenant finds out from the listing or from a denied step. An
  installation that already had tenants using named operations must have
  each tenant enable them after this change.
- Trusting an operation is all or nothing per tenant: not per requester,
  agent, parameter value or amount. A trusted id is not checked against what
  is declared, so a misspelt one trusts nothing.
- `owner` is sent to the policy, but no shipped rule uses it. `data_classes`
  is used for one thing: an operation that names `cui`, `financial`, `phi`
  or `pii` has its answer kept as a hash only (see "Obligations" in
  `execution-paths.md`), so a later step cannot use what it read.
- Declared in a file for the whole installation, not per tenant, and read
  only at start-up. There is no API or review step for changing it.
- `dataClasses` and `providerIdempotency` are recorded, not enforced.
- Body parameters are flat: no nested objects or arrays.
- `success` checks one field, for one value or for a list that is not empty; it does not look inside the list's items. The rest of the answer's shape
  is not validated.
- A `pattern` is the installation's own regular expression and is run as
  written.
- The bare `http:request` and `webhook:invoke` adapters are still there. A
  write through them waits for a recorded approval; a read does not.
- Tested against a local server only. Not run under Temporal.
