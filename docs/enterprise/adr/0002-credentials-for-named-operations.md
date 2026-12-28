# ADR 0002: Named operations take their credential from a mounted secret file

Status: accepted, 2026-12-28. Scope: `src/executor/named-operations.ts`.

## Context

A named operation (`op:<id>`) has a fixed origin, method and path, but sends
no credential. An endpoint that needs one can only be reached through the
bare `http:request` adapter, where the plan supplies the headers. That puts
the secret in the plan, in step parameters, and so within reach of the
planning model, the stored plan and anything that reads either.

The application's secrets vault (`src/secrets/`) issues short-lived
credentials of its own making. Its named secrets are an in-memory map filled
by code at start-up; nothing is kept at rest and there is no way to load one
from outside. Using it here would mean designing a new encrypted store, a way
to put secrets into it, and their rotation.

## Decision

1. A declaration may give an operation a `credential`: the *name* of a
   secret, the header to send it in, and optionally a scheme word placed
   before it (`Bearer`). The declaration never holds the value.
2. The value is the content of a file with that name in the directory named
   by `AEGIS_CONNECTOR_SECRETS_DIR`. This is how container platforms and
   secret managers already deliver secrets to a process. The application
   stores nothing and adds no service.
3. The file is read each time the operation runs, inside the handler, after
   the step has passed the gate and its parameters have been validated. A
   rotated file takes effect on the next call. The value is not cached.
4. At start-up every credential a declaration names must resolve to a
   readable, usable file, or the executor does not start.
5. The value is attached as one header on the one request to the declared
   origin. The egress guard does not follow redirects, so it goes nowhere
   else. Origins are `https`, or `http` only on loopback.
6. The value never enters the plan, the step's parameters, the policy
   request, the audit event, the manifest or the planner's prompt. If the
   endpoint echoes it back, it is removed from the answer's headers and body
   before they become the step's outputs. Errors name the secret, never its
   value.
7. A step cannot supply or change a header: `headers` is not a parameter of a
   named operation.

## Consequences

- No secret at rest in the application's database, and no new key to manage.
  Protecting the directory (ownership, mode, mount) is the installation's
  job; the application does not check file permissions.
- One credential per operation, as one static header. No OAuth token
  exchange, request signing, mutual TLS or per-tenant credential. Those need
  a later decision.
- Every plan in the installation that may call the operation uses the same
  credential. Who may call it is decided by the step gate and `aegis.step`,
  not by the credential.
- Whoever can write the declaration file or the secrets directory can direct
  a secret to an origin of their choosing. Both must be writable only by the
  installation's operators.
- The echo removal is exact-match on the value. An endpoint that returns the
  secret transformed (encoded, split) is not caught.

## Alternatives considered

- **Environment variables per secret.** Visible to every part of the process
  and to child processes, often printed by diagnostics, and not rotated
  without a restart.
- **A new encrypted table under the keystore's data key.** A real secret
  store: storage, an API or CLI to write to it, access control, rotation and
  audit. Worth doing, but as its own milestone.
- **The value in the declaration file.** Puts secrets in a file that is
  otherwise plain configuration and likely to be copied and reviewed.
