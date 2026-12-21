# AEGIS-T2A Plan — "CMMC for AI" Readiness

**Date:** 2026-12-19 · **Based on:** `AUDIT.md` (which describes `main` @ `0b0c773`), the merged `roadmap-improvements` branch, and `docs/AEGIS_T2A_250_IMPROVEMENTS.md` (crosswalk in Appendix A)

**Status:**
- **F1 done** (`6120453`).
- **`roadmap-improvements` merged** (`233830e`). Verified after the merge: 254 tests pass with the same 28 pre-existing failures, still 31 `tsc` errors, `opa test` 8/8, and the admin+read `eval_conflict_error` is gone. The merge partly completes F4, F5 and F8; the rows below show what's left.
- **Fixed during the merge:** the merged code's new `LLM_GUARDRAILS_ENABLED` flag reintroduced the boolean-parsing bug. Fixed in `e4fa003`.

**Decisions already made:**
- **D1:** the TypeScript main app (`src/`) is the product core. `src/governance` merges into it. Python stays only for Vault PKI.
- **D2:** evidence is signed with Ed25519 via Node's built-in `crypto`. Public keys ship in every export so assessors can verify offline.

**Still open** (defaults assumed below; see §10): D3 dependency list, D4 hash and API breaking changes, D5 catalog coverage semantics, D6 scope cut.

---

## 1. Ranking

Workstreams are ranked by **impact** (what a defense contractor or C3PAO assessor would pay for and diligence) against **effort**. That ranking is then adjusted for dependencies. One thing comes before all of it: **Phase 0 (Foundation)**. Nothing in the workstreams is credible while the policy path is default-allow, the API is unauthenticated and hashing drops nested data.

| Rank | Workstream | Impact | Effort | Why this position |
|---|---|---|---|---|
| 0 | **Foundation** (fix the audit's critical issues) | Blocking | M | Every workstream builds on canonical hashing, a fail-closed PDP, auth and a green CI. |
| 1 | **WS2 Framework mappings** | High | **S** | Pure data plus a loader. Control IDs are required by every evidence record (WS1), so it has to exist first. Cheapest credibility win. |
| 2 | **WS1 Evidence engine** | **Highest** | M | The core product artifact ("assessor-ready evidence package"). Most of the hard parts are designed in Phase 0. |
| 3 | **WS4 Agent/MCP governance** | High | L | Strong market pull (agentic AI and MCP). Tool-call evidence reuses WS1. Approval reuses the existing Temporal skeleton. Vault and MCP are new integrations. |
| 4 | **WS5 Air-gapped deployment** | High (gate for IL5 buyers) | M | The offline-mode switch is cheap and lands early (task G1 is pulled into Phase 0). The Helm chart and offline bundle are more valuable once WS1/WS4 components exist to package. |
| 5 | **WS3 Model & data provenance** | Medium-High | **L** | Needs signing (Phase 0), the catalog (WS2), evidence (WS1) and real SPIFFE identity, currently 100% stubbed. Highest effort and most dependencies, so it goes last. A thin slice (signed AI-BOM + admission policy) could be pulled earlier if a customer asks. |

Effort scale: **S** ≈ 1 week, **M** ≈ 2–3 weeks, **L** ≈ 4+ weeks of focused work. These are planning sizes, not commitments.

**Milestones**
- **M0 — Trustworthy core:** Phase 0 is done. CI is green with typecheck, lint, tests and `opa test`.
- **M1 — First assessor demo:** WS2 + WS1. A signed JSON + PDF evidence package for 800-171 / AI RMF / OWASP LLM / OWASP Agentic, generated from real OPA decisions and Temporal history, that verifies offline.
- **M2 — Governed agents:** WS4. Every MCP tool call is policy-checked, uses short-lived Vault creds, gets human approval when high risk, and produces evidence.
- **M3 — Disconnected install:** WS5. A Helm chart plus an offline bundle installs with no egress, and the IL5 checklist is published.
- **M4 — Provenance:** WS3.
- **Phase 3 benchmarks:** these run against M1/M2 builds. The harnesses (B1–B3) are written as soon as their subject exists, so numbers can be measured at every milestone.

---

## 2. Definition of done (every task)

- Tests are added or updated for the change. Tests that guard a security property include a negative case (tamper, deny, bypass).
- `npm run typecheck && npm run lint && npm test && opa test policies/` all pass locally and in CI. **The full suite runs before a task is called done.**
- No test is skipped, deleted or loosened to get to green. If a test encodes a wrong expectation, the fix is explained in the commit.
- Small commits with clear messages. One task is one branch/PR. Nothing is pushed or deployed without your OK.
- A new dependency is flagged in the task (🔌) and asked about before it's added. A public API or data-format change is flagged (⚠️) and asked about before it's merged.
- Docs and README claims touched by the task are corrected in the same PR.

---

## 3. Phase 0 — Foundation

| ID | Task | Acceptance criteria |
|---|---|---|
| **F1** | Fix boolean env parsing (`z.coerce.boolean` treats `"false"` as true) | A `envBool` helper accepts `true/false/1/0/yes/no` (case-insensitive) and rejects anything else with a config error. Unit tests cover each value, including `"false"` → false. It is applied to all boolean config keys (`src/core/config.ts:43,48,60,95,96`). |
| ~~**F2**~~ ✅ | Make the existing test suite green | All 212 tests pass. Each of the 28 failures is fixed either in code (real bug) or in the test (wrong expectation, with the reason in the commit message). Nothing is skipped. |
| ~~**F3**~~ ✅ | `tsc --noEmit` clean | 0 errors, including the Temporal `WorkflowClient` misuse (`engine.ts:158`, `schedules.ts:17`) and `@anthropic-ai/sdk` content-block typing. `strict` stays false for now; a follow-up ticket per directory turns it on. |
| ~~**F4**~~ ✅ | Lint config + CI pipeline | *Already merged:* `opa fmt` + `opa test` on `aegis.rego` in `automation-guards.yml`, a supply-chain workflow (SBOM, advisory `npm audit`) and Dependabot. *Remaining:* ESLint config committed and `npm run lint` passes. The new `.github/workflows/ci.yml` runs on every PR: `npm ci`, typecheck, lint, test with coverage, `opa fmt --fail` + `opa check` + `opa test` over **all** Rego (including `aegis.rego`). The README CI claim is corrected. |
| ~~**F5**~~ ✅ | Canonical hashing (RFC 8785 JCS) | *Already merged:* a recursive sorted-key `canonicalize()` fixes the dropped-nested-fields bug. *Remaining:* bring it to full RFC 8785 behavior (number serialization, string escaping, rejecting `undefined`/functions/non-finite numbers instead of silently dropping them). `canonicalize()` is implemented in-house (no dependency) and passes the RFC 8785 test vectors (key ordering, number serialization, Unicode). `hashObject`/`signObject`/`verifyObjectSignature` use it. A regression test shows nested-field changes alter the hash (`{a:1,data:{secret:"x"}}` ≠ `{a:1,data:{secret:"y"}}`). Changes the hash values of existing data (D4). |
| **F6** | Key management (Ed25519 + KEK) | A `keystore` module generates and loads Ed25519 signing keys (PKCS#8, encrypted at rest with a KEK from env/file) and assigns a stable `key_id` (SHA-256 of the SPKI). In `production` the app **refuses to start** without persisted signing and encryption keys, with no random per-process fallback. Key rotation keeps old public keys for verification. Tests cover restart persistence, a wrong KEK failing, and rotation. |
| **F7** ⚠️ | Fail-closed policy decision point on the main path | **Remove `new Function`.** The gateway calls OPA (sidecar, `POST /v1/data/aegis/...`) through one `PolicyDecisionPoint` interface, ported from `src/governance/policy/PolicyEngine.ts`. **Default deny.** OPA unreachable, timed out, erroring or returning a malformed result → DENY, with the reason recorded. Tests cover each failure mode using a fake OPA server. The legacy rule DSL is either removed or compiled into data for Rego. |
| **F8** | Rewrite `aegis.rego` as conflict-free Rego v1 | *Already merged:* priority-ordered candidates remove `eval_conflict_error`, with 8 `opa test` cases. Rule coverage is **43%** (`opa test --coverage`), and the industry packs have no tests. *Remaining:* reach 100% rule coverage across all Rego and add the `policy_id`/`rule_id` output. The decision is computed from a prioritized set of partial rules (deny > await_approval > allow > default deny), so it never raises `eval_conflict_error`. An `opa test` suite covers every rule plus the reproduced admin+read case, with 100% rule coverage via `opa test --coverage`. Every decision returns `policy_id` and `rule_id`, which WS2 maps to controls. |
| **F9** ⚠️ | Authentication and authorization on the main API | JWT bearer auth using the existing `jsonwebtoken` dependency (HS256 for dev; RS256/EdDSA with a configured issuer and audience for prod). Roles are `operator`, `approver`, `assessor` (read-only evidence), `admin`. Every route except `/health` requires auth. The approver identity comes from the token, never the body, and **approver ≠ requester** is enforced. The app refuses to start in production with the default JWT secret. CORS is restricted to configured origins. Tests: 401/403 matrix per route, self-approval rejected. |
| **F10** | Close the injection and SSRF holes | `/build` is behind a feature flag that is off by default and uses `execFile` with argument arrays and path-traversal checks. The `?url=` SSRF on the Ollama routes is removed (only configured URLs are used). Executor `http`/`webhook` handlers enforce an egress allowlist, **on by default**, and block link-local and metadata IPs. Tests cover traversal, metadata IP and non-allowlisted host. |
| **F11** | Contain the Python control plane (per D1) | Non-PKI services are removed from the default `docker-compose.yml` and marked deprecated in `controlplane/README.md`. Until they're deleted, the two critical holes get one-line hard fixes: the `os.getenv` secret resolver is disabled, and anonymous `register_agent` is refused. Deleting the deprecated service code is a separate PR that needs your OK. |
| **F12** | Pull the offline switch forward (= WS5 G1, see §7) | See G1. Landing it early stops new outbound calls from creeping in during WS1–WS4. |
| **F14** | FIPS-validated cryptography (improvement 195) | **Why:** NIST SP 800-171 §3.13.11 requires FIPS-validated cryptography to protect the confidentiality of CUI, and assessors check it. **Tasks:** (1) Investigate and record which OpenSSL FIPS provider build Node can load, and whether **Ed25519** is an approved algorithm in that validated module. If it isn't, the evidence signer gets an **ECDSA P-256** mode (also Node built-in) as the FIPS profile, and D2's Ed25519 stays the non-FIPS default. (2) Add `AEGIS_FIPS_MODE=true`. At startup it asserts `crypto.getFips() === 1` and refuses non-approved algorithms (no MD5/SHA-1, no Ed25519 if not approved). The keystore and signer select algorithms by profile. (3) The image build for the FIPS profile uses the validated provider. **Acceptance:** tests cover both profiles (sign/verify, startup refusal when FIPS is requested but unavailable). The doc names the module and its CMVP certificate from the official listing, not from memory. No "FIPS compliant" claim is made unless the module is validated. |
| **F15** | Real input DLP in the executor (AUDIT §5 item 20) | `sanitizeInputs` redacts through `DLPFilter` instead of only logging. Redaction applies to what is written to audit and logs; whether tools receive the original or the redacted value is decided per field by DLP policy (`always_redact_fields` never reaches a tool). Shadow mode records findings without changing values. Tests: a parameter holding an SSN or API key is redacted in the audit row, and shadow mode leaves it intact but records the finding. |
| **F16** | Provider-agnostic intent parsing with a reachable fallback (AUDIT corrections 3–4) | Intent parsing uses the client for `config.llmProvider` through the existing provider layer, not a hard-coded Anthropic client. Failure handling is made explicit: **open question for you**: on LLM failure, either (a) fall back to the heuristic parser and force `approvalRequired: true` with confidence ≤ 0.5, or (b) fail the request with a clear error. Either way the dead `catch` path is removed. Tests: provider selection per `LLM_PROVIDER` (mocked), and the chosen failure behaviour. |
| **F17** | Planner validators fail closed before they are wired in (AUDIT §5 item 19) | Gate: do this before any request path calls `CompensationFeasibilityValidator` or `BlastRadiusAnalyzer`. Non-strict mode no longer marks a semantic mismatch feasible; pair matching is by verb, not substring; `delete`/`remove` get inverse entries; an unidentified target defaults to the configured (not lowest) tiers; sample resources move to test fixtures. Tests for each. |
| **F13** | Docs honesty pass | The README and `docs/` claims the audit flagged are corrected: "digital signatures", "FAIL-CLOSED", "7 frameworks", OWASP 2023 numbering, "Build PASSING", missing `LICENSE`. A license file is added only once you confirm the license. |

Order: ~~F1~~ → ~~F2~~ → ~~F3~~ → ~~F4~~ → ~~F5~~ → ~~F14~~ → ~~F6~~ → ~~F8~~ → ~~F7~~ → ~~F9~~ → ~~F10~~ → ~~F15~~ → ~~F16~~ → ~~F11~~ → ~~F12~~ → ~~F13~~. F17 is gated on the planner validators being wired into a request path.

---

## 4. WS2 — Framework mappings (control catalog)

**Design.** Catalog data lives in `compliance/catalog/` and is versioned with the code:

```
compliance/catalog/
  schema/framework.schema.json   # one schema for all frameworks
  schema/mapping.schema.json
  frameworks/nist-800-171-r2.json      # CMMC L2 basis
  frameworks/nist-ai-rmf-1.0.json
  frameworks/owasp-llm-top10-2025.json
  mappings/aegis-policies.json   # policy_id/rule_id → control IDs + coverage
```

Mappings state honest coverage (D5 default): `implements` (AEGIS enforces it), `supports` (AEGIS produces evidence toward it), and `partial`, each with a written rationale. The catalog **never claims a control is "met"**; that judgement belongs to the assessor.

| ID | Task | Acceptance criteria |
|---|---|---|
| ~~**M1**~~ ✅ | Catalog schemas + loader + CI validation | JSON Schemas for framework and mapping files. Loader at `src/compliance/catalog.ts` with typed accessors (`getControl(fw,id)`, `controlsFor(policyId, ruleId)`). Loaded once and frozen. CI fails on schema violations, duplicate IDs or dangling references. 🔌 `yaml` parser (alternative: JSON-only files, no dependency). |
| ~~**M2**~~ ✅ | NIST SP 800-171 Rev 2 catalog | All 110 security requirements across 14 families, each with its 800-171 ID (`3.1.1`), CMMC L2 practice ID (`AC.L2-3.1.1`), title and family. A test asserts the count is 110 and that every family's count matches the publication. Source and version are recorded in the file header. Text is the official requirement title only, with no paraphrased obligations. |
| ~~**M3**~~ ✅ | NIST AI RMF 1.0 catalog | Functions GOVERN, MAP, MEASURE, MANAGE with categories and subcategories using canonical IDs (`GOVERN 1.1`, `MAP 2.3` …). A test asserts the subcategory counts per function match AI RMF 1.0. |
| ~~**M4**~~ ✅ | OWASP Top 10 for LLM Applications 2025 catalog | LLM01–LLM10 (2025 titles). A test asserts the 2025 numbering, e.g. LLM06 = Excessive Agency and LLM07 = System Prompt Leakage, so 2023 numbering can't regress. |
| ~~**M5**~~ ✅ | AEGIS policy → control mappings | Every `policy_id`/`rule_id` emitted by the F8 Rego has a mapping entry with coverage and rationale. CI checks that every mapped `rule_id` exists in Rego (`opa inspect`/parse) and every control ID exists in the catalog. A generated **gap report** (`npm run catalog:gaps`) lists unmapped controls per framework. |
| ~~**M7**~~ ✅ (source pending verification) | OWASP Top 10 for Agentic Applications catalog (improvement 196) | ASI01–ASI10, with titles and IDs taken from the published OWASP GenAI Security Project document and its version and date recorded in the header. A test asserts there are 10 entries with unique IDs. WS4 controls (A1–A9) map to it via M5. |
| ~~**M6**~~ ✅ | Replace the hardcoded catalogs | `src/compliance/mappings.ts` and `src/gateway/policy-compliance-mapper.ts` become catalog-backed. Substring auto-mapping is deleted. Existing SOC 2 entries either migrate to data with corrected IDs (the CC7.3/CC8.1 error fixed) or are dropped, and FedRAMP claims are removed. `GET /compliance/controls?framework=` and `GET /compliance/gaps?framework=` are served from the catalog. API tests are included. |

---

## 5. WS1 — Compliance evidence engine

**Design.**
- **Evidence record:** `{seq, record_id, tenant, type, occurred_at, actor{sub, spiffe_id?}, subject, control_refs[{framework, control_id, coverage}], payload_digest, payload (redacted), source{kind: opa|temporal|tool_call|model_admission, ref}, prev_hash, record_hash, sig{alg: Ed25519, key_id, value}}`.
- **Hashing:** `record_hash = SHA-256(JCS(record minus record_hash, sig))`. `prev_hash` links to the previous record. `seq` is a gap-free integer per chain, so ordering never depends on timestamps.
- **Append-only:** SQLite triggers `RAISE(ABORT)` on UPDATE/DELETE. Writes go through one serialized appender, so the chain can't fork.
- **Truncation:** detected by **signed checkpoints** `{seq, head_hash, count, ts}`, emitted every N records or T seconds and at export time.
- **Exports:** a package is a self-contained directory or file (records, checkpoints, public keys, manifest with per-file SHA-256, a signed manifest) plus an offline verifier.

| ID | Task | Acceptance criteria |
|---|---|---|
| **E1** | Evidence store + appender | Table with migrations and append-only triggers (test: UPDATE/DELETE fail). A serialized appender assigns `seq`, `prev_hash`, `record_hash` and `sig`. A concurrency test with 1,000 parallel appends produces one linear chain with no gaps. Payloads pass through the existing DLP redaction before storage, and the digest of the unredacted payload is kept. |
| **E2** | Verifier library + offline CLI | `verifyChain()` recomputes every hash and signature and checks seq continuity and checkpoints. Tests **detect**: field edit, signature swap, reorder, deletion mid-chain, head truncation, tail truncation (against a checkpoint), wrong key. `aegis-evidence verify <package>` runs with **no network and no AEGIS server**, using only Node built-ins. The verifier is also shipped as a single file inside each package. The old `/audit/verify` is replaced. |
| **E3** | OPA decision → evidence | Every PDP decision on the main path (F7) writes a record with: input digest, redacted input, decision, `policy_id/rule_id`, OPA bundle revision, latency, and `control_refs` resolved from the M5 mappings. Integration test: real OPA binary in CI, decision → record → verify passes. Denials caused by PDP failure are also evidence. |
| **E4** 🔌 | Temporal workflow history → evidence | On workflow close (completed, failed, cancelled, timed out) an activity fetches the full history, stores its digest, and writes a summary record (start, approvals with approver identity, activities, compensation, outcome). Records are linked by `workflow_id`/`run_id`, plus a Temporal search attribute holding the evidence chain position. Test uses `@temporalio/testing` time-skipping env. 🔌 `@temporalio/testing`. |
| **E5** | JSON evidence package export | `POST /evidence/packages {framework, from, to}` (assessor role) and a CLI equivalent. The package holds manifest, records, checkpoints, public keys, a per-control index (control → record IDs and coverage, plus the M5 gap list) and the verifier. Re-exporting the same range yields byte-identical output (deterministic). The E2 verifier passes on the export. Tampering with any file in the package is detected. |
| **E6** 🔌 | PDF evidence report | A PDF generated *from the JSON package* (never from live DB state) with: cover page (scope, period, framework, key fingerprints, package manifest hash), chain verification result, per-control sections (coverage, rationale, record counts, sample records), gap list, and verification instructions. Fixed metadata (no wall-clock timestamps) gives a deterministic hash. Test: generate, parse back, assert sections and manifest hash. 🔌 PDF library, e.g. `pdfkit` (pure JS, no network). |
| **E7** | Retire legacy ledgers | `AuditLedger` writes route to the evidence store. `src/governance/audit/AuditService.ts` and the unused `QueryableAuditIndex` are removed. The SOC 2 reporter is either rebuilt on evidence records or removed (no static "evidence" strings). Merging `src/governance` into the main app (D1) completes here: the server is deleted and any remaining services (budget, approval) are ported or dropped. Behavior is covered by tests. |
| **E9** | Policy shadow mode + impact replay (improvements 37, 40) | A new OPA bundle can be loaded in **shadow** next to the enforcing one. Both are evaluated, only the enforcing result is applied, and diffs are recorded as evidence. `aegis policy replay --bundle <new> --since 24h` re-evaluates recorded decision inputs from the evidence store against a candidate bundle and reports changed decisions per rule. Tests use seeded decisions with a bundle that flips a known subset, and the report must list exactly that subset. Raw inputs are stored only in redacted form, so replay works on redacted inputs; any rule that depends on redacted fields is flagged as "not replayable". |
| **E8** | Evidence API | `GET /evidence` (filters: control, type, time, workflow), `GET /evidence/:id`, `GET /evidence/verify`, package routes. Only the `assessor` and `admin` roles can read. Pagination is by `seq`. API tests are included. |

---

## 6. WS4 — Agent/MCP governance

**Design.** There is one **tool-call gateway** that every tool invocation must pass through, whether it comes from executor handlers or MCP. The pipeline is:

1. Resolve the caller's identity.
2. Ask OPA `aegis.tools.<tool_id>`.
3. If the decision is `await_approval`, run a Temporal approval step.
4. Mint a scoped, short-lived Vault credential.
5. Invoke the tool.
6. Revoke the credential.
7. Write an evidence record.

No handler can be called outside the gateway, and a test enforces that.

| ID | Task | Acceptance criteria |
|---|---|---|
| **A1** | Tool-call gateway (choke point) | All executor handlers are registered only through the gateway. An architecture test (import graph) fails if a handler is invoked directly. Every call, whether allowed, denied or errored, produces an evidence record with tool ID, caller, args digest + redacted args, decision, result digest, duration and control refs (OWASP LLM06 etc. via M5). |
| **A2** | Per-tool Rego + data-driven tool registry | A tool registry (YAML/JSON) holds `tool_id`, risk tier, required scopes, argument constraints (JSON Schema) and max credential TTL. There is one Rego package per tool family, and a generic package enforces registry constraints. `opa test` covers allow, deny and await_approval per tool. Unknown tool → deny. |
| **A3** 🔌 | MCP gateway | AEGIS acts as an MCP proxy. It connects to upstream MCP servers (stdio and streamable HTTP) and exposes them to agents. `tools/list` is filtered by policy, and `tools/call` goes through A1. Upstream servers are pinned by config (command/URL plus an expected tool-schema hash). If the schema changes (tool-definition drift), the server is quarantined until re-approved. The Zapier pseudo-MCP is removed. Tests use an in-repo fake MCP server and cover deny, approval, drift quarantine and evidence. 🔌 `@modelcontextprotocol/sdk`. |
| **A4** | Short-lived scoped credentials from Vault | Vault client using built-in `fetch` (no dependency). Auth is JWT/OIDC or AppRole now, with SPIFFE/cert auth added in WS3. A per-call lease comes from a dynamic secrets engine (database / AWS / KV-with-TTL as fallback), scoped per the A2 registry entry, with TTL ≤ the tool maximum. The lease is revoked immediately after the call. Credentials never reach logs or evidence; only `lease_id` digests do. CI integration tests run a Vault **dev-mode container used only in tests** and cover issue, use, revoke, TTL expiry and Vault-down → deny. The TS mock `generateCredentialValue` is removed. |
| **A5** | Temporal human-approval step | When OPA returns `await_approval` for a step, the workflow raises an approval request and waits on a signal carrying the **verified approver identity**. It enforces approver ≠ requester and the quorum and approver roles from policy. Timeout → deny. Every request and decision becomes evidence. Tests (time-skipping): approve, reject, timeout, self-approval rejected, quorum of 2. The current identity-blind signal handler is replaced. |
| **A6** | Temporal required for high-risk actions | Steps that need approval are refused when Temporal is disabled (no in-process approval bypass). The silent `{mock:true}` success fallback in activities is removed; a missing executor fails the activity. The worker runs as a documented separate process. Tests are included. |
| **A8** | Agent kill switch (improvement 26) | `POST /agents/:id/suspend` and a global emergency stop (admin role, 2-person rule configurable). Suspension is pushed to OPA as data, so every tool call from a suspended agent or identity is denied within one bundle/data refresh. In-flight Temporal workflows get a cancel signal that runs compensation. Automatic triggers come from policy: cost threshold exceeded, or N denials in a window. Suspend, resume and every blocked call are evidence. Tests cover a manual stop, an automatic trigger, in-flight cancel with compensation, and resume. |
| **A9** | Intent re-verification before execution (improvement 250) | The existing `src/security/intent-alignment.ts` check becomes a **mandatory, fail-closed gate** between plan approval and execution, enforced in the workflow rather than by convention. Misalignment above the threshold → the step is blocked and goes to human approval (A5). The check result is evidence. Tests cover an aligned plan (passes), a goal-hijacked plan (blocked) and a checker error (blocked). Detection quality is measured in B2, not assumed. |
| **A7** | Approvals API + minimal UI | `GET /approvals?status=pending` (approver role), `POST /approvals/:id/decision`, which signals the workflow. The dashboard approval panel is wired to it. API tests cover the auth matrix. |

---

## 7. WS5 — Air-gapped deployment

| ID | Task | Acceptance criteria |
|---|---|---|
| **G1** | Offline mode + egress guard (pulled into Phase 0 as F12) | `AEGIS_OFFLINE=true` disables cloud-attestor metadata probes, SaaS LLM providers (only Ollama or a configured internal endpoint is allowed), channels, external OTLP and Google Fonts. At startup, any configured URL outside `AEGIS_ALLOWED_HOSTS` fails config validation. A test harness wraps `net.connect`/`tls.connect`/`fetch` and fails any test that opens a non-allowlisted connection. The **full suite runs in offline mode in CI** with zero outbound connections, and an e2e run in a container with `--network none` serves a full intent → evidence flow using a stub local LLM. |
| **G2** | Self-hosted frontend assets + strict CSP | Fonts and icons are vendored (done in F12). The CSP has no external origins, and `'unsafe-inline'` scripts are removed. A test asserts the CSP header. |
| **G3** 🔌 | Hardened images | Multi-stage, minimal or distroless base, non-root UID, read-only root filesystem compatible, no shell in the runtime image where feasible. Base images are pinned by digest. An SBOM is generated per image in CI (🔌 `syft`, CI-only). The image runs under `--read-only --cap-drop ALL --security-opt no-new-privileges`, which CI verifies. |
| **G4** 🔌 | Helm chart | Chart covers the app, worker, OPA sidecar (with a bundle from a ConfigMap or OCI) and external Temporal/Vault endpoints. Defaults: `runAsNonRoot`, `readOnlyRootFilesystem`, `allowPrivilegeEscalation: false`, drop ALL capabilities, seccomp `RuntimeDefault`, resource requests and limits, PDB, **default-deny NetworkPolicies** with explicit allows (DNS included), no secrets in values (external secret references only), and images by digest. CI runs `helm lint` + `helm template` + `kubeconform`, plus a policy test asserting the securityContext fields on every pod. 🔌 helm and kubeconform (CI-only). The old `deploy/kubernetes` manifest is replaced. |
| **G5** | Offline install bundle | `scripts/bundle.sh` produces one tarball with image archives, chart, OPA bundle, catalog, verifier CLI and `SHA256SUMS`, signed with Ed25519 (F6 key). `scripts/install-offline.sh` verifies the signature and checksums, pushes images to a private registry and runs `helm install`. Tested in CI with kind (or an equivalent in-repo test cluster) running with egress blocked. |
| **G6** | IL5 hardening checklist | `docs/deploy/IL5-HARDENING.md` maps each chart, image and app setting to the relevant DISA Kubernetes STIG / Container Hardening guidance and the relevant DoD Cloud Computing SRG IL5 considerations. Each row is marked *enforced by default*, *configurable*, or *customer responsibility*. Item IDs are cited from the source documents at writing time, not invented. It explicitly states that the checklist is a readiness aid and does not constitute an IL5 authorization. |

---

## 8. WS3 — Model & data provenance

| ID | Task | Acceptance criteria |
|---|---|---|
| **P1** | AI-BOM format | Adopt **CycloneDX 1.6 ML-BOM** (model card, datasets, components) rather than invent a format. The schema is vendored and validated with the existing `jsonschema` dependency. AEGIS-specific fields go in namespaced properties. Tests cover valid and invalid BOMs. |
| **P2** | Model registration + signing | `aegis model register <path> --datasets … --deps …` streams the weights through SHA-256 (all files), records dataset lineage (URI + digest + license), dependencies and the training/serving SPIFFE IDs, emits the AI-BOM, and signs it Ed25519 (detached, with `key_id`). The registry is stored in the DB, and registration is an evidence record. Tests use a fixture model directory. |
| **P3** | Model admission policy (OPA) | A new Rego package `aegis.models.admit` denies when the BOM is unsigned, the signature is invalid, the signer isn't trusted, the artifact hash doesn't match what is actually loaded, required dataset lineage is missing for the declared risk tier, or the serving workload's SPIFFE ID isn't bound in the BOM. It is enforced at model selection: for Ollama, the served digest from `/api/show` is compared with the BOM; an unregistered model is denied. `opa test` coverage plus an integration test with a tampered model → denied + evidence. |
| **P4** | Real SPIFFE identity (replace stubs) | Default approach, no dependency: SVIDs delivered as files by the SPIRE agent via `spiffe-helper` sidecar. AEGIS loads the X.509-SVID and bundle and verifies the chain, expiry and SPIFFE ID SAN with `crypto.X509Certificate`. **Every `return true` verifier is removed**: JWT-SVID, node attestation, federation and delegation (constant-time compare). Missing identity → fail closed in production. The SPIRE agent DaemonSet goes in the Helm chart (optional subchart). Tests use generated test CAs. 🔌 `@grpc/grpc-js` only if you prefer direct Workload API calls. |
| **P5** | Provenance evidence + mappings | Registration, admission allow/deny and identity verification produce evidence records, and M5 mappings are added (e.g. OWASP LLM03 Supply Chain, LLM04 Data & Model Poisoning, plus the relevant 800-171 configuration-management and AI RMF MAP/MANAGE subcategories, chosen from the catalog with a rationale). Included in the E5/E6 packages. |

---

## 9. Phase 3 — Benchmarks (harnesses built alongside, results in `BENCHMARKS.md`)

All numbers are **measured, never estimated**. Each result records commit SHA, hardware (CPU model, cores, RAM), OS, Node and OPA versions, concurrency and duration. Raw JSON results are committed next to the markdown.

| ID | Task | Acceptance criteria |
|---|---|---|
| **B1** | Policy decision latency under load | No dependency: Node `http` load generator + `perf_hooks.createHistogram`. Measures p50/p95/p99 and max for (a) the OPA sidecar decision alone and (b) the full PDP path including evidence write, at several concurrency levels, after a warm-up. `npm run bench:policy` emits JSON. Runs are repeatable: 3 runs are reported, with variance. |
| **B2** | OWASP LLM Top 10 (2025) coverage suite | A versioned corpus of test cases per category, each with expected outcome, run against the real gateway (stub LLM for determinism). The report gives pass/fail per case. Categories AEGIS doesn't address are reported as **"not covered"**, never omitted or marked passing. Results are also tagged with OWASP Agentic (M7) IDs where applicable. Includes known bypasses from the audit (e.g. "ignore *the* previous instructions", zero-width characters), so the first published run is honest and will show failures. |
| **B3** | Evidence package generation time | Seeds N records (e.g. 1k / 10k / 100k across OPA, Temporal and tool-call types) and measures wall time for JSON package, PDF and offline verification separately. `npm run bench:evidence`. |
| **B4** | `BENCHMARKS.md` generator | `npm run bench:report` renders markdown from the JSON results, including environment metadata and the date. No hand-edited numbers. |

---

## 10. Open decisions (defaults assumed above)

- **D3 — Dependencies** (each asked individually when its task starts):
  - `yaml` (M1)
  - `@temporalio/testing` (E4/A5)
  - a PDF library such as `pdfkit` (E6)
  - `@modelcontextprotocol/sdk` (A3)
  - CI-only tools: `helm`, `kubeconform`, `syft` (G3/G4)
  - Possibly `@grpc/grpc-js` (P4, only if the file-based SVID approach is rejected)
- **D4 — Breaking changes:** F5 changes stored hash values and F7/F9 change API behavior (auth required, default deny). Default assumption: pre-1.0 data is **not migrated**; old `audit_events` stay readable but are marked "legacy, unverifiable".
- **D5 — Catalog semantics:** default is `implements` / `supports` / `partial` with a rationale, and the catalog never claims "met".
- **D6 — Scope cut:** default is that Telegram/WhatsApp/Slack channels, the `/build` Docker builder and the setup wizard are behind flags that are off by default and excluded from the IL5 profile. Nothing is deleted without asking.

---

## 11. Immediate next step

F1–F5 are done and `roadmap-improvements` is merged: 403/403 tests pass (from 212 tests with 28 failing, 35.3% line coverage), `tsc --noEmit` reports 0 errors (from 31), `npm run lint` reports 0 errors (82 `no-explicit-any` warnings), and `opa test` passes 8/8 (Rego coverage 37.3% across all Rego). `.github/workflows/ci.yml` gates every pull request. F3 found two runtime bugs behind type errors (`processRequest` crashed on every intent; the Temporal client could not start workflows or create schedules), and F4 found a token-refresh privilege escalation (every refresh returned `operator` with `['*']`), all fixed with tests. F5 replaced hashing canonicalization with RFC 8785 (`canonicalJson`, tested against the RFC's own vectors). One deliberate difference from the F5 text: an object member set to `undefined` is omitted as absent rather than rejected, because optional fields are routinely `undefined`; `undefined` anywhere else still throws. F14 is done (see `docs/compliance/FIPS.md`): OpenSSL FIPS Provider 3.5.9, CMVP #5586 (FIPS 140-3, active), lists Ed25519 as approved, so both `ed25519` and `ecdsa-p256` are valid FIPS profiles; #4985 (3.1.2) does not approve Ed25519, which is why `ecdsa-p256` exists. `AEGIS_FIPS_MODE=true` refuses to start unless the known-answer tests pass, because `setFips(true)` succeeds even with no provider. Policy cache keys moved from MD5 to SHA-256. 409 tests pass, 2 skip without a provider (8/8 FIPS tests pass with one), and the new `fips` CI job builds the provider and fails if those tests skip. Left for later: the signer still uses the existing key setup, and F6's keystore picks the algorithm with `generateSigningKeyPair(profile)`; the repo has no Dockerfile, so the FIPS image build moves to WS5 (air-gapped bundle, Helm). F6 is done: `src/core/keystore.ts` holds the signing key (Ed25519 or ECDSA P-256) and the AES-256 data key, wrapped with AES-256-GCM under a KEK from `AEGIS_KEK`/`AEGIS_KEK_FILE`; `key_id` is the SHA-256 of the SPKI; rotation keeps retired public keys and deletes their private keys. Two decisions the user made on 2026-12-19: F6 also switched `sign`/`signObject`/`verify*` from HMAC to asymmetric signatures (`v1:<key_id>:<base64url>`, so pre-F6 signatures are unverifiable per D4), and the keystore holds the data key, replacing `SECRETS_ENCRYPTION_KEY` (and `SIGNING_KEY`). Production refuses to start without a KEK and an existing keystore (`npm run cli -- keys init`); `keys rotate [--algorithm]` and `keys list` manage it. F6 also fixed the logger, which wrote Errors logged as `{ error }` as just their name, so startup failures did not say why. 429 tests pass (2 skip without a FIPS provider), and the server was run in production mode for each refusal case and in FIPS mode with a keystore for each algorithm. F8 is done: every `aegis.authz` decision carries `policy_id` and `rule_id` (`default-deny` when nothing matched). The industry packs return `policy_id` plus a sorted `rule_ids` list, because several rules of the deciding tier can apply at once. Rego tests went from 8 to 74, with 100% rule coverage on all four policies, and CI now fails below 100%. F8 found and fixed fail-open paths in the industry packs. A missing `approvals` field skipped the approval rules, so a high-risk 200,000 USD payment was allowed. Missing required fields now deny (`not is_number(<undefined>)` never succeeds in OPA, so fields are read with `object.get`). F7 is done. Every policy decision now goes through one fail-closed decision point (`src/core/pdp.ts`): OPA unreachable, timed out, erroring, returning non-JSON, an undefined result or a result outside the decision contract each give DENY with rule `pdp-failure` and the failure recorded. The gateway decides intents with the new `aegis.gateway` policy, a port of its seven JS rules that gives the same outcome on 288 of 288 well-formed intents, plus explicit allow rules for the cases that were allowed only because nothing matched. `new Function` and the governance local fallback are removed. `aegis.authz` now requires a tool scope (`missing-tool-scope`) and returns redactions in the decision. The user's choices (2026-12-19): keep today's gateway outcomes, remove both legacy evaluators, fail closed everywhere with no dev bypass, enforce scopes now. Rego: 101 tests, 100% coverage. TS: 457 pass, plus 4 against the real opa binary, which CI's Node job installs. F9 is done. Every route except `GET /health` needs a bearer JWT, and each route is guarded by the role matrix the user accepted on 2026-12-19. A test checks every guard against that matrix and sends no token, a bad token, a forged token, no roles and each disallowed role to all 46 guarded routes (138 requests that must get 401 and 142 that must get 403). The approver comes from the token `sub`: an `approverId` in the body gives 400, and approving your own request gives 403 with an `APPROVAL_DENIED`/`self_approval_refused` audit record (admins included). Rejecting your own request is allowed. Production accepts only RS256/ES256 with `JWT_PUBLIC_KEY_FILE`, `JWT_ISSUER` and `JWT_AUDIENCE`, and refuses to start with HS256, so the default secret can never be used there. Deviation from the F9 text: EdDSA is not offered, because `jsonwebtoken` 9.0.3 cannot verify it; adding it would need a new dependency (D3). The user's choices (2026-12-19): verify-only with a dev `aegis token issue` command, the proposed matrix, and a token field in Settings, which is in the inline Settings → Advanced tab, kept in sessionStorage. `frontend/js/app.js` and `settings-panel.js` are not loaded by `index.html`. CORS headers go only to `CORS_ORIGINS`. F9 also found that `AuditLedger.record` had 24 placeholders for 25 columns, so every audit write threw; fixed, with the first test that calls it. TS: 490 pass, 2 skip (FIPS provider); Rego 101/101. F10 is done. The executor's `http` and `webhook` handlers now go through `src/executor/egress.ts`. The allowlist is on by default (`SANDBOX_ENFORCE_EGRESS_ALLOWLIST=true`, so an empty `SANDBOX_ALLOWED_DOMAINS` reaches nothing). Link-local and metadata addresses (169.254.0.0/16, fe80::/10, fd00:ec2::254, 100.100.100.200), unspecified, multicast and broadcast are refused even when allowlisted, including decimal, hex, octal and IPv4-mapped forms. Resolved addresses are checked inside the lookup the socket connects with, so DNS rebinding cannot slip past. Redirects are returned, not followed. It is built on `node:http`/`https` and `net.BlockList`, with no new dependency. The Ollama routes use only `OLLAMA_BASE_URL` and answer 400 to a `url`. The four `/build` routes answer 404 unless the `builder` feature flag is on. Each generated filename must resolve inside the build directory, and docker and kubectl run through `execFile`, so nothing in `src` runs a shell. A `POST /build` whose stub LLM returns `../../` and absolute paths writes nothing outside, and that test fails without the fix. Found, not fixed (admin-only, outside F10's text; needs the user's call): `POST /settings/test-llm` takes `ollamaUrl`/`geminiUrl` from the body, and `POST /cloud/test` takes a Docker host/port to fetch and a `kubeconfig` path to use. Both are server-side requests to caller-chosen targets. TS: 553 pass, 2 skip; Rego 101/101. F15 is done. Step parameters go through `DLPFilter` (`src/executor/input-dlp.ts`). The user's choices (2026-12-20): tools get the redacted value unless the field is in `DLP_TOOL_ORIGINAL_FIELDS`, and always-redact fields never pass. The redacted parameters and findings go to `step_executions.inputs`, which used to be always `'{}'`, and to a new `step_completed`/`step_failed` audit event whose inputs hash covers that record. A credential pattern fails the step before the tool runs. `DLP_SHADOW_MODE` only records findings. Findings carry pattern, path and action, never the value. F15 also fixed `DLPFilter` leaving blocked matches unredacted in its output. Left for later: the Temporal worker path (`src/workflow/temporal/activities.ts`) writes no `step_executions` rows or step audit events, so steps run there are recorded nowhere (E1 should cover both engines). A failed step audit write is logged, not fatal, until E1's appender. In shadow mode the raw values are stored, as the F15 text requires. TS: 564 pass, 2 skip; Rego 101/101. F16 is done. Intent parsing and, at the user's request (2026-12-20), the planner go through `getLLMProvider()` for `LLM_PROVIDER` with the routed model; providers gained a per-call `model` override. The user chose fail-closed with an opt-in fallback. When the model fails or replies unusably, `POST /intents` answers 503 `intent_parser_unavailable` and stores nothing. `INTENT_HEURISTIC_FALLBACK=true` parses with keywords instead and always requires approval, even when policy allows: the gateway no longer lets an ALLOW clear approval on a heuristic intent. The dead `catch` is gone. Measured on the running app with OPA up and Ollama unreachable: 503 by default; with the fallback, "purge all buckets" came back `unknown`/`low` but `approvalRequired: true` and `pending`. Left: `src/gateway/confidence-aware-parser.ts` still builds its own Anthropic client, but nothing imports it, so `@anthropic-ai/sdk` stays a dependency only for it. Removing that file needs the user's OK (D6). TS: 582 pass, 2 skip; Rego 101/101. F11 is done. Five of the six Python services could not start: their models name a column attribute `metadata`, which SQLAlchemy reserves. Only the automation service ran, so its secret hole was live. The anonymous-registration hole was latent, because the identity service failed on import. The user's choices (2026-12-20): make the identity service start, since D1 keeps it for Vault PKI; require `agents:register` with a permission subset and a bootstrap CLI; use a compose profile; add a Python CI job. Making it start also needed a column type (`key_rotation_count`) and an id assigned before INSERT; the DID and Vault/SPIRE identity were built from `None`. `POST /agents` now needs a token with `agents:register` (401 without a token, 403 without the permission), and a registrar can grant only permissions it holds. `python -m controlplane.identity_service.issue_token` mints the first token and is refused in production. Starting the service exposed anonymous key rotation and revocation, so they got the same guard: `agents:rotate` and `agents:revoke`. Self-rotation is not allowed, because the middleware takes an agent id from an unverified `X-SPIFFE-ID` header. JWTs are refused when `AEGIS_AUTH__JWT_SECRET` is empty, since an empty HMAC key let anyone sign. Auth errors raised in the middleware now return 401; before, they reached the generic handler as a 500. The automation service's `_resolve_secret` no longer reads environment variables; authenticated connectors fail instead. `docker compose up` starts postgres, vault and the identity service; the rest need `--profile deprecated`, and nothing was deleted. Measured: against Postgres 16 over HTTP, anonymous 401, forged 401, SPIFFE header 403, granting unheld `approvals:decide` 403, subset 201 with `did:aegis:<id>` and `registered_by` set, a new agent registering 403, anonymous revoke 401, revoke without permission 403, revoke with `agents:revoke` 200; rows `reporter|REVOKED|bootstrap-admin|sec-admin`. Compose was checked with `docker compose config` only (no Docker daemon here). Python: 24 unittest tests. On the pre-F11 tree, the 16 identity tests cannot load, because the service fails on import, and 5 of the other 8 fail. Left (needs the user's call): the identity read routes (`GET /agents`, `/{id}`, `/did`, `/verify`, `/search`) are still unauthenticated. `X-SPIFFE-ID` and `X-Client-Cert` are trusted without verification; such identities carry no permissions, so they pass no guard, but they should come only from a verifying sidecar. A revoked agent's JWT stays valid until it expires (stateless, 1 h default). Compose still runs Vault in dev mode with `vault:latest`. `Dockerfile.service` runs as root. Deleting the deprecated service code needs the user's OK. TS: 582 pass, 2 skip; Rego 101/101; Python 24/24. F12 is done (= WS5 G1). The user's choices (2026-12-20): serve fonts and icons locally from npm (3 new dependencies: `@fortawesome/fontawesome-free`, `@fontsource/inter`, `@fontsource/jetbrains-mono`; `npm audit` count unchanged at 86); a network guard in every test run rather than `AEGIS_OFFLINE=true` for the whole suite; an in-process e2e now, with the `--network none` container run moving to WS5 G3 with the images; and the allowlist enforced whenever offline mode or `AEGIS_ALLOWED_HOSTS` is set. `src/core/offline.ts` checks configured URLs at startup: OPA, the LLM base URLs (`OPENAI_BASE_URL` is now in config), OTLP, Zapier MCP, Temporal when enabled, and sandbox domains (a wildcard needs an equal or wider wildcard). Offline, it also refuses anthropic/openrouter, openai/gemini without a base URL, and `SANDBOX_ENFORCE_EGRESS_ALLOWLIST=false`. At the call site, every LLM provider request, channel, cloud provider, setup-wizard, Zapier, control-plane and approval-webhook fetch checks the host; channels are refused outright offline. Cloud metadata attestors are not registered or probed offline, and `POST /cloud/test` and `/channels/test` answer 403 `offline_mode`. The UI serves Inter, JetBrains Mono and Font Awesome under `/vendor`, and the CSP lists no external origin for styles or fonts. Every vitest run loads a guard over `net.Socket#connect`, `fetch` and `dns.lookup`: non-loopback targets fail the test even when the error is swallowed. The current suite makes no such connection. Measured: the real app offline in Chromium with all non-localhost requests aborted made 0 external requests, with Inter and Font Awesome loaded and 117 icons rendered; startup with `LLM_PROVIDER=anthropic` and an external OTLP endpoint exits 1 naming both. The e2e runs the real app (`AEGIS_OFFLINE=true`, guard preloaded, real OPA, stub Ollama): intent (OPA `allow-low-risk-read`) → plan → execution (an http step to a loopback service) → audit, with 0 guard violations. Found, not fixed (needs the user's call): **approval-required workflows never execute on the local engine.** `approveWorkflow` sets `pending`, but the approve route calls `startWorkflow` without `skipApproval`, so the first step with `approvalRequired` pauses the workflow again; approving again repeats this. Fixing it means deciding whether one workflow approval covers every step. This is why the e2e uses a low-risk read. Also: `GET /workflows/:id` always reports `approvalRequired: false`, because the `workflows` table has no such column. The frontend calls `/api/settings` (404; the API is under `/api/v1`). The unused legacy `src/providers/llm.ts` still calls fetch directly. G2's remaining part is removing `'unsafe-inline'` scripts. TS: 630 pass, 2 skip; Rego 101/101; Python 24/24. F13 is done. In the README:
- The OWASP rows use the 2025 IDs (LLM01, LLM02 and partly LLM05, LLM10, and LLM06 for approvals in place of the 2023 LLM09), marked as supporting rather than mitigating.
- "7 frameworks" is now the measured count: 12 sample controls across 6 frameworks, FedRAMP declared with none, ISO in 2013 numbering. `SOC2_CC7.3` is still labelled "Change Management", which is CC8.1; WS2 replaces the mapper.
- "FAIL-CLOSED" is scoped to the one gateway decision per intent, because the executor does not re-check per step and `src/core/runtime-guard` is not wired in. `aegis.authz` is decided only in the separate governance API.
- The diagrams no longer show the local fallback removed in F7.
- "Immutable" became append-only by API, since there are no database triggers.
- S3 Object Lock and the event store are marked as the deprecated control plane.
- The stale 184/212 test count is replaced.
- The MIT badge and the "See LICENSE" line are replaced with "no license chosen yet". No `LICENSE` file is added until the user picks one.

In `docs/`: "Build PASSING" is marked historical and unverified, the mapper's "16+ controls" is corrected, and the tamper sections of `docs/constraints/` say they are not yet met.

Found, not fixed (WS1 E1): **`verifyChain` does not detect tampering.** It checks only that each `previous_event_hash` matches the previous event's hash. That hash is `chainHash(previous_event_hash, signature)`, and signatures and content are never re-verified. Measured on a scratch ledger of 3 events: editing the middle event's `actor_id` and `action` in SQLite gave `valid: true`, and deleting the last event gave `valid: true` with `eventsChecked: 2`. TS: 630 pass, 2 skip; tsc 0; lint 0 errors; Rego 101/101 (100% coverage); Python 24/24. Next is **F17**, which is gated, then the workstreams.

WS2 M1 is done. The user's choices (2026-12-20):
- Catalog files are JSON with no new dependency. A small checker (`src/compliance/schema-check.ts`) reads the schema files themselves and refuses any keyword it does not implement, so the schemas stay the single source of truth.
- The OWASP LLM catalog uses the 2025 edition now. 2026 becomes a second catalog once it has a dated document: on 2026-12-20, genai.owasp.org listed a renumbered 2026 list with no status or date, and its download still pointed at the 2025 PDF.
- The license is decided later.

What M1 delivers:
- `compliance/catalog/schema/{framework,mapping}.schema.json`.
- `src/compliance/catalog.ts`: `loadCatalog(dir)`, the cached `getCatalog()`, and `getFramework`, `getControl` and `controlsFor(policyId, ruleId)`, which returns each control with its title. The result is deeply frozen.
- `npm run catalog:validate` (`aegis catalog validate [--dir]`), run in CI.
- Loading collects every problem and throws them together: schema violations with file and JSON path, an id that differs from the file name, duplicate framework, control, alias or `policy_id`/`rule_id` mapping (across files too), a control listed twice in one mapping, an unknown parent or a parent cycle, a mapping to an unknown framework or control, a coverage other than implements/supports/partial, a rationale under 20 characters, non-JSON files and invalid JSON.
- The repository catalog holds no frameworks yet (M2–M4) and an empty `aegis-policies` mapping set (M5).

Found, not fixed: `npm run db:migrate` points at `src/scripts/migrate.ts`, which does not exist.

TS: 648 pass, 2 skip; tsc 0; lint 0 errors; Rego 101/101; Python 24/24. WS2 M2 is done. `frameworks/nist-800-171-r2.json` is generated by `scripts/catalog/build_nist_800_171r2.py` (standard library only) from NIST's own Security Requirements Spreadsheet. The spreadsheet was downloaded from csrc.nist.gov on 2026-12-20, is dated March 31, 2022, has SHA-256 `7c7a3c17…09de3b`, and is committed under `compliance/catalog/sources/`. A test rebuilds the file byte for byte.

Contents:
- 14 family nodes and all 110 requirements: 31 basic and 79 derived, as NIST's file marks them.
- Measured per-family counts match the publication: AC 22, AT 3, AU 9, CM 9, IA 11, IR 3, MA 6, MP 9, PS 2, PE 6, RA 3, CA 4, SC 16, SI 7.
- Titles are NIST's requirement text, with whitespace collapsed.
- Each requirement has a `cmmc-l2` alias such as `AC.L2-3.1.1`, formed by CMMC's naming rule; this is recorded in the source notes, not copied from the CMMC guide.

The source spreadsheet spells one family "Incident response"; the generator compares family names without regard to case.

TS: 654 pass, 2 skip; tsc 0; lint 0 errors; Rego 101/101; Python 24/24. WS2 M3 is done. `frameworks/nist-ai-rmf-1.0.json` holds the 4 functions, 19 categories and 72 subcategories: GOVERN 19, MAP 18, MEASURE 22, MANAGE 13. Every category's subcategory count matches Tables 1-4 of NIST AI 100-1 (January 2023).

Source:
- `scripts/catalog/build_nist_ai_rmf_1_0.py` (standard library only) parses those tables from the text `pdftotext 24.02.0 -layout` extracted from the PDF.
- The PDF was downloaded from nvlpubs.nist.gov on 2026-12-20 (SHA-256 `7576edb5…4a89f1`). The extracted text is committed as `sources/NIST.AI.100-1.layout.txt`, and a test rebuilds the catalog from it byte for byte.
- Titles are the framework document's text. A hyphen at a line break is removed unless listed; all 51 removals were reviewed by hand, and "context-" is kept.

Cross-check against the AI RMF Playbook JSON (airc.nist.gov, not committed):
- The same 72 subcategory ids.
- 42 have identical text after normalizing punctuation. The other 30 are worded differently in the Playbook, e.g. GOVERN 1.3 "Processes and procedures…" vs the framework's "Processes, procedures, and practices…".
- The catalog follows the framework document and says so in its source notes.

TS: 660 pass, 2 skip; tsc 0; lint 0 errors; Rego 101/101; Python 24/24. WS2 M4 is done. `frameworks/owasp-llm-top10-2025.json` holds LLM01:2025 to LLM10:2025 with the 2025 titles.

Source:
- genai.owasp.org answered 403 to every automated request from this environment (curl and the fetch tool), so at the user's choice the source is OWASP's repository `OWASP/www-project-top-10-for-large-language-model-applications` (cloned read-only).
- The ids and titles are the entry headings in `2_0_vulns/`. Release tag `2024` is commit `015452a` of 2024-11-17, which is recorded as the publication date.
- The headings are unchanged at HEAD `99f4395` (2026-08-05), except that LLM04 gained its `:2025` suffix there.
- Only ids and titles are copied, because the content is CC BY-SA 4.0.

The tests check all ten ids and titles in order, the 2025 numbering (LLM06 Excessive Agency, LLM07 System Prompt Leakage, LLM02, LLM10) and the absence of every 2023 title.

**New fact for the user's 2025-vs-2026 choice:** that repository's README (2026-08-05) calls the "OWASP GenAI LLM Top 10 2026" the current release and the 2025 list archived, and names `GenAI-Security-Project/GenAI-LLM-Top10` as the active repository. The 2026 list therefore has a stated status, though no dated document has been read yet.

TS: 663 pass, 2 skip; tsc 0; lint 0 errors; Rego 101/101; Python 24/24. WS2 M5 is done. `mappings/aegis-policies.json` maps all 50 policy_id/rule_id pairs the Rego can emit: aegis.authz 15, aegis.gateway 12, finance 8, healthcare 7, logistics 8. Together they give 69 control references.

How the check works:
- `src/compliance/rego-rules.ts` reads the rule ids from `opa parse --format json`, not with regexes. A test checks the gateway result against `data.aegis.gateway.catalog`.
- `npm run catalog:rules` (also run in CI) fails if a rule is unmapped or a mapping names a rule that doesn't exist.
- `npm run catalog:gaps [--framework] [--json]` reports per framework, counting leaf controls only.

Coverage, measured:

| Framework | Mapped | Of | Level |
|---|---|---|---|
| NIST 800-171 | 7 | 110 | all partial |
| AI RMF | 4 | 72 | all partial |
| OWASP LLM | 4 | 10 | all partial |

- 800-171: 3.1.2, 3.1.3, 3.1.4, 3.1.5, 3.1.7, 3.4.3, 3.4.5.
- AI RMF: MAP 3.5, MEASURE 2.6, MANAGE 1.2, MANAGE 1.3.
- OWASP: LLM02, LLM05, LLM06, LLM10. LLM01, LLM03, LLM04, LLM07, LLM08 and LLM09 have no policy rule; prompt-injection detection, for example, is code, not Rego.

Choices made (open to the user's review):
- **No entry is marked implements.** A rule covers only actions that pass through AEGIS, and `aegis.authz` runs only in the governance API; every `aegis.authz` rationale says so.
- **`dev-environment-allow` maps to nothing.** The schema now allows that only with an `unmapped_reason`, which the gap report lists.
- **`pdp-failure` is not mapped,** because it carries no policy_id.
- **Gaps are expected.** Controls that evidence or code covers (audit 3.3.x, the egress guard, DLP, keystore and FIPS) are WS1/E-task territory, not policy rules, so they show as gaps here.

Found in M2's output and fixed: six 800-171 titles kept NIST footnote markers such as "[23]" (3.1.19, 3.5.3, 3.7.1, 3.8.4, 3.12.4, 3.13.12). The generator now strips them, and a test checks.

TS: 677 pass, 2 skip; tsc 0; lint 0 errors; Rego 101/101; Python 24/24. Next is **M7** (OWASP Top 10 for Agentic Applications), then M6.

**M7 (2026-12-20): done, source pending verification.** `frameworks/owasp-agentic-top10-2026.json` holds ASI01–ASI10 (kind `risk`, version 2026, published 2025-12, publisher OWASP GenAI Security Project, url the OWASP resource page). OWASP's own PDF could not be retrieved (genai.owasp.org refuses automated access), so by the user's choice the ids and titles come from Figure 1 of a vendor guide that reproduces the list: Palo Alto Networks' "OWASP Agentic AI Top 10 Survival Guide" (2026-01-07; SHA-256 in `source.notes`; not stored in the repo). Cross-checked against OWASP's first public draft: same ten ids; titles match except ASI01 ("Agent Behaviour Hijack" in the draft, "Agent Goal Hijack" after) and '&' vs 'and' in ASI03/ASI06. `source.notes` starts "PENDING VERIFICATION", and a test asserts that, so the status is visible until the source is replaced with OWASP's PDF. No AEGIS rules map to ASI ids yet; WS4 (A1–A9) adds those. Next is M6, which waits on the user's three picks.

**M6 (2026-12-21): done.** The user chose (1) drop the hardcoded samples, (2) the new catalog shape plus a gaps endpoint, (3) delete the old API and export the catalog API. `src/compliance/mappings.ts` (10 SOC 2 / GDPR / EU AI Act / NIST AI RMF / HIPAA samples) and `src/gateway/policy-compliance-mapper.ts` (12 samples, substring auto-mapping, the CC7.3 "Change Management" error, an empty FedRAMP entry) are deleted, with their exports. `GET /compliance/controls?framework=` returns catalog frameworks with each control's AEGIS rule mappings; the new `GET /compliance/gaps?framework=` returns the leaf-control gap report. Both are assessor-only, answer 404 with the known ids for an unknown framework and 400 for a repeated parameter, and say no control is claimed as met. `src/index.ts` now exports getCatalog, loadCatalog, CatalogValidationError, computeGaps, formatGapReport, controlsView, gapsView and UnknownFrameworkError. Not changed: `src/gateway/policy-templates.ts` still tags templates with its own SOC2_/ISO27001_/PCI_/GDPR_/HIPAA_ strings (including SOC2_CC7.3 for change management); moving those to catalog ids is a follow-up.

Found during F3–F7, still open:
- **Temporal (fix with A5):** `startTemporalWorkflow` sets custom search attributes (`intent_id`, `plan_id`, `risk_level`, `tenant_id`, `cost_estimate`) that must be registered on the namespace or the start is rejected, and `tenant_id` is derived as `intentId.split('-')[0]`, which yields `int_<first uuid group>`, not a tenant.
- **Identity compliance report is not evidence (fix with E5):** `src/identity/compliance-report.ts` gathers scope, policy and genealogy data, ignores it, and always returns the same five "controls implemented" with no findings. Marked FIXME; it must not feed an evidence package until it reports real state.
- **Budget weekly window (fix when budgets are wired, D1 merge):** `BudgetService` computes the weekly end as `end.setDate(start.getDate() + 7)` on a date still in the current month, so a week that starts in the previous month ends weeks late.
- **Governance bundles no longer decide (needs the user's decision):** since F7, YAML policy bundles in `src/governance/policy/PolicyEngine.ts` are still loaded, hot-reloaded and served by the governance API (`/bundles`, reload), but nothing evaluates them. Either remove them and their routes, or keep them for a later data-driven use.
- **`src/governance` is excluded from `tsc` (fix with the D1 merge):** `tsconfig.json` excludes `src/governance/**`. Checked separately, `PolicyEngine.ts` has 2 pre-existing errors in `createDefaultBundle` (`reason` is not a `PolicyEffect` field).
- **Redacted parameters are not used for audit yet (fix with E1):** `aegis.authz` decisions now carry `modifications`, and the enforcement proxy correctly executes ALLOW with the original parameters, but audit records do not use the redacted copy. E1's DLP-before-storage should.
- **LDAP-injection pattern (fix with B2, the OWASP LLM Top 10 suite):** `intent-sandbox.ts` flags any `(`, `)` or `*` in a prompt as LDAP injection, so ordinary text trips a high-severity finding.

---

## Appendix A — Crosswalk: `docs/AEGIS_T2A_250_IMPROVEMENTS.md` → this plan

That doc contains **258** numbered items: the header says 250, and the "246–255" heading overlaps with "251–258". Every item is listed below exactly once.

**Status key:**
- **P:** already covered by a task in this plan
- **A:** added to this plan from the doc (F14, M7, E9, A8, A9)
- **X:** already exists in code, possibly partial and unverified for this market
- **D:** deferred; valid but outside the "CMMC for AI" scope or not needed yet
- **R:** rejected or replaced, because it needs a SaaS or outbound dependency that conflicts with air-gapped/defense deployment (WS5), or the doc's premise doesn't fit

### Security & identity (1–40)
| Items | Status | Where / why |
|---|---|---|
| 1, 2, 5, 13 | P | P4: real SVIDs, attestation, short TTLs, identity health |
| 3 | P | A4. Uses OSS Vault or OpenBao; Enterprise is not required, so no license dependency |
| 6 | P | E1/A5: evidence `actor` records human `sub` + agent SPIFFE ID |
| 8 | P | E1: SPIFFE ID on every evidence record |
| 10, 14 | P | A4 (secretless, per-call leases) and A3/P4 (MCP gateway bound to identity) |
| 4, 7, 9, 11, 12, 15 | D | Envoy mesh, federation, cross-region, CT logs: after P4. `spiffe-registry.ts` exists unused |
| 16, 17, 18, 27, 28 | D | Trust tiers, behavioral baselines, inter-agent PDP, anti-collusion, request-level encryption. A1 is the choke point these would build on |
| 19 | P | G4 default-deny NetworkPolicies |
| 20 | R | CrowdStrike/Wiz posture APIs are SaaS. A local posture signal could be revisited |
| 21 | X/P | `nhi-lifecycle.ts` exists. Real identities in P4 |
| 22 | R | Microsoft Prompt Shields is a cloud API. Replaced by the local detector, measured in B2 |
| 23 | D | Scanning RAG-retrieved content. B2 includes indirect-injection cases to measure the gap |
| 24, 36 | P | F10/G1 egress allowlist, A2 per-tool domains |
| 25 | P | G3/G4 read-only root filesystem (partial: OS-level workspace confinement deferred) |
| 26 | A | **A8** kill switch |
| 29 | X/P | DLP exists. E1 redacts before storage |
| 30 | R | Live threat-intel feeds need egress. An offline feed import could be deferred |
| 31, 32 | P | F7 OPA sidecar (latency measured in B1), A2 ABAC per tool |
| 33 | P | P3 model admission per role/workload |
| 34, 35 | D | Call-chain depth, budget in Rego: after A2. Budget logic moves in E7 |
| 37, 40 | A | **E9** shadow mode + impact replay |
| 38 | P | E3: decisions become signed evidence (stronger than OTel spans) |
| 39 | P/X | `opa test` in CI is merged. F8 raises coverage to 100% |

### Orchestration (41–75)
| Items | Status | Where / why |
|---|---|---|
| 41, 47, 57 | X | Step→activity, state query, idempotency exist. A6 makes them reliable |
| 42, 44, 50 | X | Claim-check payload store with TTL, retry policies, heartbeats (merged from `roadmap-improvements`) |
| 43 | P | E4 search attributes link to evidence |
| 46 | P | A5 identity-aware approval signals |
| 45, 48, 49, 51, 52, 53, 54, 55, 56, 58, 59, 60 | D | Child workflows, queues, schedules, versioning, interceptors, Continue-As-New, metrics, Temporal-native MCP. Temporal versioning (52) is needed before the first production upgrade |
| 63 | P | A3 MCP gateway |
| 61, 62, 64–75 | D | A2A, multi-agent coordination patterns, marketplaces. Not needed for governance/evidence |

### Knowledge, memory, ontology (76–120)
| Items | Status | Where / why |
|---|---|---|
| 76–95 | D | RAG roadmap. Out of scope; B2 covers OWASP LLM08 to show exposure |
| 96–110 | D | Memory architecture. Existing memory isolation is unwired (AUDIT §2) |
| 111–120 | D | Ontology system |

### Sandbox & execution (121–140)
| Items | Status | Where / why |
|---|---|---|
| 126, 127, 128, 132 | P | G1/G3/G4: defense in depth, default-deny egress, read-only images, resource limits |
| 139 | P | A4 per-call secret injection |
| 123 | R | E2 is a hosted sandbox service |
| 121, 122, 124, 125, 129–131, 133–138, 140 | D | Kata/gVisor tiers, warm pools, snapshots, syscall logging etc. Revisit for IL5 workloads that execute untrusted code |

### Integrations (141–165)
| Items | Status | Where / why |
|---|---|---|
| 144, 160 | R | Zapier bridge and Zapier AI Actions are SaaS. The Zapier pseudo-MCP is removed in A3 |
| 148 | P | A2 tool risk tiers |
| 157 | P | A3 pins upstream tool schemas (drift quarantine) |
| 164 | X | Per-integration circuit breakers exist |
| 141–143, 145–147, 149–156, 158, 159, 161–163, 165 | D | Adapter catalog, marketplace, n8n (self-hosted, could be revisited), OAuth, webhooks |

### Observability (166–185)
| Items | Status | Where / why |
|---|---|---|
| 169 | P | E1 redaction before storage |
| 180 | P | E1–E2 tamper-evident evidence store + offline verifier |
| 184 | P | E5–E6 evidence packages |
| 181 | X | Replay engine exists (its tests currently fail; F2) |
| 178 | D | Langfuse only if self-hosted (no SaaS in the air-gap profile) |
| 166–168, 170–177, 179, 182, 183, 185 | D | GenAI semconv, dashboards, SLOs. Evidence retention policy (172) could be pulled in if an assessor requires it |

### Compliance (186–200)
| Items | Status | Where / why |
|---|---|---|
| 186 | P | WS2: 800-171/CMMC L2, AI RMF, OWASP LLM. SOC 2 migrated or dropped (M6). HIPAA/GDPR/EU AI Act deferred |
| 187 | P | M3 AI RMF 1.0. The GenAI Profile (NIST AI 600-1) could be a later catalog |
| 195 | A | **F14** FIPS-validated cryptography |
| 196 | A | **M7** OWASP Agentic Top 10 catalog |
| 199 | P | E6 report + G6 checklist include assessor verification steps |
| 192, 200 | X | DPIA templates and RoPA exist (GDPR; not a priority for this market) |
| 188 | D | ISO/IEC 42001: candidate future catalog |
| 189–191, 193, 194, 197, 198 | D | EU AI Act, data classification, PHI, residency, consent, MI9, TRiSM |

### Performance & cost (201–215)
| Items | Status | Where / why |
|---|---|---|
| 203, 213 | X | Model router exists. Per-agent token usage merged from `roadmap-improvements` |
| 201, 202, 204–212, 214, 215 | D | Caching, LiteLLM (self-hostable), KEDA, Redis, budgets, forecasting |

### Testing & evaluation (216–230)
| Items | Status | Where / why |
|---|---|---|
| 223 | P | B2 OWASP LLM/Agentic attack suite |
| 225 | P | F4 CI gates |
| 229 | P | B1 load testing |
| 226 | X | Monte Carlo simulator exists (infra failures, not LLM attacks) |
| 219 | R | Maxim AI is SaaS |
| 216–218, 220–222, 224, 227, 228, 230 | D | DeepEval/Promptfoo/RAGAS etc. Promptfoo can run offline and could feed B2 later (would be a 🔌 dependency) |

### Developer experience (231–245)
| Items | Status | Where / why |
|---|---|---|
| 232 | P | Partial: E2 `aegis-evidence verify`, P2 `aegis model register` CLIs |
| 233 | P | F11 trims the default compose stack |
| 245 | X | `CONTRIBUTING.md` exists |
| 231, 234–244 | D | SDK, playground, scaffolds, visual builder |

### AI safety (246–250)
| Items | Status | Where / why |
|---|---|---|
| 250 | A | **A9** mandatory intent re-verification |
| 246–249 | D | NeMo Guardrails / Guardrails AI (Python services, local-capable), constitutional rules, hallucination scoring. Candidates after B2 shows where the gaps are |

### Deployment & infrastructure (251–258)
| Items | Status | Where / why |
|---|---|---|
| 251 | R | Temporal Cloud is SaaS. Self-hosted Temporal is referenced from the Helm chart (G4) |
| 257 | R | A managed SaaS tier is the opposite of the air-gapped product |
| 258 | X | Feature flags exist in-app. LaunchDarkly/Flagsmith SaaS rejected |
| 252 | D | Graceful degradation, **except** "audit unavailable → queue locally": evidence writes must fail closed or be durably journaled. Design in E1 if needed |
| 253–256 | D | Argo Rollouts, namespace-per-tenant, GitOps, Crossplane |

**Totals** (computed from the tables, each item counted once by its primary status): P 39 · A 6 · X 17 · D 187 · R 9 = 258.

