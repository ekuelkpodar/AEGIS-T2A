# AEGIS-T2A Plan — "CMMC for AI" Readiness

**Date:** 2026-12-19 · **Based on:** `AUDIT.md` (commit `7f893d5`)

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
- **M1 — First assessor demo:** WS2 + WS1. A signed JSON + PDF evidence package for 800-171 / AI RMF / OWASP LLM, generated from real OPA decisions and Temporal history, that verifies offline.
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
| **F2** | Make the existing test suite green | All 212 tests pass. Each of the 28 failures is fixed either in code (real bug) or in the test (wrong expectation, with the reason in the commit message). Nothing is skipped. |
| **F3** | `tsc --noEmit` clean | 0 errors, including the Temporal `WorkflowClient` misuse (`engine.ts:158`, `schedules.ts:17`) and `@anthropic-ai/sdk` content-block typing. `strict` stays false for now; a follow-up ticket per directory turns it on. |
| **F4** | Lint config + CI pipeline | ESLint config committed and `npm run lint` passes. The new `.github/workflows/ci.yml` runs on every PR: `npm ci`, typecheck, lint, test with coverage, `opa fmt --fail` + `opa check` + `opa test` over **all** Rego (including `aegis.rego`). The README CI claim is corrected. |
| **F5** ⚠️ | Canonical hashing (RFC 8785 JCS) | `canonicalize()` is implemented in-house (no dependency) and passes the RFC 8785 test vectors (key ordering, number serialization, Unicode). `hashObject`/`signObject`/`verifyObjectSignature` use it. A regression test shows nested-field changes alter the hash (`{a:1,data:{secret:"x"}}` ≠ `{a:1,data:{secret:"y"}}`). Changes the hash values of existing data (D4). |
| **F6** | Key management (Ed25519 + KEK) | A `keystore` module generates and loads Ed25519 signing keys (PKCS#8, encrypted at rest with a KEK from env/file) and assigns a stable `key_id` (SHA-256 of the SPKI). In `production` the app **refuses to start** without persisted signing and encryption keys, with no random per-process fallback. Key rotation keeps old public keys for verification. Tests cover restart persistence, a wrong KEK failing, and rotation. |
| **F7** ⚠️ | Fail-closed policy decision point on the main path | **Remove `new Function`.** The gateway calls OPA (sidecar, `POST /v1/data/aegis/...`) through one `PolicyDecisionPoint` interface, ported from `src/governance/policy/PolicyEngine.ts`. **Default deny.** OPA unreachable, timed out, erroring or returning a malformed result → DENY, with the reason recorded. Tests cover each failure mode using a fake OPA server. The legacy rule DSL is either removed or compiled into data for Rego. |
| **F8** | Rewrite `aegis.rego` as conflict-free Rego v1 | The decision is computed from a prioritized set of partial rules (deny > await_approval > allow > default deny), so it never raises `eval_conflict_error`. An `opa test` suite covers every rule plus the reproduced admin+read case, with 100% rule coverage via `opa test --coverage`. Every decision returns `policy_id` and `rule_id`, which WS2 maps to controls. |
| **F9** ⚠️ | Authentication and authorization on the main API | JWT bearer auth using the existing `jsonwebtoken` dependency (HS256 for dev; RS256/EdDSA with a configured issuer and audience for prod). Roles are `operator`, `approver`, `assessor` (read-only evidence), `admin`. Every route except `/health` requires auth. The approver identity comes from the token, never the body, and **approver ≠ requester** is enforced. The app refuses to start in production with the default JWT secret. CORS is restricted to configured origins. Tests: 401/403 matrix per route, self-approval rejected. |
| **F10** | Close the injection and SSRF holes | `/build` is behind a feature flag that is off by default and uses `execFile` with argument arrays and path-traversal checks. The `?url=` SSRF on the Ollama routes is removed (only configured URLs are used). Executor `http`/`webhook` handlers enforce an egress allowlist, **on by default**, and block link-local and metadata IPs. Tests cover traversal, metadata IP and non-allowlisted host. |
| **F11** | Contain the Python control plane (per D1) | Non-PKI services are removed from the default `docker-compose.yml` and marked deprecated in `controlplane/README.md`. Until they're deleted, the two critical holes get one-line hard fixes: the `os.getenv` secret resolver is disabled, and anonymous `register_agent` is refused. Deleting the deprecated service code is a separate PR that needs your OK. |
| **F12** | Pull the offline switch forward (= WS5 G1, see §7) | See G1. Landing it early stops new outbound calls from creeping in during WS1–WS4. |
| **F13** | Docs honesty pass | The README and `docs/` claims the audit flagged are corrected: "digital signatures", "FAIL-CLOSED", "7 frameworks", OWASP 2023 numbering, "Build PASSING", missing `LICENSE`. A license file is added only once you confirm the license. |

Order: F1 → F2 → F3 → F4 (CI gate exists) → F5 → F6 → F8 → F7 → F9 → F10 → F11 → F12 → F13.

---

## 4. WS2 — Framework mappings (control catalog)

**Design.** Catalog data lives in `compliance/catalog/` and is versioned with the code:

```
compliance/catalog/
  schema/framework.schema.json   # one schema for all frameworks
  schema/mapping.schema.json
  frameworks/nist-800-171-r2.yaml      # CMMC L2 basis
  frameworks/nist-ai-rmf-1.0.yaml
  frameworks/owasp-llm-top10-2025.yaml
  mappings/aegis-policies.yaml   # policy_id/rule_id → control IDs + coverage
```

Mappings state honest coverage (D5 default): `implements` (AEGIS enforces it), `supports` (AEGIS produces evidence toward it), and `partial`, each with a written rationale. The catalog **never claims a control is "met"**; that judgement belongs to the assessor.

| ID | Task | Acceptance criteria |
|---|---|---|
| **M1** 🔌 | Catalog schemas + loader + CI validation | JSON Schemas for framework and mapping files. Loader at `src/compliance/catalog.ts` with typed accessors (`getControl(fw,id)`, `controlsFor(policyId, ruleId)`). Loaded once and frozen. CI fails on schema violations, duplicate IDs or dangling references. 🔌 `yaml` parser (alternative: JSON-only files, no dependency). |
| **M2** | NIST SP 800-171 Rev 2 catalog | All 110 security requirements across 14 families, each with its 800-171 ID (`3.1.1`), CMMC L2 practice ID (`AC.L2-3.1.1`), title and family. A test asserts the count is 110 and that every family's count matches the publication. Source and version are recorded in the file header. Text is the official requirement title only, with no paraphrased obligations. |
| **M3** | NIST AI RMF 1.0 catalog | Functions GOVERN, MAP, MEASURE, MANAGE with categories and subcategories using canonical IDs (`GOVERN 1.1`, `MAP 2.3` …). A test asserts the subcategory counts per function match AI RMF 1.0. |
| **M4** | OWASP Top 10 for LLM Applications 2025 catalog | LLM01–LLM10 (2025 titles). A test asserts the 2025 numbering, e.g. LLM06 = Excessive Agency and LLM07 = System Prompt Leakage, so 2023 numbering can't regress. |
| **M5** | AEGIS policy → control mappings | Every `policy_id`/`rule_id` emitted by the F8 Rego has a mapping entry with coverage and rationale. CI checks that every mapped `rule_id` exists in Rego (`opa inspect`/parse) and every control ID exists in the catalog. A generated **gap report** (`npm run catalog:gaps`) lists unmapped controls per framework. |
| **M6** | Replace the hardcoded catalogs | `src/compliance/mappings.ts` and `src/gateway/policy-compliance-mapper.ts` become catalog-backed. Substring auto-mapping is deleted. Existing SOC 2 entries either migrate to data with corrected IDs (the CC7.3/CC8.1 error fixed) or are dropped, and FedRAMP claims are removed. `GET /compliance/controls?framework=` and `GET /compliance/gaps?framework=` are served from the catalog. API tests are included. |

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
| **A7** | Approvals API + minimal UI | `GET /approvals?status=pending` (approver role), `POST /approvals/:id/decision`, which signals the workflow. The dashboard approval panel is wired to it. API tests cover the auth matrix. |

---

## 7. WS5 — Air-gapped deployment

| ID | Task | Acceptance criteria |
|---|---|---|
| **G1** | Offline mode + egress guard (pulled into Phase 0 as F12) | `AEGIS_OFFLINE=true` disables cloud-attestor metadata probes, SaaS LLM providers (only Ollama or a configured internal endpoint is allowed), channels, external OTLP and Google Fonts. At startup, any configured URL outside `AEGIS_ALLOWED_HOSTS` fails config validation. A test harness wraps `net.connect`/`tls.connect`/`fetch` and fails any test that opens a non-allowlisted connection. The **full suite runs in offline mode in CI** with zero outbound connections, and an e2e run in a container with `--network none` serves a full intent → evidence flow using a stub local LLM. |
| **G2** | Self-hosted frontend assets + strict CSP | Fonts and icons are vendored. The CSP has no external origins, and `'unsafe-inline'` scripts are removed. A test asserts the CSP header. |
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
| **B2** | OWASP LLM Top 10 (2025) coverage suite | A versioned corpus of test cases per category, each with expected outcome, run against the real gateway (stub LLM for determinism). The report gives pass/fail per case. Categories AEGIS doesn't address are reported as **"not covered"**, never omitted or marked passing. Includes known bypasses from the audit (e.g. "ignore *the* previous instructions", zero-width characters), so the first published run is honest and will show failures. |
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

Start **F1** (boolean env parsing). It's small, isolated and unblocks correct config for everything after it. Then **F2**, making the suite green.
