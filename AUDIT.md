# AEGIS-T2A Audit — "CMMC for AI" Readiness

**Date:** 2026-12-19 · **Commit:** `0b0c773` (main) · **Scope:** whole repo (≈55k LOC TypeScript in `src/`, ≈12.6k LOC Python in `controlplane/`, deploy manifests, CI, tests). Phase 1 changed no code.

**How this was produced:** I read the code and ran the toolchain (`npm ci`, `vitest`, `tsc --noEmit`, `eslint`, `opa check/eval` with OPA 1.23.3). Sub-audits of identity/secrets, security/compliance and the Python control plane were delegated. I re-checked their highest-impact claims by hand; each one marked ✔ below was reproduced directly. Everything carries a `file:line` reference so it can be checked.

> **Corrections (added 2026-12-19, during Phase 2 F2).** While making the test suite pass I found that this audit got four things wrong about the main request path. Each is corrected in place below and marked *[corrected]*:
> 1. §2 said the main flow works end to end. It didn't: `POST /intents` failed every time, because intent and step IDs (`int_…`, `stp_…`) were validated with `z.string().uuid()` (fixed in `07ce830`).
> 2. The executor's input "DLP" only logs. `sanitizeInputs` returns the parameters unchanged (`src/executor/index.ts:387-397`), and the `DLPFilter` class is imported and re-exported but never called. Only outputs are redacted, by regex (`:403-416`).
> 3. `LLM_PROVIDER` is ignored by intent parsing. `intent-parser.ts` always builds an Anthropic client (`src/gateway/intent-parser.ts:55-65`), whatever `config.llmProvider` says (`src/core/config.ts:59`).
> 4. The gateway's heuristic fallback never runs. `parseIntent` catches its own errors and returns `{ success: false }` (`intent-parser.ts:247-254`), so the `catch` that would call `parseIntentHeuristic` (`src/gateway/index.ts:125-131`) is dead code.
>
> F2 also found fail-open defaults in two planner modules that aren't on the request path yet (§5 item 19).

---

## 1. Executive summary

AEGIS has a broad surface area: many well-named modules, and an honest-leaning README that already separates "in-app" from "planned". But **almost none of the workstream prerequisites hold today**. Three problems block a defense-contractor pitch, and each would be found in the first hour of an assessor's or red-teamer's review:

1. **The tamper-evidence story is broken.** `hashObject` drops every nested field before hashing (✔ reproduced), signatures on audit events are never verified, and chain verification checks links only. It would not survive an assessor running `UPDATE audit_events SET ...`.
2. **The main request path doesn't use OPA and is default-allow.** Gateway policy conditions run through `new Function(...)` (code injection), and a throwing deny rule fails open. The one OPA-backed engine lives in a separate server, and its shipped Rego produces `eval_conflict_error` on ordinary inputs (✔ reproduced).
3. **There is no authentication on the main API.** Anyone who can reach port 3000 can execute plans, and can approve workflows by supplying any `approverId` string.

Identity (SPIFFE/SPIRE), Vault credentials and MCP are **simulated or absent**. The test suite is **red** (28/212 failing), `tsc` reports **31 errors**, lint has **no config**, and line coverage is **26%**. CI never runs the TS tests.

**Bottom line:** treat Phase 2 as building the evidence, control and enforcement core largely from scratch on top of reusable scaffolding (Express app, SQLite, Temporal workflow skeleton, OPA plumbing, AES-GCM helper, Python Vault PKI client), rather than as "wiring up" existing features.

---

## 2. Current architecture (as built, not as documented)

```
                ┌──────────── src/index.ts (main app, :3000) ─────────────┐
 Browser/CLI ──►│ Express (no auth, CORS *) → api/routes.ts               │
                │   POST /intents      → gateway (regex injection check,  │
                │                         LLM intent parse, gateway       │
                │                         policy-engine: new Function,    │
                │                         default allow)                  │
                │   POST /plans/:id/execute → WorkflowEngine (in-process) │
                │        or TemporalWorkflowEngine if TEMPORAL_ENABLED    │
                │        → executor (http/webhook/zapier/cloud handlers)  │
                │   AuditLedger (SQLite audit_events, HMAC + link chain)  │
                └─────────────────────────────────────────────────────────┘
 src/governance/server.ts (separate process, excluded from tsc) — OPA-backed
   PolicyEngine, AuditService, ApprovalService, BudgetService, EnforcementProxy
 controlplane/ (Python, docker-compose) — identity, eventstore, policyengine,
   autonomy, approval, automation services + OPA, Postgres, Vault(dev), MinIO
```

**What was meant to work end to end (main app):** with an LLM key configured, `POST /intents` → `POST /intents/:id/plan` → `/simulate` → `/execute` → in-process workflow runs executor handlers and writes SQLite audit rows. *[corrected]* At `0b0c773` the first step always failed: generated IDs are prefixed (`int_<uuid>`) but the schemas required a bare UUID, so `POST /intents` returned a validation error every time (fixed in `07ce830`, with tests). Also, intent parsing uses Anthropic whatever `LLM_PROVIDER` is set to, and the heuristic fallback is unreachable (see the corrections note above). Temporal runs only when `TEMPORAL_ENABLED` is set (`src/core/config.ts:60`, `src/workflow/index.ts:768`).

**What doesn't connect:** `governance/` (the only OPA client) is a separate server, excluded from `tsconfig.json:47`, so it is not even typechecked. `controlplane/` services are reachable from TS only through optional clients. `RuntimePolicyInterceptor` and memory isolation, the components behind the README's "FAIL-CLOSED" claim, are exported but never called from a request path (`src/core/index.ts:52-59`). `QueryableAuditIndex` is never fed by the app. `getLLMGuardrails` is imported but never called (`src/gateway/index.ts:18`).

---

## 3. Build, test and CI health (measured 2026-12-19)

| Check | Result |
|---|---|
| `npm ci` | OK. Deprecated `eslint@8`, `glob@10`, OTel 0.48 exporters |
| `vitest run` | **28 failed / 184 passed (212)**, 3 of 5 files failing (`tests/security/*`) |
| `tsc --noEmit` | **31 errors** (e.g. `routes.ts:817-842`, `executor/index.ts:171` `hasSideEffects`, `gateway/index.ts:182`, `temporal/engine.ts:158` and `schedules.ts:17` call APIs not on `WorkflowClient`, so the Temporal path doesn't compile cleanly) |
| `eslint` | **Fails: no ESLint config in repo** |
| Coverage (v8) | **26.5% lines/statements**, 75% functions |
| `src/governance/**` | Excluded from `tsc` (`tsconfig.json:47`) |
| Python tests | None (`controlplane/` has no tests) |
| CI | `.github/workflows/automation-guards.yml` only validates JSON examples and `opa fmt`/`eval` on the 3 industry Rego packs. **It never runs `npm test`, `tsc`, Python, or `aegis.rego`**, though README:112 says both Rego sets are "evaluated by the real OPA binary in CI". |
| `strict` | `false` (`tsconfig.json:9`) |
| LICENSE | README badge says MIT; there is no `LICENSE` file |

Failing tests cluster in `CompensationFeasibilityValidator`, `BlastRadiusAnalyzer` (whole suites), replay/Merkle proofs, memory-ACL, DLP shadow mode, and risk-factor weights (sum to 1.05, not 1).

---

## 4. Gap analysis against the 5 workstreams

Legend: 🟥 absent / non-functional · 🟧 partial scaffolding, not trustworthy · 🟩 usable foundation

### WS1 — Compliance evidence engine (hash-chained, control-mapped, JSON+PDF) — 🟥

| Need | Today | Evidence |
|---|---|---|
| Canonical hashing | **Broken.** `JSON.stringify(obj, Object.keys(obj).sort())` uses the replacer as a *key allowlist at every depth*, so nested data is dropped. `{a:1,data:{secret:"x"}}` hashes as `{"a":1,"data":{}}` ✔ | `src/core/crypto.ts:24,83,106` |
| Effect | `inputsHash`/`outputsHash` and plan `stepsHash` don't bind content | `src/audit/index.ts:88-89`, `crypto.ts:161` |
| Signatures | HMAC-SHA256 with a symmetric key. If `SIGNING_KEY` is unset, a random key is made per process, so signatures are unverifiable after restart. No asymmetric signing, so an assessor can't verify without the secret. | `crypto.ts:51-57,72-77` |
| Chain verify | Checks `previous_event_hash` links only. **Never recomputes the event hash or verifies the signature**, so field edits are undetected. Ordered by ms timestamp (ties). No tail-truncation anchor. ✔ | `src/audit/index.ts:280-313` |
| OPA decision capture | Main path doesn't call OPA. Governance engine caches results and keeps no decision log. | §5.2 |
| Temporal history capture | None. No history export, no search attributes, no linking to audit rows. | `src/workflow/temporal/*` |
| Control ID on records | None. Audit rows have no control field. | `src/core/database.ts:160-182` |
| Executor writes evidence | No. The executor emits no audit events. | `src/executor/index.ts` |
| Export JSON | `GET /audit/events` (raw rows, no bundle, no manifest) | `routes.ts:421` |
| Export PDF | **None.** No PDF library, no PDF code. | — |
| Second audit impl (governance) | Unkeyed SHA-256, chain state in memory (resets on restart). `log` hashes the raw input but `verify` hashes the enriched event, so it is expected to fail on normal events (inferred from code, not run). | `src/governance/audit/AuditService.ts:345-380,511-550` |
| SOC 2 reporter | Mostly static evidence strings with `new Date()` timestamps. A criterion with no gaps scores 100. Claims "30+ attack patterns" (there are 12 regexes). | `src/compliance/soc2-reporter.ts:126-149,310,442-446` |

**Reusable:** SQLite access layer, `sha256` helper, AES-GCM helper, the Python eventstore chain verifier as a reference (see §6).

### WS2 — Framework mappings (data-driven catalog: AI RMF, 800-171/CMMC L2, OWASP LLM) — 🟥

- Two hardcoded, inconsistent TS catalogs: `src/compliance/mappings.ts:14-95` (10 entries) and `src/gateway/policy-compliance-mapper.ts:86-194`.
- **Zero NIST SP 800-171 or CMMC references** anywhere in `src/` or `policies/`.
- AI RMF appears 3 times with non-canonical IDs (`GOV-1`, `MAP-2`, `MANAGE-1`; the real form is `GOVERN 1.1`, `MAP 2.1`, etc.).
- **Wrong control:** `SOC2_CC7.3` labelled "Change Management" (`policy-compliance-mapper.ts:112-117`); that is CC8.1. ISO controls use 2013 Annex A numbering. `FedRAMP` is declared with no controls (:45) while the README claims 7 frameworks "supported".
- Auto-mapping is substring matching (any rule containing "log" maps to CC7.2), and "covered" means ≥2 policies matched (`:250-304`). That isn't evidence-based.
- OWASP LLM: README uses **2023 v1.1 numbering** (README:275-277, e.g. approvals → "LLM09"). The 2025 list is the current reference: human approval belongs under **LLM06 Excessive Agency**.

### WS3 — Model & data provenance (AI-BOM, signed hashes, SPIFFE-bound, OPA blocks unsigned) — 🟥

- No AI-BOM, model registry, dataset lineage, or model hashing of any kind. `src/registry/` is an *adapter* registry.
- No signing toolchain (no Sigstore/cosign, no asymmetric keys).
- SPIFFE identities are strings. SVIDs are hardcoded placeholder PEMs and `mock.<b64>.signature` JWTs. **`validateJWTSVID()` always returns `true`** ✔ (`src/identity/spire-agent.ts:125-140`). No gRPC Workload API dependency.
- Node attestation verifiers `verifyAWSSignature`/`verifyAzureToken`/`verifyGCPToken` `return true` ✔ (`src/identity/attestors/node-attestation.ts:316,329,342`). Federation bundle check passes if any root CA exists (`federation.ts:322-340`). Docker and K8s "attestors" read self-asserted `/proc`/SA files.
- No Rego package for model admission.

**Reusable:** SPIFFE ID parsing and validation (`src/identity/spiffe.ts`), the SPIRE server manifest as a starting point (needs agent DaemonSet; `${POSTGRES_PASSWORD}` is never expanded: `controlplane/spire/server-deployment.yaml:88`).

### WS4 — Agent/MCP governance (per-tool Rego, Vault short-lived creds, Temporal approval, tool-call evidence) — 🟥/🟧

| Need | Today | Evidence |
|---|---|---|
| MCP | **None.** No MCP SDK, no JSON-RPC. `ZapierMcpClient` is a REST POST that returns `{mock:true}` when unconfigured and lets the remote side overwrite `success`. | `src/integrations/index.ts:144-207` |
| Per-tool policy | None. The executor has no scope, identity or policy checks. | `src/executor/index.ts` |
| Vault creds (TS) | **No Vault client.** `generateCredentialValue()` returns `eph_<random>`. `getCredential()` never verifies its signature. `issueCredential` has no callers. | `src/secrets/index.ts:138-195,248-263` |
| Vault (Python) | Real httpx client for **PKI issue/revoke** only, static token auth, swapped for a mock in dev. No dynamic secrets engines, no AppRole/JWT/SPIFFE auth. | `controlplane/identity_service/services/vault_pki.py:30-206` |
| Temporal approval | 🟧 Plan-level `approve`/`reject` signals with timeout exist, but the **signal ignores the approver identity** (`setHandler(approveSignal, () => { approved = true })`). No per-step or risk-triggered gate, no quorum. | `src/workflow/temporal/workflows.ts:63-68` |
| Approval authZ | **Anyone can approve.** `approverId` comes from the request body and there is no auth. | `src/api/routes.ts:348-403` |
| Silent mock success | If the Temporal worker has no executor registered, activities return `completed` with `{mock:true}`. | `src/workflow/temporal/activities.ts:37-45` |
| Tool-call evidence | Not logged (executor writes no audit). | — |

**Reusable:** Temporal workflow and signal skeleton, Python Vault client patterns, executor handler structure.

### WS5 — Air-gapped deployment (no outbound calls, offline bundle, Helm, IL5 checklist) — 🟥

- **Outbound calls at startup:** AWS, GCP and Azure attestor `detect()` probe `169.254.169.254` / `metadata.google.internal` (`src/identity/attestors/*`). AWS uses IMDSv1 without a token. The IMDSv2 helper calls `https.request` on an `http://` URL, so it always throws.
- **Hardcoded SaaS defaults:** Anthropic SDK clients at `gateway/intent-parser.ts:61`, `planner/index.ts:75`, `gateway/ensemble-voter.ts:153`, `gateway/confidence-aware-parser.ts:264`. Provider defaults for googleapis (API key in query string), openai and openrouter in `providers/llm/index.ts`. Channels (Slack, Telegram, WhatsApp). `routes.ts:1043` (login.microsoftonline.com).
- **Frontend CSP allows Google Fonts and cdnjs** (`src/api/server.ts:104-106`), so the UI expects internet access.
- **Ollama path exists** (local LLM), which is a good basis for offline inference.
- No Helm chart, no offline bundle, no image digests, no SBOM. See §6 for manifest hardening findings.

---

## 5. Security issues (prioritised)

### Critical
1. **No authentication or authorization on the main API**, plus `cors()` wide open (`src/api/server.ts:111`, all routes in `src/api/routes.ts`). Includes `/plans/:id/execute`, `/workflows/:id/approve`, `/feature-flags` (POST), `/build`.
2. **Code injection in the policy engine:** `new Function('intent','context','return '+condition)` on rule conditions loaded from the DB and editable via `addRule`/`updateRule` ✔ (`src/gateway/policy-engine.ts:289,416,338,370`).
3. **Policy default-allow and fail-open:** `allowed: true` initial result ✔ (`policy-engine.ts:192`), and a throwing condition returns `false` (so a broken deny rule never fires) ✔ (`:290-293`).
4. **Broken tamper evidence:** canonicalization bug, unverified signatures, link-only verification ✔ (§4 WS1).
5. **Shell injection / path traversal in `/build`:** LLM-generated filenames go into `path.join` unchecked, then ``exec(`docker build -t ${imageName} ${projectDir}`)`` ✔ (`src/api/routes.ts:~1596-1620`).
6. **Control plane:** anonymous agent registration mints arbitrary permissions, and the connector secret resolver exfiltrates any env var (§6).
7. **SSRF:** `?url=` on `/settings/ollama/*` (`routes.ts:723,737`), plus executor `http`/`webhook` handlers fetching arbitrary URLs (`executor/index.ts:247,346`). Egress allowlist defaults off (`config.ts:95`).

### High
8. **Shipped Rego is broken:** `aegis.rego` uses multiple complete-rule `decision` definitions, so overlapping matches raise `eval_conflict_error`. Reproduced: a `system_admin` doing a `read` errors (OPA 1.23.3) ✔. On error the governance engine falls back to its local evaluator, which can allow during an OPA outage (`src/governance/policy/PolicyEngine.ts:125-128`).
9. **Stubbed crypto verification presented as security:** JWT-SVID validation, node attestation and federation all return `true` (§4 WS3). Delegation-token signature uses non-constant-time `!==` (`src/identity/delegation.ts:179-180`).
10. **Hardcoded JWT secret default** `'development-secret-change-in-production-minimum-32-chars'` (`src/core/config.ts:115`). It is not refused in production.
11. **Ephemeral keys:** missing `SIGNING_KEY`/`SECRETS_ENCRYPTION_KEY` silently generate per-process keys. Encrypted secrets become undecryptable and signatures unverifiable after restart (`crypto.ts:51-57,180-189`).
12. **`z.coerce.boolean()` config bug:** any non-empty string, including `"false"`, coerces to `true`. So `TEMPORAL_ENABLED=false`, `OTEL_ENABLED=false` and `SANDBOX_ENFORCE_EGRESS_ALLOWLIST=false` all *enable* the feature (`src/core/config.ts:43,48,60,95,96`).
13. **Identity failures swallowed** into "degraded security mode" rather than failing closed (`src/identity/initialization.ts:133-139`).

### Medium
14. Prompt-injection detector is 12 regexes with no Unicode normalization and no tests. Trivially bypassed: e.g. "ignore *the* previous instructions" misses `/ignore (all |your )?previous/` (`src/security/prompt-injection-detector.ts:144`). Its docstring claims "perplexity scoring", which isn't implemented.
15. LLM output guardrails (PII redaction, cost limits) are never invoked on the request path (`src/gateway/index.ts:18`).
16. `Math.random()` for IDs in several modules (`dlp-filter.ts`, `compensation-verifier.ts`, `routes.ts:1458`). These are predictability/collision risks, not secrets.
17. pino called as `logger.warn('msg', {obj})`, so structured fields are dropped from security logs (`prompt-injection-detector.ts:118`, `gateway/index.ts:94`).
18. 10 MB JSON body limit with no per-route limit (`server.ts:124`).
19. *[added in F2]* **Planner validators fail open** (`src/planner/compensation-feasibility-validator.ts`, `blast-radius-analyzer.ts`; not on the request path yet). In the default non-strict mode a semantically wrong compensation, such as undoing a create with an update, is still marked feasible. The pair table has no `delete` entry and matches by substring, so `undelete_x` counts as undoing `create_x`. A step whose target can't be identified rolls up to the lowest tier (PUBLIC / NON_CRITICAL / LIMITED). The analyzer also ships hard-coded sample resources (`auth-service`, `api-gateway`) with made-up user counts.
20. *[corrected, see note at top]* **Executor input DLP is a no-op** and the `DLPFilter` class is unused (`src/executor/index.ts:387-397`). Sensitive data in tool parameters reaches tools and audit rows unredacted.

---

## 6. Python control plane and deployment

**Verdict: a scaffold that would not run end to end as written.** It has no tests and CI never runs it. Python dependencies weren't installed in the audit environment, so nothing here was executed. Items marked ✔ were confirmed by reading the code directly; the rest come from the delegated read.

**Runtime blockers**
- eventstore, policyengine, approval and autonomy build their singleton with `db.get_session()`. **`Database` has no such method** ✔ (`common/db/database.py:40-139`; calls at `eventstore/services/event_service.py:603`, `policyengine/services/policy_service.py:694`, `approval/services/approval_service.py:415`, `autonomy/services/lease_service.py:676`). Only identity_service and automation use `Depends(get_session)` correctly.
- Models declare a `metadata = Column(...)` attribute, which SQLAlchemy Declarative reserves (`event.py:199`, `agent.py:162`, `lease.py:104`, `approval.py:115`). They are expected to fail at import.
- No Alembic migrations (`create_all` only). Literal routes like `/stats` and `/export` are declared after `/{id}` and are shadowed.
- Compose env vars (`DATABASE_URL`, `VAULT_TOKEN`) are ignored, because settings require the `AEGIS_` prefix with `__` nesting (`common/config/settings.py:126-129`).

**Auth**
- Middleware lets unauthenticated requests through with `agent_identity=None` ✔ (`common/auth/middleware.py:111-114`).
- HS256 is always accepted, and the "RS256" path uses the HMAC secret. `jwt_secret` defaults to `""` (`settings.py:80`).
- `X-Client-Cert` and `X-SPIFFE-ID` headers are trusted without chain verification (`middleware.py:134-254`). Any pod can spoof any identity.
- **identity_service `register_agent` is anonymous** ✔ (`identity_service/handlers/agents.py:94-99`) and copies caller-supplied permissions into a signed token (`agent_service.py:71,119-121`). Anyone can mint `approvals:decide`.

**Eventstore chain**
- SHA-256 over `json.dumps(sort_keys=True)`, which is not RFC 8785.
- Covers only 6 fields, leaving out `id`, `seq`, `actor_type`, `metadata` and others (`event.py:257-261`).
- No signatures (the `signature` columns are never written).
- Forks under concurrent appends: last hash is taken by `created_at` with no lock (`event_service.py:360-368`).
- Head and tail truncation pass verification (`chain_verifier.py:128-131`).
- Batch boundaries aren't checked (`:205-216`).
- Large payloads are re-hashed after replacement by an `_ref` stub, so they always fail verification. That path also calls a non-existent `put_object`.
- **S3 Object Lock isn't real:** wrong settings path raises AttributeError, and GOVERNANCE mode can be bypassed (`s3_storage.py:49-58,117`).
- The Merkle "proof" has no inclusion proofs.
- **What it does detect:** in-place edits and mid-chain reordering. That makes it the best reference design in the repo.

**policyengine**
- Real OPA REST client.
- **Default ALLOW** when no policy applies (`policy_service.py:323-331`).
- A policy that errors is skipped (`:369-370`), so one errored DENY plus one ALLOW gives ALLOW.
- `agent_id` comes from the request body.
- Bundles are unsigned and served without auth.
- Decision logging is best-effort, with errors swallowed.

**approval**
- Any holder of `approvals:decide` can decide.
- No self-approval ban, no quorum, no row locking.
- Audit rows aren't chained.
- **No Temporal integration anywhere in `controlplane/`.**

**SPIRE / Vault**
- SPIRE client is fully simulated (`entry_id = hash() % 10000`, `validate_svid → True`).
- Vault PKI makes real calls, but with a static root token.
- Both are replaced by mocks whenever `environment == "development"`, which is the default.

**Secret exfiltration (critical)**
- `_resolve_secret` returns `os.getenv(secret_ref)` for a caller-chosen name ✔ (`automation/services/integration_service.py:124`).
- Connector `base_url` is arbitrary, and an empty `allowed_hosts` allows any host (`:87-88`).
- Together, any caller can send any env var (e.g. the JWT secret) to their own server.

**Other**
- `cors_origins=["*"]` with `allow_credentials=True`.
- Token errors are echoed to clients.
- No SQL injection found (ORM throughout).

**Deployment**
- **No Helm chart.**
- `deploy/kubernetes/governance-deployment.yaml`:
  - **zero `securityContext` blocks** ✔
  - `:latest` images with no digests
  - placeholder Secret committed to git
  - Role grants `get` on all namespace secrets
  - NetworkPolicy egress blocks DNS
  - references an undefined `aegis-webhooks` secret
  - deploys the TS proxy, not the Python services
- `controlplane/docker-compose.yml`:
  - Postgres `aegis_dev_password`
  - **Vault in dev mode with `dev-root-token`**
  - deprecated `vault:latest` image
  - MinIO `minioadmin`
- `Dockerfile.service`: runs as root, and its HEALTHCHECK imports an uninstalled `requests`.
- `Dockerfile.opa`: exec-form CMD never expands `${OPA_LOG_LEVEL}`.
- Governance compose: Elasticsearch with `xpack.security.enabled=false`.
- **Good:** `Dockerfile.proxy` runs non-root, and the SPIRE image is pinned (`spire-server:1.10.0`).

**Air-gap:** `ai_service.py:27-46` POSTs prompts to `AEGIS_AI_INTERPRETER_URL` when set, and connectors can call any URL.

---

## 7. Tech debt

- **Duplication:** two policy engines (`src/gateway/policy-engine.ts`, `src/governance/policy/PolicyEngine.ts`), three audit/chain implementations (`src/audit`, `src/audit/queryable-audit-index.ts`, `src/governance/audit`), plus the Python eventstore. Two LLM provider layers (`src/providers/llm.ts` legacy, unused; `src/providers/llm/`). Two compliance catalogs. A parallel Python and TS implementation of identity, approval and policy.
- **Dead or unwired code:** `spiffe-registry.ts`, `providers/cloud.ts`, runtime-guard, memory-isolation, queryable audit index, LLM guardrails, scopes/workload IAM/delegation (re-exported only).
- **Docs overclaim** despite the credibility pass. Examples: "SHA-256 chain with digital signatures", "Immutable audit trail — every action cryptographically signed", "FAIL-CLOSED Mode", "7 frameworks supported", README CI claim, OWASP 2023 numbering, "Build Status: ✅ PASSING". These matter in this market because DoD buyers will diligence them.
- **Type safety:** `strict: false`, 31 existing errors, governance excluded from compile.
- **Toolchain:** no ESLint config; old `@anthropic-ai/sdk@0.30` (the type error at `planner/index.ts:391` stems from it); OTel 0.48 deprecated; CJS/ESM ambiguity (worker uses `require.resolve`, there is no `"type"` field).
- **Large single files:** `api/routes.ts` (1.8k LOC) mixes core API, settings, cloud tests and a Docker "builder".
- **Product-scope sprawl** (Telegram/WhatsApp, sandbox builder, wizard) that a defense buyer will see as attack surface. Consider feature-flagging it out of the IL5 build.

## 8. Missing tests (highest value first)

1. Canonical hashing and chain verification, including tamper, reorder, truncation and restart cases.
2. Policy decision path: default-deny, fail-closed on evaluator error, OPA unreachable.
3. Rego unit tests (`opa test`) for every package; there are none today.
4. API authN/authZ (once added), especially approval.
5. Prompt-injection detector and guardrails (an OWASP LLM corpus).
6. Temporal workflow tests with `@temporalio/testing` (approval signal, timeout, reject, compensation).
7. Secrets: key persistence, signature verification, TTL expiry.
8. Python control-plane services (none at all).
9. Fix the 28 currently failing tests before adding anything else.

---

## 9. Decisions I need from you before Phase 2

1. **Which runtime is the product core: the main app (`src/`), `src/governance/server.ts`, or the Python `controlplane/`?** My recommendation is to make the TS main app the core, retire or merge `src/governance` into it, and keep Python services only where they add something (Vault PKI). This determines where every workstream lands.
2. **Signing scheme for evidence.** I recommend Ed25519 via Node's built-in `crypto` (no new dependency), with the public key embedded in exports so assessors can verify offline. Alternatives are Sigstore/cosign (keyless doesn't work air-gapped) or a KMS/HSM via PKCS#11 later.
3. **New dependencies I expect to request:** a PDF library (e.g. `pdfkit`), `yaml`, `@modelcontextprotocol/sdk`, `@temporalio/testing`, a Vault client (or plain `fetch` with no dependency), possibly `@grpc/grpc-js` for the SPIRE Workload API, and Helm tooling in CI. I'll ask individually as each task comes up.
4. **Public API changes are unavoidable:** adding auth to every route, and changing `hashObject` output (which invalidates existing stored hashes and signatures). OK to treat pre-1.0 data as non-migratable?
5. **Control catalog content:** I can author 800-171 Rev 2 (the CMMC L2 basis; 110 requirements) IDs and titles, AI RMF 1.0 subcategories, and OWASP LLM 2025 entries. Should mappings stay at "AEGIS policy → control" level with honest `coverage: full|partial|supports`, rather than claiming a control is satisfied? (Recommended: yes.)
6. **Scope cut:** may I put channels (Telegram/WhatsApp/Slack), the `/build` Docker builder and the setup wizard behind a feature flag that is off by default, given they are attack surface for an IL5 build?
