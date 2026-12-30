# Redaction, path by path, and the test that plants a canary on it

Maturity: an inventory with gaps named. The brief: "Apply redaction
before persistence and emission across logs, errors, traces, retries,
dead letters, approval views and exports ... Verify using synthetic
canary strings. Never log the canaries in reports."

A canary is a made-up secret planted on a path; the test then looks for
it where it must not be. "None" below means no such test was found, not
that the path leaks.

| Path | Canary planted in | Looked for in | Test |
|---|---|---|---|
| Errors: a failed step's error text (a tool's or a remote service's words) | the step's error, as an answer and as a thrown error | every table of the database by name, the workflow as read back, an export of the ledger | `tests/security/stored-error-canary.test.ts` |
| Retries and dead letters: the workflow outbox | a failed step's error; a consumer's failure text | the outbox rows, `last_error` | `tests/workflow/outbox.test.ts` |
| Model calls | the prompt and the reply | the ledger | `tests/providers/governed-model-calls.test.ts` |
| Connection tests (cloud, on-premises, channels) | every credential field | the answer, the ledger | `tests/api/cloud-routes.test.ts` |
| Approval views and evidence: a release request's note, a review's reason, the running token | the note, the reason | the operation's records and its evidence export | `tests/release/acceptance.test.ts` |
| Registry: the reason given for a status change | the reason | the registry's events | `tests/release/registry.test.ts` |
| A rejection's reason from the command line | the reason | the workflow's audit events | `tests/cli/workflow-actions.test.ts` |
| What a deployment provider says | description, payload, creator, status | the check's result | `tests/release/deployment-check.test.ts` |
| A credential's value in the release service | the value | the service's contract answers | `tests/contracts/release-service.contract.test.ts` |
| Logs | a failed step's error, an Error object, a field with a secret-looking name, a nested header, a nested field in a list, the message itself | everything a separate process writes to its output, in the development and the production log format | `tests/security/log-canary.test.ts` |
| Traces | a span's starting attributes, attributes given later, an error thrown inside the span, a thrown value that is not an Error | everything the span is given (attributes, the exception event and its stack, the status message), recorded in place of a tracer | `tests/security/trace-canary.test.ts`; `tests/observability/span-attributes.test.ts` for which values a span may carry |
| Traces: the spans automatic instrumentation writes | a query parameter of each listed name, one unlisted, and two request headers, on a request made and received in one process | every span's name, attributes and events, kept in memory | `tests/security/span-canary.test.ts` |
| API error answers | the text of an error a route raised on purpose, of a tenant-scope refusal, of a validation error that quotes what was sent, and of an unexpected error | the HTTP answer | `tests/security/api-error-canary.test.ts` |
| A request body the server cannot read (JSON that stops early, a bare string, over the size limit, an unknown charset) | the body | the HTTP answer and everything given to any logger | `tests/security/unparseable-body.test.ts` |
| Step outputs kept in a workflow's state | none: a later step may need an output, so what may be kept is a design question, not only a redaction | | |

## What the first row found

Before this slice a failed step's error text was stored as given. With
three synthetic secrets in it (a `password=`, a `token:` and a `Bearer`
value) they were found in `audit_events`, `step_executions` and
`workflows`. In the ledger that is permanent: events are never changed
or removed. Now the text is redacted once where a step's result enters
the engine (`src/workflow/index.ts`), and again by the ledger for any
error message it is given (`src/audit/index.ts`), with the patterns the
release service already used (`src/release/redact.ts`).

## What the logs row found

The logger had no redaction: each call site was trusted to leave secrets
out. With the redaction switched off, five of the six routes above put
the synthetic secret in the output (the sixth, a step's error, was closed
by the row above). The logger now redacts every line itself
(`src/core/logger.ts`): values under secret-looking names, and
secret-looking text in any string, an error's message and stack included.
A number under such a name (a count of tokens) is left, as is any object
that is not a plain object or a list (those go to the serializers, as
before). Fields bound to a child logger when it is made (ids, a component
name) are not passed through it.

## The API error answers row

An unexpected error's text was never put in an answer, and still is not
("Internal server error" and the request id). The text of the other three
kinds was put in the answer as given (read from the code; not measured
before the change): it is now redacted first (`src/api/server.ts`). A
validation error quotes what the caller sent, so this mostly kept a
caller's own secret from being echoed and logged; an error a route
raises can also carry what a remote service said.

## What the traces row found

Run against the code as it was, all three tests failed. An error thrown
inside a span was recorded whole: its message and stack in the exception
event, and its message again as the span's status. Attributes were
redacted, but by a shorter list of patterns that let a bearer token and
a short value after `token:` or `password=` through. Now the error's
text and stack are redacted before the span gets them, and attributes
are passed through both lists (`src/observability/index.ts`). The error
the caller receives is the original, unchanged.

Only that helper writes spans in this program's own code. The spans
OpenTelemetry's automatic instrumentation writes do not pass through it;
they are the next section.

## What the automatic-instrumentation row found

With tracing set up as it was, one HTTP request with a synthetic secret
in its URL put the values of `token`, `api_key`, `password`,
`client_secret` and `code` on the spans (`url.full` of the request made,
`url.query` of the request received); the instrumentation's own list
took out `sig` only. Request headers were not recorded in either case.
Now the HTTP instrumentation is given a list of parameter names to take
out, for requests made and received (`REDACTED_QUERY_PARAMS` in
`src/observability/index.ts`); with it none of the listed names' values
is in a span, and an ordinary parameter still is.

The limit is in the test: a secret under a parameter name that is not on
the list stays in the span. A secret in a URL's path is not looked for
at all. Tracing is off unless `OTEL_ENABLED` or an endpoint is set.

Limits: redaction is by pattern (key words followed by a value, bearer
tokens, AWS access key ids, PEM private keys, JWTs). A secret that does
not look like one of these is not found. Events written before this
change are not rewritten; an installation that ran earlier code may hold
such text in its ledger; `aegis audit --scan-secrets` lists those events
(see `recovery.md`).
