# AEGIS-T2A

**Text-to-Action Anywhere** — Enterprise-grade governed automation from natural language.

[![License: not yet chosen](https://img.shields.io/badge/License-not%20yet%20chosen-lightgrey.svg)](#license)
[![CI](https://github.com/ekuelkpodar/aegis-t2a/actions/workflows/ci.yml/badge.svg)](https://github.com/ekuelkpodar/aegis-t2a/actions/workflows/ci.yml)
[![Automation Guards](https://github.com/ekuelkpodar/aegis-t2a/actions/workflows/automation-guards.yml/badge.svg)](https://github.com/ekuelkpodar/aegis-t2a/actions/workflows/automation-guards.yml)
[![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-green.svg)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.0-blue.svg)](https://www.typescriptlang.org/)

Transform natural language into safe, auditable, compensatable actions across any infrastructure — cloud, SaaS, CI/CD, edge, or local systems. Built with defense-in-depth security and SOC 2 compliance in mind.

---

## Quick Start (90 Seconds)

```bash
# Clone and install
git clone https://github.com/ekuelkpodar/aegis-t2a.git && cd aegis-t2a
npm ci

# Build, then launch with the setup wizard
npm run build
npm start
# Open http://localhost:3000 → Complete 4-step wizard → Done!
```

**That's it.** The web wizard guides you through LLM provider selection, cloud connections, and security settings.

### Enterprise Control Plane (Optional)

Only the identity service (agent registration and Vault PKI) is maintained. The other Python services are deprecated (F11), and the TypeScript app covers what they did.

```bash
cd controlplane
export AEGIS_AUTH__JWT_SECRET="$(openssl rand -hex 32)"
docker compose up -d   # postgres, vault, identity service (http://localhost:8000)
```

See [controlplane/README.md](./controlplane/README.md) for full documentation.

### Governed release demonstration

One approval-bound release, end to end, against a local fixture (synthetic data, loopback only; needs an `opa` binary on `PATH` or `AEGIS_OPA_BIN`):

```bash
npm run demo:governed-release -- --scenario all
```

It is off by default in the app and is local integration tested only. See [docs/enterprise/governed-release.md](./docs/enterprise/governed-release.md) and [docs/enterprise/STATUS.md](./docs/enterprise/STATUS.md).

### Console

The console opens on the **Dashboard** (`/`). Paste an API token there once and every page of the console is signed in for that browser tab. The Dashboard shows who is signed in, whether the API answered just now, counts taken from the audit record (a dash and a reason in words when nothing is counted), the latest recorded activity, and where each page leads. Every page has the same menu. The setup wizard no longer stands in front of a first visit; it opens from Settings. The screenshot uses synthetic data.

![Dashboard with the shared menu, counts from the audit record, recent activity and links to each page](./docs/images/console-dashboard.png)

### Releases console

With `GOVERNED_RELEASE_ENABLED=true`, the web console at `/releases.html` (linked as *Releases* in the sidebar) shows every release requested in your tenant, lets a reviewer approve or reject the exact plan, and lets the requester run it. The screenshots below were taken from the running app with synthetic data and the local fixture.

**Operations** — outcome counts, state filters, search, and one row per release:

![Operations list in the releases console](./docs/images/console-operations.png)

**Release detail** — progress steps, what changes, the simulation, the review and the signed timeline:

![Release detail with progress steps and plan](./docs/images/console-release-detail.png)

**Approval inbox** — plans waiting for someone other than the requester:

![Approval inbox with one plan waiting](./docs/images/console-approval-inbox.png)

**Sign in** — an API token, kept in the browser tab only:

![Sign-in card of the releases console](./docs/images/console-sign-in.png)

### Evidence page

The page at `/evidence.html` (linked as *Evidence* in the sidebar) is for an assessor or administrator of a tenant. For each policy rule mapped to a framework control it shows three separate facts: how far the mapping goes (`partial`, `supports`), whether a test of the policy names the rule, and how many decisions the tenant's own ledger records under it, with the latest time. It reads `GET /api/v1/tenant/compliance/evidence`; the tenant comes from the token. Nothing on it says a control is met, and it calls nothing current or expired. A framework whose source is still pending verification keeps that label. See [docs/enterprise/compliance-claims.md](./docs/enterprise/compliance-claims.md).

![Evidence page showing rules with recorded decisions for one tenant](./docs/images/console-evidence.png)

### Ownership page

The page at `/ownership.html` (linked as *Ownership* in the sidebar) is for an operator, approver or assessor of a tenant. From the tenant's own registry and releases it shows each service with its owner, accountable team, the policy revision its releases were decided under and the releases read (live or simulated); each agent with its standing, owner and who may act through it; the dependencies an outside source recorded, with the source's own statement of confidence; and everything the page cannot tell you. A blank reads "not recorded", never "none". It only reads. The release detail page shows what relies on a release's service and sets release, wait and staged rollout side by side without a score. Details and limits: [docs/enterprise/operational-graph.md](./docs/enterprise/operational-graph.md).

![Ownership page showing services, agents and imported observations for one synthetic tenant](./docs/images/console-ownership.png)

### Usage and cost page

The page at `/cost.html` (linked as *Usage and cost* in the sidebar) shows a tenant its own measured model usage for a period, what it cost under the rate card the installation's operator recorded, how its releases ended in the same period, and cost per verified live release, or the reason no figure can be given. AEGIS ships no prices: until a card is recorded with `npm run cli -- rates record --file card.json`, every cost reads as unknown, never as zero. The amounts are a computed charge, not an invoice. The screenshot shows synthetic data in the test currency XTS. See [model-governance.md](./docs/enterprise/model-governance.md).

![Usage and cost page showing cost per verified live release, outcomes, and priced usage for one synthetic tenant](./docs/images/console-cost.png)

Below the usage it lists the period's single model calls, one line per request sent: how each ended, its tokens, its cost or why that is unknown, and the intent it was for. The prompt and the reply are not kept.

### Checking the console in a browser

`npm run check:console` starts the server on the loopback address with a temporary database and two synthetic tenants, opens each of the ten console pages that sign in with a token at 1280 and 390 wide as a member of each tenant, and fails on a page error, a console error, a request to another origin, a request that is not a read, sideways overflow, or one tenant's names on the other's screen. It then opens the Dashboard of `index.html` in four states (no token, a token without the assessor role, nothing recorded, three events recorded) and twice more at phone width, and fails unless each figure is the number the API answered or a dash with a reason in words, the page opens on the Dashboard, fits the screen, says who is signed in and styles every menu link, and that each tab of its Settings page fits the screen; the page must ask nothing outside its own origin, and the cog must open the Settings page. It also walks the setup wizard's five steps at both widths: its check step must ask this server only and must not call a refused check passed. It uses a Playwright with Chromium already on the machine and is not a dependency of the project; without one it prints `NOT RUN` and exits 2. It is not part of `npm test` or CI.

### Service impact page

`/impact.html`, for a member of a tenant: name one of the tenant's services and an environment, and see the services recorded as relying on it, or the ones it relies on, with how far away each is, its owner, and whether the link was observed recently. Every answer lists what could not be seen. It reads `GET /api/v1/tenant/graph/services/:service/reach` and changes nothing. A short or empty answer is what the registry holds, not proof that nothing else is affected.

![Service impact page with synthetic services](docs/images/console-impact.png)

### Compliance gaps page

`/gaps.html`, for an assessor: for each framework in the catalog, how many of its controls have a policy rule mapped to them, at which coverage (implements, partial, supports), and which controls have none, with each catalog's publisher, source and build notes. A catalog whose source is still pending verification is labeled so. It reads `GET /api/v1/compliance/gaps` and `GET /api/v1/compliance/controls` and changes nothing. A mapped control is not a met control: the page is a reading of the catalog shipped with the server, the same for every tenant, and is not a certification or a legal finding.

![Compliance gaps page](docs/images/console-gaps.png)

### Policy decisions page

`/policy.html`, for an operator, approver or assessor of a tenant: what policy decided when each of the tenant's releases was requested (allowed, allowed only with a reviewer, or denied), the rule and reason, the policy and its revision, and what became of the request. It reads the tenant's newest 200 requests from `GET /api/v1/operations` and changes nothing. It shows the decision made at request time only; the later checks before a release is carried out are in each operation's evidence. A policy decision is not a finding of compliance.

![Policy decisions page with synthetic requests](docs/images/console-policy.png)

### Agent inventory page

`/agents.html`, for an administrator of a tenant: every agent registered in the tenant with its owner, scopes, record, credentials in use, whether it may take part in a release now and each thing that is not recorded or is due, in words. It reads `GET /api/v1/tenant/agents` and changes nothing. It lists registered agents only: an agent that was never registered here is not in it.

![Agent inventory page with synthetic agents](docs/images/console-agents.png)

### Recovery queue page

The page at `/recovery.html` (linked as *Recovery queue* in the sidebar) lists, for an approver, the workflows of their own tenant that are held for a person: a step that changes something was sent and how it ended is not known, or a step ran and its audit record could not be written. It says why each is held, since when, the step and attempt, and what was recorded. An approver who did not request the workflow can record there what happened to a step whose outcome is not known: the page says what each answer sets off, shows exactly what will be recorded, and sends it once on confirmation. Resuming a workflow held for a missing audit record is not offered on the page.

![Recovery queue page listing two held workflows of one synthetic tenant with the reason each is held](./docs/images/console-recovery.png)

### API reference

[docs/api/openapi.json](./docs/api/openapi.json) is generated from the routes themselves and a test fails when the two differ. It lists every path and method under `/api/v1`, whether a bearer token is needed and which roles may call. Request bodies and query parameters are shown for the routes that name the schema they validate with (47 of 112 operations; 63 more say they take nothing), eight with an example that a test checks against the schema. A hundred and eight answers are described so far: forty writes (`POST /workflows/:workflowId/approve` and `/resume`, `POST /settings/test-llm`, `POST /cloud/test`, the `/settings/ollama` pull and delete, `POST /channels/test`, `POST /intents`, `POST /intents/:intentId/plan`, `POST /plans/:planId/execute`, `POST /compliance/ropa`, `POST /workflows/:workflowId/resolve-step` and `/cancel`, `POST /plans/:planId/simulate`, `POST /feature-flags`, `POST /audit/checkpoint/check`, `POST /audit/holds` and `/audit/holds/:holdId/release`, `POST /delegations` and `/delegations/:grantId/revoke`, `PUT /tenant/targets`, `POST /tenant/agents/:agentId/approve`, `/activate`, `/credentials` and `/credentials/:credentialId/revoke`, `POST /tenant/users`, `PUT /tenant/agents`, `POST /tenant/principals/:principalId/suspend`, `/reactivate` and `/retire`, `PUT /tenant/principals/:principalId/roles`, `POST /tenant/proposals/:proposalId/confirm` and `/reject`, `POST /operations/releases` and `/operations/:operationId/decision`, `/execute` and `/reconcile`, and `POST /tenant/policy/changes` with its `/approve` and `/reject`) and sixty-eight reads (`GET /health`, `GET /cloud/status`, `GET /integrations/health`, `GET /settings/model-usage`, the three `/settings/ollama` reads, `GET /openapi.json`, `GET /settings/models`, `GET /integrations/tools`, its `/:toolId` and `GET /integrations/search`, `GET /registry/adapters` and its `/:adapterId`, `GET /metrics` (text, not JSON), `GET /audit/events`, `GET /compliance/ropa` and its `/:ropaId`, `GET /simulations/:simulationId`, `GET /intents/:intentId`, `GET /workflows/held`, `GET /workflows/:workflowId` and its `/model-cost`, `GET /plans/:planId`, `GET /intents/:intentId/model-cost`, `GET /health/identity`, `GET /channels/status`, `GET /compliance/dpia/templates` and its `/:templateId`, `GET /policy/rules`, `GET /feature-flags`, `GET /settings`, `GET /integrations/fallbacks`, `GET /audit/checkpoint`, `/audit/export`, `/audit/verify` and `/audit/holds`, `GET /approvals/inbox`, `GET /tenant/graph/workflows`, `GET /tenant/audit/export`, `GET /operations/outcomes/cost`, `GET /tenant/audit/checkpoint`, `GET /delegations`, `GET /tenant/agents`, the four graph reads under `/tenant/graph`, `GET /tenant/compliance/evidence`, `GET /compliance/controls`, `GET /compliance/gaps`, the release reads `GET /operations`, `/operations/outcomes`, `/operations/:operationId` and its `/options` and `/evidence`, `GET /tenant/policy`, `/tenant/policy/changes`, `/tenant/operations`, `/tenant/model-usage`, `/tenant/model-usage/cost`, `/tenant/model-calls`, `/tenant/principals`, `/tenant/targets`, `/tenant/registry-events`, `/tenant/proposals` and `/tenant/agents/:agentId` with its `/credentials`), each checked by a test that parses the server's real answer; every other answer is not described yet. See [docs/api](./docs/api/README.md). Regenerate with `npm run api:reference`.

The console has the same reference as a page, `/reference.html`, read from the running server at `GET /api/v1/openapi.json` (any role). It lists every route by area with who may call it, and for the routes that state their request, the fields and an example. It can be narrowed by role, by path, or to the routes with a described request.

![API reference page](./docs/images/console-reference.png)

### Tenant registry

Users, agents and release targets are managed per tenant. A host operator creates the tenant and its first administrator; after that, administrators work through the API inside their own tenant, and every change is recorded as a signed, hash-linked event. Suspending an agent or a tenant stops a release that was already approved. Roles are held in the registry too: a role in a token counts only if the tenant also grants it, so removing it takes effect at once. A new agent cannot act until an administrator other than its owner approves its record and it is activated, and it stops again when its review date passes. Retiring a principal is final, and taking the admin role away or retiring a user needs a second administrator to confirm.

```bash
npm run cli -- tenant bootstrap --tenant northwind --name "Northwind" --admin ada.admin --admin-name "Ada Admin"
npm run cli -- tenant principals          # as an administrator, with AEGIS_TOKEN set
npm run cli -- tenant suspend deploy-bot --reason "unexpected activity"
npm run cli -- tenant set-roles rita.requester --roles operator --reason "joined the release team"
```

Details are in [docs/enterprise/governed-release.md](./docs/enterprise/governed-release.md#tenant-registry).

### CLI Alternative

```bash
npm run dev            # Development mode with hot reload (no build step)
npm run cli -- intent "List all S3 buckets" --execute
```

---

## Supported Providers

### LLM Providers

| Provider | Best For | Setup |
|----------|----------|-------|
| **Anthropic** | Complex reasoning, tool use | API key |
| **OpenAI** | Fast responses, wide compatibility | API key |
| **OpenRouter** | Model variety, cost optimization | API key |
| **Ollama** | Privacy, offline, no API costs | Local install |

### Offline / air-gapped mode

`AEGIS_OFFLINE=true` is for disconnected deployments. The app then makes no call to a SaaS LLM, a cloud metadata service, Slack, Telegram, WhatsApp or a CDN. The UI's fonts and icons are served by the app itself in every mode. Allowed LLMs are Ollama, or an OpenAI-compatible or Gemini endpoint set with `OPENAI_BASE_URL`/`GEMINI_BASE_URL` on an allowed host. Startup refuses any configured URL that is not loopback or listed in `AEGIS_ALLOWED_HOSTS`: exact hosts or `*.domain`, also enforced without offline mode.

```bash
AEGIS_OFFLINE=true
AEGIS_ALLOWED_HOSTS=opa.corp.mil,*.svc.corp.mil
LLM_PROVIDER=ollama
OLLAMA_BASE_URL=http://ollama.svc.corp.mil:11434
OPA_URL=http://opa.corp.mil:8181
```

The test suite fails any test that opens a non-loopback connection. An end-to-end test runs the real app offline, from intent to execution and audit, with a local stub model and real OPA. A container run with `--network none` is planned with the Helm and offline bundle work (WS5).

### Cloud Providers

| Provider | Services | Authentication |
|----------|----------|----------------|
| **AWS** | EC2, S3, Lambda, RDS, ECS, CloudFormation | Access Key / IAM Role / SSO |
| **Azure** | VMs, Blob Storage, Functions, AKS | Service Principal / Managed Identity |
| **GCP** | Compute, GCS, Cloud Functions, GKE | Service Account / ADC |
| **On-Premises** | Docker, Kubernetes, SSH, Terraform | Kubeconfig / SSH Keys |

### Communication Channels

| Channel | Status | Use Case |
|---------|--------|----------|
| **Web Dashboard** | Full | Primary interface with real-time monitoring |
| **REST API** | Full | Programmatic automation |
| **Terminal CLI** | Full | DevOps and scripting |
| **Telegram** | Planned: code present, not started by the application | Mobile notifications and commands |
| **Slack** | Planned: code present, not started by the application | Team collaboration |
| **WhatsApp** | Planned: code present, not started by the application | Business communications |

---

## Dashboard Highlights

The AEGIS-T2A web dashboard provides comprehensive visibility and control:

- **Real-time Health Monitoring** — Live status of LLM providers, cloud connections, and system components
- **Workflow Commander** — Natural language input with instant plan preview and execution
- **Active Workflow Tracker** — Monitor running workflows with step-by-step progress
- **Audit Timeline** — Hash-chained event log with forensic search capabilities
- **Risk Visualization** — Blast radius analysis and confidence scoring
- **One-Click Approval** — Human-in-the-loop controls for sensitive operations

---

## Current Capabilities

Capabilities are grouped by how they are actually delivered today — **in the app**, **via the optional control-plane stack**, or **specified but not yet wired**. Per-phase completion percentages live in `docs/IMPLEMENTATION_REPORT.md`; this section intentionally does not repeat roadmap items as shipped features.

### ✅ Implemented in the app

- **Temporal Workflows** — Durable orchestration with signals/queries and schedules via a real `@temporalio/*` integration.
- **Hash-chained audit ledger** — Append-only event store (append-only through the API; the database does not prevent edits), each event signed with the keystore's Ed25519 key, plus forensic search and export. `verifyChain` today checks only that each event's `previous_event_hash` link matches; it does not re-verify signatures or re-hash event content, so an edited event or a deleted last event goes undetected. Full verification is WS1 (E1) in [PLAN.md](./PLAN.md).
- **Refusals are recorded too** — a request that is refused once the caller is known leaves a record with who asked and a code: in the audit ledger, on the governed operation, or (for a request turned away at the door) in a counter. The list, with what each record holds and leaves out, is [docs/enterprise/refusal-records.md](./docs/enterprise/refusal-records.md); a test keeps the page and the source together.
- **Policy engine with OPA integration** — The gateway (`aegis.gateway`) and, in the governance API (`src/governance/server.ts`, a separate process), tool calls (`aegis.authz`) are decided by OPA through one policy decision point (`src/core/pdp.ts`). It **fails closed**: if OPA is unreachable, times out, errors or returns a result outside the decision contract, the request is denied and the failure recorded. There is no local fallback. Every decision names its `policy_id` and `rule_id`. Scope: the decision is made once per intent at the gateway; the executor and workflows do not call the decision point again per step, and the runtime interceptor in `src/core/runtime-guard` is not wired in. Rego lives in `src/governance/policy/opa/` and industry packs in `policies/examples/industry/`. CI requires 100% rule coverage, and the decision point is also tested against the real OPA binary. Start OPA locally with `npm run opa`. Policy `approval_config` (timeouts, min-approvals, auto-deny) flows through to the approval service.
- **Identity & lifecycle** — SPIFFE-format workload IDs (`spiffe://aegis-t2a.local/...`), attestor modules (Docker, AWS, Azure, GCP), delegation, non-human-identity lifecycle, revocation.
- **Safety** — Pattern + statistical-anomaly prompt-injection detection with auto-blocking, Luhn-validated credit-card detection, PII/secret redaction, LLM output guardrails wired into the completion path, intent/plan alignment checks, risk-based human approvals, autonomy leases, emergency stop.
- **Resilience** — Idempotency, per-resource circuit breakers, exponential backoff with jitter, rate limiting.
- **Observability** — OpenTelemetry tracing and a Prometheus-format `/metrics` endpoint.
- **Compliance tooling** — SOC 2 report generator, RoPA records, DPIA templates, and a control catalog (NIST SP 800-171 / CMMC L2, NIST AI RMF, OWASP LLM and Agentic Top 10) with AEGIS rule mappings and a gap report.
- **DevEx** — CLI, web dashboard, evaluation harness, feature flags, model routing, prompt cache. Telegram/Slack/WhatsApp channel code is in the source and is not started by the application.
- **Model usage** — Every model call for intent parsing, planning and the builder passes a policy gate (`aegis.model`): approved models per installation and per tenant, and a daily token limit per tenant. Token counts are recorded per tenant and day as the provider reports them; nothing is estimated and no money amounts are computed. The older per-agent `TokenUsageTracker` with per-model pricing is in the source, but no caller supplies the agent context it needs, so it records nothing today.
- **Supply chain** — SPDX SBOM generated on every push/schedule and uploaded as a CI artifact; weekly Dependabot for npm + GitHub Actions; advisory `npm audit` (high/critical) scan.

### 🐳 Available via the optional control-plane stack

`controlplane/docker-compose.yml` starts **PostgreSQL**, **HashiCorp Vault** in dev mode (PKI) and the **identity service** by default. The main app does not need them. The deprecated services (OPA, MinIO, event-store, policy-engine, autonomy-manager, approval, automation) start only with `--profile deprecated`. Four of them cannot start, because their models fail to import. A SPIRE server deployment manifest is provided for Kubernetes (`controlplane/spire/`).

### 📋 Specified, not yet wired

Documented in the roadmap but not current capability:

- **Most tool adapters** — a workflow step really acts only through `http`, `webhook`, a named operation your installation declares (`op:<id>`: fixed host, method and path, typed parameters, and a credential read from a mounted secret file that never enters the plan; see [connector operations](docs/enterprise/connector-operations.md)), a configured `zapier` endpoint, a handler your installation registers, or the governed release adapter. The built-in `shell`, `file`, `database`, `aws`, `github` and `notification` handlers are stand-ins that perform no action: a step that uses one fails with `simulation_only` (they used to report success). An adapter with no handler fails with `capability_unavailable`, and the executor never runs a different adapter in place of the one the plan was authorized for. A workflow with no step executor fails with `executor_unavailable`. An `http` or `webhook` step answered outside 2xx fails rather than completing with the status inside its output.

- **Real SPIRE-issued SVIDs** — the app generates SPIFFE-format IDs locally; X.509/JWT-SVID issuance from a live SPIRE server is planned.
- **In-app Vault client** — the app uses its own encrypted SQLite-backed secrets vault; HashiCorp Vault integration for the main runtime is planned.
- **Postgres for the main runtime** — the app persists to SQLite (`better-sqlite3`); Postgres currently serves only the control-plane services.
- **Redis-backed caching** — the app caches in-process (`node-cache`); shared/distributed caching is planned.

---

## Research-Backed Roadmap (250 Improvements)

See the full, source-cited report in `docs/AEGIS_T2A_250_IMPROVEMENTS.md`. This roadmap is organized for implementation and highlights key, externally validated foundations:

- **Security & identity** — SPIFFE federation ([SPIFFE Federation spec](https://spiffe.io/docs/latest/spiffe-specs/spiffe_federation/)) and Vault SPIFFE auth ([Vault SPIFFE auth method](https://developer.hashicorp.com/vault/docs/auth/spiffe)) for trust-domain identity and secretless auth foundations.
- **Policy enforcement** — OPA bundles for hot-reloadable policies ([OPA Bundles](https://www.openpolicyagent.org/docs/management-bundles)) and decision monitoring via OpenTelemetry spans ([OPA Monitoring](https://www.openpolicyagent.org/docs/monitoring)).
- **Workflow orchestration** — Temporal message passing (Signals/Queries/Updates) ([Temporal Workflow message passing](https://docs.temporal.io/encyclopedia/workflow-message-passing)) plus Search Attributes for visibility and indexing ([Temporal Search Attributes](https://docs.temporal.io/search-attribute)).
- **Proactive scheduling** — Temporal Schedules for recurring workflow execution ([Temporal Schedules](https://docs.temporal.io/schedule)).
- **Observability** — OpenTelemetry GenAI semantic conventions for AI-specific spans/attributes ([OTel GenAI semantic conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/)).

---

## Roadmap Summary (Key Themes)

Concise view of the 250-item roadmap, grouped by implementation focus with primary sources:

- **Identity & zero-trust** — SPIFFE federation across trust domains plus Vault SPIFFE auth for secretless identity-based access. ([SPIFFE Federation spec](https://spiffe.io/docs/latest/spiffe-specs/spiffe_federation/), [Vault SPIFFE auth method](https://developer.hashicorp.com/vault/docs/auth/spiffe))
- **Policy enforcement** — OPA bundles for hot-reloadable governance and OpenTelemetry-based decision telemetry. ([OPA Bundles](https://www.openpolicyagent.org/docs/management-bundles), [OPA Monitoring](https://www.openpolicyagent.org/docs/monitoring))
- **Durable orchestration** — Temporal message passing for approvals and state control, plus Search Attributes for visibility. ([Temporal Workflow message passing](https://docs.temporal.io/encyclopedia/workflow-message-passing), [Temporal Search Attributes](https://docs.temporal.io/search-attribute))
- **Proactive operations** — Temporal Schedules for recurring compliance checks and automation. ([Temporal Schedules](https://docs.temporal.io/schedule))
- **Observability** — Standardized GenAI spans/attributes for consistent AI telemetry. ([OTel GenAI semantic conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/))

For the full, detailed list of 250 improvements, see `docs/AEGIS_T2A_250_IMPROVEMENTS.md`.

---
## Enterprise Expansion Blueprint (MVP → Next → Long Term)

This repo now includes implementation-ready assets to accelerate the general-purpose enterprise Text→Action roadmap.

Run local guard checks before pushing changes:

```bash
npm run validate:automation
```

### MVP (0-6 weeks)

- Canonical action contract and registry API:
  - `docs/automation/schemas/action.schema.json`
  - `docs/automation/openapi/action-registry.openapi.yaml`
  - `docs/automation/examples/*.json`
- Adapter SDK templates with simulation-first execution:
  - `templates/adapters/node/`
  - `templates/adapters/python/`
- Initial policy packs for regulated workflows:
  - `policies/examples/industry/`
- RAG grounding proof-of-concept with provenance:
  - `docs/automation/rag/ingest_pinecone.py`
  - `docs/automation/rag/provenance_prompt_template.md`

### Next (6-12 weeks)

- Policy authoring UX that compiles high-level policies into Rego.
- Production adapter rollout (CRM, ERP, telephony, databases) with sandbox parity tests.
- Expanded HITL gates tied to risk, confidence, and cost thresholds.
- OpenTelemetry extension for policy decision traces and action-level SLOs.

### Long Term (12+ weeks)

- Full multi-tenant ABAC governance and delegated administration.
- Large integration marketplace with signed adapter packages.
- Compliance automation packs (SOC2/HIPAA/GDPR evidence generation).
- Scenario simulation at scale with canary and chaos validation modes.

See `docs/IMPLEMENTATION_ROADMAP.md` for the prioritized delivery sequence.

---

## 🚀 Implemented Enterprise Enhancements (Phases 1-16)

AEGIS-T2A now includes identity, policy enforcement, Temporal workflows, hybrid RAG, memory/ontology storage, integration catalog + Zapier MCP fallback, observability (OTel + metrics), compliance tooling (RoPA + DPIA templates), model routing + prompt cache, evaluation harness, feature flags, and sandbox guardrails.

For the full phase-by-phase implementation status, see `docs/IMPLEMENTATION_REPORT.md`.
- **Side-Effect Tracking**: Categorized effect analysis
- **Scenario Comparison**: A/B testing for execution strategies

**Status**: ✅ Implemented (v0.1.0 — per-phase completion in `docs/IMPLEMENTATION_REPORT.md`) | **SOC 2 mappings**: CC7.4, CC8.1

### **Phase 5: Execution Resilience** (15+ Components) ✅

Production-grade fault tolerance with circuit breakers and intelligent retry:

- **Idempotency Manager**: Content-addressed deduplication
- **Circuit Breakers**: Per-resource-type failure isolation
- **Exponential Backoff**: Smart retry with jitter (1s → 2s → 4s → ... → 30s cap)
- **Rate Limiting**: Token bucket per resource (10 req/s, 20 burst)
- **Graceful Degradation**: Fail-fast when circuit breaker open
- **Response Caching**: 24-hour TTL for idempotent operations
- **In-Progress Detection**: Wait for concurrent operations (30s timeout)
- **Retryable Errors**: TIMEOUT, NETWORK, RATE_LIMIT, SERVER_ERROR
- **Event Emissions**: Full observability (idempotent_hit, circuit_breaker_open, etc.)
- **Statistics API**: Circuit breaker states, idempotency hit rates

**Status**: ✅ Implemented (v0.1.0 — per-phase completion in `docs/IMPLEMENTATION_REPORT.md`) | **SOC 2 mappings**: CC7.1, CC9.2

### Implementation Metrics

- **Total Components**: 90+ enhancements
- **Code Added**: 14,000+ lines of TypeScript
- **Build Status**: see the CI badge above. `.github/workflows/ci.yml` runs typecheck, lint, tests with coverage, and `opa fmt`/`check`/`test` over all Rego on every pull request
- **Type Safety**: 100% TypeScript
- **GitHub Commits**: 7 major feature commits
- **SOC 2 Controls**: the SOC 2 reporter covers the 5 Trust Services Criteria (mappings, not a certification); SOC 2 is not in the compliance catalog
- **Policy Templates**: 17 ready-to-use
- **Compliance Frameworks**: a JSON catalog in [`compliance/catalog/`](./compliance/catalog/README.md) holds NIST SP 800-171 Rev. 2 (with CMMC L2 aliases), NIST AI RMF 1.0, OWASP Top 10 for LLM Applications 2025 and OWASP Top 10 for Agentic Applications 2026 (the last pending verification against OWASP's own PDF). AEGIS policy rules map to controls as implements / partial / supports, never "met"; `GET /api/v1/compliance/gaps` and `npm run catalog:gaps` list what no rule covers. The earlier hardcoded SOC 2 / ISO 27001 / PCI-DSS / GDPR / HIPAA / FedRAMP samples were removed in WS2 M6

📖 **Full Report**: See [IMPLEMENTATION_REPORT.md](./docs/IMPLEMENTATION_REPORT.md) for detailed documentation.

---

## 🔒 Three-Tier Security Architecture

AEGIS-T2A is built around a three-tier security model. Each component is labeled by where it actually runs — **✅ in-app**, **🐳 control-plane service**, or **📋 planned** — so the table below reflects the code, not the roadmap.

### **TIER 1: Identity & Zero-Trust Foundation**

Zero-trust workload identity:

| Component | Description | Status |
|-----------|-------------|--------|
| **SPIFFE Identity** | IDs for every agent: `spiffe://aegis-t2a.local/ns/{ns}/agent/{type}/{id}` | ✅ In-app — SPIFFE-format IDs generated locally |
| **SPIRE Agent Integration** | X.509-SVID and JWT-SVID issuance with automatic rotation | 📋 Planned — Workload API client is stubbed; SPIRE server manifest provided in `controlplane/spire/` |
| **Workload Attestation** | Docker, Kubernetes, Unix process attestor modules | ✅ In-app |
| **Node Attestation** | AWS, Azure, GCP cloud attestor modules | ✅ In-app |
| **Workload IAM** | Context-aware access (identity + context + sensitivity) | ✅ In-app |
| **Hierarchical Scopes** | read → write → execute → admin | ✅ In-app |
| **Trust Federation** | Multi-org identity verification across trust domains | ✅ In-app (federation module) |
| **NHI Lifecycle** | Provision → Rotate → Suspend → Revoke → Decommission | ✅ In-app |
| **Agent Genealogy** | Parent-child spawn tracking for incident response | ✅ In-app |
| **Identity Compliance** | SOC 2 CC6.1/CC6.6/CC6.7/CC6.8 control-mapping reports | ✅ In-app (reports — not a certification) |

### **TIER 2: LLM Security & Control Plane**

Security features for LLM-based systems:

| Component | Description | Related OWASP Top 10 for LLM Applications 2025 risk (supports — not a full mitigation) |
|-----------|-------------|----------|
| **Prompt Injection Detection** | Pattern-based detection with auto-blocking | LLM01:2025 Prompt Injection |
| **Output Guardrails** | PII/secret redaction, harmful content filtering | LLM02:2025 Sensitive Information Disclosure; partly LLM05:2025 Improper Output Handling |
| **Rate Limiting** | Request throttling and cost controls | LLM10:2025 Unbounded Consumption |
| **Approval System** | Risk-based human-in-the-loop workflows | LLM06:2025 Excessive Agency |
| **Autonomy Manager** | Time-limited leases (6 levels: 0-5) with automatic expiration | SOC 2 CC6.1 |
| **Emergency Stop** | Instant revocation of all agent permissions | Incident Response |

### **TIER 3: Enterprise Compliance & Audit**

Compliance features with an append-only, hash-chained audit log and policy enforcement:

| Component | Description | Compliance |
|-----------|-------------|------------|
| **Event Store** | Append-only log (by API; no database-level immutability) with hash-chaining | SOC 2 CC7.2 |
| **Queryable Audit Index** | Fast forensic search + evidence export | CC7.2 |
| **Policy Engine** | OPA-decided Rego policies, fail closed (no fallback when OPA is unreachable) | CC6.1, CC8.1 |
| **SOC 2 Reporter** | Compliance report generator for 5 TSC criteria (mappings — not a certification) | All TSC |
| **Chain Verification** | Checks hash-chain links and each event's signature over its stored fields, so an event edited in place is reported. Inputs and outputs are kept as hashes, so their content is not re-checked | CC7.3 (partial) |
| **S3 Archival** | Long-term storage with Object Lock | ⚠️ Deprecated control-plane event-store service (F11); it does not start and is not maintained |

---

## Security Guarantees

AEGIS-T2A implements defense-in-depth security across every layer:

### Core Security Features

| Feature | Protection | Implementation |
|---------|------------|----------------|
| **Hash-Chained Audit** | Tamper-evident logging (see Chain Verification) | SHA-256 chain; each event Ed25519-signed, signatures re-verified by `GET /audit/verify` |
| **Memory Isolation** | Cross-tenant data separation | HKDF-SHA256 cryptographic namespaces |
| **Runtime Policy Enforcement** | Policy decision per intent at the gateway (`aegis.gateway`) and per workflow step just before it runs (`aegis.step`) | Fails closed when OPA is unavailable. Covers workflow steps; other outbound paths are listed in `docs/enterprise/execution-paths.md` |
| **Compensation Validation** | Safe rollback verification | Semantic matching before execution |
| **Blast Radius Analysis** | Quantitative impact assessment | 15+ risk metrics per operation |
| **Deterministic Replay** | SOC 2 CC7.2 compliance | Prompt/response capture + replay engine |

### Enterprise Control Plane (Optional)

For organizations requiring advanced governance. Only the identity service is maintained; the rest are deprecated (F11, see [controlplane/README.md](./controlplane/README.md)):

| Component | Capability | Benefit |
|-----------|-----------|---------|
| **Identity Service** | Agent registration with DID, PKI, SPIFFE/SPIRE | Workload identity and mTLS |
| **Event Store** | ⚠️ Deprecated: audit log with S3 Object Lock (does not start) | — |
| **Policy Engine** | OPA-based policy enforcement | Fine-grained authorization |
| **Autonomy Manager** | Time-limited leases with TTL | Controlled autonomous operation |
| **Approval System** | Multi-level escalation workflows | Human oversight for high-risk actions |
| **Universal Automation Platform** | Industry-agnostic task definitions, queueing, and secure integrations | Scalable AI co-worker automation with human oversight |

### Security Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                      SECURITY LAYERS                            │
├─────────────────────────────────────────────────────────────────┤
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────────────────┐ │
│  │   Intent    │  │   Policy    │  │   Confidence-Aware     │ │
│  │   Gateway   │→ │   Engine    │→ │   Parser (≥8/10)       │ │
│  └─────────────┘  └─────────────┘  └─────────────────────────┘ │
├─────────────────────────────────────────────────────────────────┤
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────────────────┐ │
│  │   Plan      │  │  Blast     │  │   Compensation         │ │
│  │  Generator  │→ │  Radius    │→ │   Validator            │ │
│  └─────────────┘  └─────────────┘  └─────────────────────────┘ │
├─────────────────────────────────────────────────────────────────┤
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────────────────┐ │
│  │  Runtime    │  │  Circuit   │  │   DLP Memory           │ │
│  │  Interceptor│→ │  Breakers  │→ │   Filter               │ │
│  └─────────────┘  └─────────────┘  └─────────────────────────┘ │
├─────────────────────────────────────────────────────────────────┤
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────────────────┐ │
│  │  Audit     │  │  Queryable │  │   Deterministic        │ │
│  │  Ledger    │→ │  Index     │→ │   Replay Engine        │ │
│  └─────────────┘  └─────────────┘  └─────────────────────────┘ │
└─────────────────────────────────────────────────────────────────┘
```

### Key Security Properties

- **Fail-closed policy decision** — If OPA is unreachable, times out or errors, the gateway denies the intent. This is one decision per intent, not a per-step check during execution
- **Zero Cross-Tenant Access** — Cryptographic memory isolation prevents data leaks
- **25+ DLP Patterns** — Automatic detection of SSN, credit cards, AWS keys, passwords
- **Parameter Drift Detection** — >30% drift from baseline triggers automatic block
- **Signed, hash-chained audit trail** — Every audit event is Ed25519-signed and hash-chained; the log is append-only by API, and verification of signatures and content is still to come (WS1 E1)

---

## Architecture

```mermaid
flowchart TB
    subgraph Channels["📱 Input Channels"]
        WEB[Web Dashboard]
        CLI[Terminal CLI]
        TG[Telegram]
        WA[WhatsApp]
        SLACK[Slack]
        API[REST API]
    end

    subgraph LLM["🧠 LLM Providers"]
        ANTH[Anthropic Claude]
        OAI[OpenAI GPT]
        OR[OpenRouter]
        OLL[Ollama Local]
    end

    subgraph Gateway["🔐 Intent Gateway"]
        PARSE[Confidence-Aware Parser]
        POLICY[Policy Engine]
        DISAMB[Disambiguation Engine]
    end

    subgraph Planning["📋 Planning Layer"]
        PLANNER[Plan Generator]
        BLAST[Blast Radius Analyzer]
        COMP_VAL[Compensation Validator]
        SIM[Simulation Engine]
    end

    subgraph Security["🛡️ Security Layer"]
        RUNTIME[Runtime Interceptor]
        GUARD[LLM Guardrails]
        MEMORY[Memory Isolation]
        DLP[DLP Filter]
    end

    subgraph Execution["⚡ Execution Layer"]
        TEMPORAL[Temporal Workflows]
        EXECUTOR[Sandboxed Executor]
        CHECKPOINT[Checkpoint Manager]
    end

    subgraph Integrations["🔌 Integrations"]
        CATALOG[Integration Catalog]
        ZAPIER[Zapier MCP Bridge]
        AWS[AWS]
        AZ[Azure]
        GCP[GCP]
        K8S[Kubernetes]
        DOCKER[Docker]
        SSH[SSH]
        GH[GitHub]
    end

    subgraph Audit["📊 Audit & Compliance"]
        LEDGER[Hash-Chain Ledger]
        REPLAY[Replay Engine]
        FORENSIC[Queryable Audit Index]
        COMPLY[RoPA + DPIA Templates]
    end

    subgraph Approval["✅ Human Approval"]
        AUTO[Auto-Approve<br/>Low Risk]
        ASYNC[Async Approve<br/>Medium Risk]
        SYNC[Multi-Signer<br/>High Risk]
    end

    subgraph ControlPlane["🏢 Enterprise Control Plane"]
        CP_ID[Identity Service<br/>:8000]
        CP_EVT[Event Store<br/>:8001]
        CP_POL[Policy Engine<br/>:8002]
        CP_AUT[Autonomy Manager<br/>:8003]
        CP_APP[Approval System<br/>:8004]
        CP_UAP[Universal Automation Platform<br/>:8005]
    end

    subgraph Observability["📈 Observability"]
        OTEL[OpenTelemetry Tracing]
        METRICS[Prometheus-format metrics]
        LOGS[Structured Logs]
    end

    subgraph Controls["🎛️ Deployment Controls"]
        FLAGS[Feature Flags]
    end

    %% Flow connections
    Channels --> API
    API --> Gateway
    Gateway <--> LLM
    Gateway --> Planning
    Planning --> Approval
    Approval --> Security
    Security --> Execution
    Execution --> Integrations
    Gateway --> CP_POL
    Gateway --> CP_ID
    Planning --> CP_APP
    Security --> CP_AUT
    Execution --> CP_UAP
    CP_UAP --> Integrations

    %% Audit connections
    Gateway --> Audit
    Planning --> Audit
    Execution --> Audit
    CP_EVT --> Audit
    CP_UAP --> Audit

    %% Observability + controls
    Gateway --> Observability
    Planning --> Observability
    Execution --> Observability
    CP_UAP --> Observability
    FLAGS -.-> Execution

    classDef channel fill:#e3f2fd,stroke:#1565c0
    classDef llm fill:#f3e5f5,stroke:#7b1fa2
    classDef gateway fill:#fff3e0,stroke:#ef6c00
    classDef planning fill:#e8f5e9,stroke:#2e7d32
    classDef security fill:#ffebee,stroke:#c62828
    classDef execution fill:#fce4ec,stroke:#ad1457
    classDef adapter fill:#e0f2f1,stroke:#00695c
    classDef audit fill:#eceff1,stroke:#37474f
    classDef approval fill:#fff8e1,stroke:#f57f17
    classDef observability fill:#ede7f6,stroke:#512da8
    classDef controls fill:#f3f4c5,stroke:#827717
    classDef controlplane fill:#e8eaf6,stroke:#1a237e

    class WEB,CLI,TG,WA,SLACK,API channel
    class ANTH,OAI,OR,OLL llm
    class PARSE,POLICY,DISAMB gateway
    class PLANNER,BLAST,COMP_VAL,SIM planning
    class RUNTIME,GUARD,MEMORY,DLP security
    class TEMPORAL,EXECUTOR,CHECKPOINT execution
    class CATALOG,ZAPIER,AWS,AZ,GCP,K8S,DOCKER,SSH,GH adapter
    class LEDGER,REPLAY,FORENSIC,COMPLY audit
    class AUTO,ASYNC,SYNC approval
    class OTEL,METRICS,LOGS observability
    class FLAGS controls
    class CP_ID,CP_EVT,CP_POL,CP_AUT,CP_APP,CP_UAP controlplane
```

---

## 📐 Architecture Diagrams

Derived from the codebase. Status markers match the three-tier table above: **✅ in-app**, **🐳 control-plane service**, **📋 planned**.

### 1. Governed request spine — one request through the three tiers

```mermaid
flowchart TB
    subgraph T1 ["TIER 1 — Identity & Zero-Trust"]
        ID["SPIFFE-format workload ID<br/>spiffe://aegis-t2a.local/...<br/>✅ in-app · SPIRE Workload API stubbed 📋"]
        ATTEST["Workload / node attestation<br/>Docker · K8s · Unix · AWS · Azure · GCP<br/>✅ in-app"]
        SCOPE["Scopes + NHI lifecycle<br/>read → write → execute → admin<br/>✅ in-app"]
    end
    subgraph T2 ["TIER 2 — LLM Security & Control"]
        GW["Intent Gateway<br/>confidence-aware parser, disambiguation<br/>✅ in-app"]
        POL["Policy Engine<br/>OPA HTTP decision · fail closed, no fallback<br/>✅ in-app (OPA server is 🐳)"]
        PLAN["Planner<br/>blast-radius analysis, compensation validation<br/>✅ in-app"]
        APPR["Approval gate<br/>risk-based: auto / async / multi-signer<br/>✅ in-app · service is 🐳"]
        AUT["Autonomy leases (levels 0–5, TTL)<br/>✅ in-app"]
        TEMP["Temporal durable workflows<br/>✅ real client + worker"]
        EXEC["Sandboxed executor<br/>payload guard, path blocklist, DLP filter, idempotency<br/>✅ in-app"]
    end
    subgraph T3 ["TIER 3 — Compliance & Audit"]
        LED["Hash-chained audit ledger<br/>SHA-256 chain, Ed25519-signed events<br/>(signatures not yet re-verified)<br/>✅ in-app"]
        IDX["Queryable audit index + replay engine<br/>✅ in-app"]
        SOC["SOC 2 reporter<br/>control mappings — not a certification<br/>✅ in-app"]
        ARCH["S3/MinIO archival with Object Lock<br/>⚠️ deprecated event-store service"]
    end

    ID --> ATTEST --> SCOPE
    SCOPE --> GW
    GW --> POL
    POL --> PLAN
    PLAN --> APPR
    APPR --> AUT
    AUT --> TEMP
    TEMP --> EXEC
    EXEC --> LED
    LED --> IDX
    IDX --> SOC
    LED --> ARCH
    GW --> LED
    PLAN --> LED

    classDef t1 fill:#e3f2fd,stroke:#1565c0
    classDef t2 fill:#fff3e0,stroke:#ef6c00
    classDef t3 fill:#e8f5e9,stroke:#2e7d32
    class ID,ATTEST,SCOPE t1
    class GW,POL,PLAN,APPR,AUT,TEMP,EXEC t2
    class LED,IDX,SOC,ARCH t3
```

### 2. Governed action pipeline — how one risky action is executed

```mermaid
sequenceDiagram
    actor User
    participant GW as Intent Gateway
    participant ID as Identity
    participant PE as Policy Engine
    participant OPA as OPA server (compose 🐳)
    participant AP as Approval gate
    participant TW as Temporal workflow
    participant EX as Sandboxed executor
    participant AU as Audit ledger

    User->>GW: natural-language intent
    GW->>ID: issue workload identity
    ID-->>GW: spiffe://aegis-t2a.local/... (locally generated)
    GW->>PE: authorize(intent, context)
    PE->>OPA: POST /v1/data decision (HTTP)
    OPA-->>PE: allow / deny / approval_required (or error)
    alt deny, OPA unreachable or policy error
        PE-->>GW: deny — fail closed (no local fallback)
        GW->>AU: append denied event
    else approval required
        PE->>AP: route by risk level
        AP->>User: async / multi-signer approval request
        User->>AP: approve / reject
        AP-->>GW: approved plan (or rejection)
    end
    GW->>TW: start durable workflow
    TW->>EX: execute tool call
    EX->>EX: DLP scan · sandbox guard · idempotency check
    EX-->>TW: result + compensation plan
    TW-->>GW: durable result (retried across crashes)
    GW->>AU: append hash-chained, signed event
```

### 3. Three-tier component map

```mermaid
flowchart TB
    subgraph T1 ["TIER 1 — Identity & Zero-Trust Foundation"]
        direction TB
        A1["SPIFFE-format identity ✅"]
        A2["Workload attestation ✅"]
        A3["Node attestation ✅"]
        A4["Workload IAM ✅"]
        A5["Scopes · NHI lifecycle · genealogy ✅"]
        A6["SPIRE SVID issuance 📋 stubbed"]
    end
    subgraph T2 ["TIER 2 — LLM Security & Control Plane"]
        direction TB
        B1["Intent Gateway ✅"]
        B2["Prompt-injection detection ✅"]
        B3["Policy engine (OPA, fail closed) ✅"]
        B4["Approvals · autonomy leases ✅"]
        B5["Temporal durable workflows ✅"]
        B6["Sandboxed executor · DLP ✅"]
        B7["Rate limiting · circuit breakers ✅"]
    end
    subgraph T3 ["TIER 3 — Compliance & Audit"]
        direction TB
        C1["Hash-chained ledger ✅"]
        C2["Queryable index + replay ✅"]
        C3["SOC 2 reporter ✅ (mappings)"]
        C4["Chain verification ✅"]
        C5["S3/MinIO archival 🐳"]
    end
    T1 --> T2
    T2 --> T3
    T1 -.->|"identity bound to every<br/>audit event"| T3

    classDef ok fill:#e8f5e9,stroke:#2e7d32
    classDef cp fill:#e8eaf6,stroke:#1a237e
    classDef plan fill:#fff3e0,stroke:#ef6c00
    class A1,A2,A3,A4,A5,B1,B2,B3,B4,B5,B6,B7,C1,C2,C3,C4 ok
    class C5 cp
    class A6 plan
```

### 4. Governance choke points — where execution can be halted

Every arrow into a ⛔ node is an enforcement point: a denial stops the request, and every decision lands in the audit ledger.

```mermaid
flowchart LR
    IN(["user intent"])
    G1{{"⛔ Identity gate<br/>SPIFFE ID + attestation<br/>✅ in-app"}}
    G2{{"⛔ Policy decision<br/>OPA HTTP · no fallback<br/>fail closed, once per intent ✅ in-app"}}
    G3{{"⛔ Approval gate<br/>auto / async / multi-signer<br/>✅ in-app"}}
    G4{{"⛔ Pre-execution guard<br/>sandbox · DLP · idempotency<br/>✅ in-app"}}
    EX(["tool execution<br/>via Temporal workflow"])
    G5{{"⛔ Post-execution audit<br/>hash-chained, Ed25519-signed event<br/>✅ in-app"}}
    OUT(["audited outcome"])
    DENY(["halted — audit event recorded"])

    IN --> G1 --> G2 --> G3 --> G4 --> EX --> G5 --> OUT
    G1 -.->|"deny"| DENY
    G2 -.->|"deny"| DENY
    G3 -.->|"reject"| DENY
    G4 -.->|"block"| DENY

    classDef gate fill:#ffebee,stroke:#c62828
    class G1,G2,G3,G4,G5 gate
```

### 5. Deployment topology — main app vs. control plane

```mermaid
flowchart TB
    subgraph APP ["Main app — Node/TypeScript (in-process)"]
        direction TB
        GW2["Intent Gateway + planner ✅"]
        PE2["Policy engine<br/>OPA HTTP client, fail closed ✅"]
        TWW["Temporal client + worker<br/>durable workflows ✅"]
        AUD2["Hash-chained audit ledger ✅"]
        ST["State: better-sqlite3<br/>dev/reference — Postgres 📋 for production"]
        CA["Cache: node-cache, in-process<br/>Redis 📋 not implemented"]
        SEC["Secrets: custom module<br/>Vault is 🐳-only"]
        FE["Static HTML/JS dashboard"]
    end
    subgraph CP ["Control plane — docker-compose (optional)"]
        direction TB
        PG[("PostgreSQL 15 ✅<br/>service — not wired to main app")]
        OPA2["OPA server :8181 ✅"]
        VAULT["Vault (dev mode) ✅<br/>service — not wired to main app"]
        MINIO[("MinIO S3 ✅")]
        ID2["Identity service :8000"]
        EVT2["Event store :8001"]
        POL2["Policy engine :8002"]
        AUT2["Autonomy manager :8003"]
        APP2["Approval system :8004"]
        UAP["Automation platform :8005"]
        SPK["SPIRE server manifests 📋"]
    end

    PE2 -- "HTTP decision (when deployed)" --> OPA2
    AUD2 -- "export (via service)" --> EVT2
    EVT2 --> PG
    EVT2 --> MINIO
    ID2 --> VAULT
    ID2 --> PG
    SPK -.->|"not wired — SVID client stubbed 📋"| ID2

    classDef dev fill:#fff3e0,stroke:#ef6c00
    classDef live fill:#e8f5e9,stroke:#2e7d32
    class ST,CA,SEC,SPK dev
    class PG,OPA2,VAULT,MINIO live
```

---

## System Flow

```mermaid
sequenceDiagram
    participant U as User
    participant G as Gateway
    participant P as Parser
    participant PL as Planner
    participant S as Security
    participant A as Approver
    participant E as Executor
    participant AU as Audit

    U->>G: "Deploy my-app to staging"
    G->>P: Parse Intent
    P->>P: Confidence Check (≥8/10?)

    alt Low Confidence
        P->>U: Request Disambiguation
        U->>P: Clarified Intent
    end

    P->>G: Typed Intent
    G->>G: Policy Validation
    G->>PL: Generate Plan
    PL->>PL: Blast Radius Analysis
    PL->>PL: Validate Compensations

    alt High Risk
        PL->>A: Request Approval
        A->>PL: Approve/Reject
    end

    PL->>S: Runtime Policy Check
    S->>S: Circuit Breaker OK?
    S->>S: Parameter Drift Check
    S->>E: Execute Steps

    loop Each Step
        E->>E: DLP Scan
        E->>E: Execute in Sandbox
        E->>AU: Record + Sign
    end

    E->>U: Result
    AU->>AU: Hash-Chain Commit
```

---

## Project Structure

```
aegis-t2a/
├── src/                         # Main application
│   ├── core/                    # Core infrastructure
│   │   ├── memory-isolation/    # HKDF-SHA256 namespace isolation
│   │   └── runtime-guard/       # Policy interceptors, circuit breakers
│   ├── gateway/                 # Intent parsing, policy engine
│   │   └── confidence-aware-parser.ts
│   ├── planner/                 # Plan generation
│   │   ├── compensation-feasibility-validator.ts
│   │   └── blast-radius-analyzer.ts
│   ├── simulation/              # Dry-run and risk analysis
│   ├── workflow/                # Durable workflow engine
│   ├── executor/                # Sandboxed tool execution
│   ├── audit/                   # Audit ledger
│   │   ├── queryable-audit-index.ts
│   │   └── replay/              # Deterministic replay engine
│   ├── registry/                # Tool/adapter registry
│   ├── secrets/                 # Ephemeral credentials
│   ├── api/                     # REST API server
│   ├── cli/                     # Command-line interface
│   ├── channels/                # Telegram, WhatsApp, Slack
│   └── providers/               # LLM and cloud providers
├── controlplane/                # Enterprise control plane (optional)
│   ├── identity_service/        # Agent identity and PKI
│   ├── eventstore/              # Event logging (deprecated, F11)
│   ├── policyengine/            # OPA policy enforcement
│   ├── autonomy/                # Lease-based autonomy control
│   ├── approval/                # Human approval workflows
│   └── docker-compose.yml       # Infrastructure orchestration
├── frontend/
│   ├── index.html               # Web dashboard
│   ├── css/                     # Stylesheets
│   └── js/                      # Frontend modules
├── tests/
│   └── security/                # Security component tests
├── docs/
│   └── constraints/             # System constraint documentation
└── config/                      # Configuration files
```

---

## Configuration

### Essential Environment Variables

```bash
# Server
PORT=3000
# AEGIS_LISTEN_HOST=127.0.0.1    # an IP address to listen on; unset: every interface of the machine
NODE_ENV=production

# LLM Provider (choose one)
LLM_PROVIDER=anthropic           # anthropic | openai | openrouter | ollama | gemini (intents and plans)
INTENT_HEURISTIC_FALLBACK=false  # true: keyword parsing + forced approval when the model fails
ANTHROPIC_API_KEY=sk-ant-...
OPENAI_API_KEY=sk-...
OPENROUTER_API_KEY=sk-or-...
OLLAMA_BASE_URL=http://localhost:11434
OLLAMA_MODEL=llama3.2           # Auto-discovered from Ollama

# Cloud Providers (optional)
AWS_ACCESS_KEY_ID=AKIA...
AWS_SECRET_ACCESS_KEY=...
AZURE_TENANT_ID=...
GCP_PROJECT_ID=...

# Security — API tokens (production: RS256/ES256 from your identity provider)
JWT_ALGORITHM=RS256
JWT_PUBLIC_KEY_FILE=/run/secrets/idp-public.pem
JWT_ISSUER=https://idp.example.mil/realms/aegis
JWT_AUDIENCE=aegis-t2a
CORS_ORIGINS=                             # comma-separated; empty = same origin only
AEGIS_KEK_FILE=/run/secrets/aegis-kek   # 64 hex chars; then: npm run cli -- keys init

# Tool egress: allowlist on by default; metadata/link-local always blocked
SANDBOX_ALLOWED_DOMAINS=api.github.com,*.corp.example
# The /build app builder is off unless enabled
# FEATURE_FLAGS_JSON={"builder":true}

# Enterprise Security (optional)
MEMORY_ISOLATION_ENABLED=true
RUNTIME_POLICY_ENFORCEMENT=true
DETERMINISTIC_REPLAY_ENABLED=true
```

### Configuration File

Create `config/aegis.json` for advanced settings:

```json
{
  "security": {
    "confidenceThreshold": 8,
    "maxBlastRadiusScore": 70,
    "requireApprovalAbove": "medium",
    "dlpEnabled": true,
    "memoryIsolation": true
  },
  "execution": {
    "maxRetries": 3,
    "checkpointInterval": "1m",
    "compensationTimeout": "5m"
  },
  "audit": {
    "retentionDays": 365
  }
}
```

---

## API Reference

### Authentication

Every endpoint except `GET /api/v1/health` needs `Authorization: Bearer <jwt>`.
The token's `sub` is the caller's identity (the API ignores `X-User-Id` and any
`approverId` in a body) and its `roles` claim grants access:

| Role | Can |
|------|-----|
| `operator` | create intents, plan, simulate, execute, cancel; read intents/plans/workflows, registry and integrations |
| `approver` | approve or reject workflows (never their own request); read intents/plans/workflows, registry and integrations |
| `assessor` | read audit events, chain verification, compliance controls, RoPA and DPIA; read intents/plans/workflows |
| `policy_author` | propose a change to the tenant's own release policy (governed release); cannot approve one |
| `admin` | everything, including settings, feature flags, metrics, cloud, channels and builds (once the tenant registry is in use, installation settings need `AEGIS_HOST_OPERATORS`) |

Missing or invalid tokens get `401`; a token without a needed role gets `403`.
In production AEGIS accepts only RS256 or ES256 tokens verified against
`JWT_PUBLIC_KEY_FILE`, with `JWT_ISSUER` and `JWT_AUDIENCE` checked, and refuses
to start with HS256. EdDSA tokens are not supported yet: the JWT library in use
(jsonwebtoken 9) cannot verify them. In development, mint an HS256 token with
`npm run cli -- token issue --sub you --role operator` and paste it into
Settings → Advanced → API Access Token in the dashboard.

**Sign-in through an OpenID Connect provider.** Set `OIDC_ISSUER_URL` and
`JWT_AUDIENCE` and AEGIS verifies RS256 or ES256 tokens against the keys the
provider publishes, chosen by the token's key id, so the provider can rotate
keys without a restart. It checks issuer, audience and expiry, reads only the
provider's public discovery document and key set (through the host
allowlist), and never holds a signing key. `OIDC_ROLES_CLAIM` and
`OIDC_SUBJECT_CLAIM` say where your provider puts roles and the principal id.
For an air-gapped installation, `OIDC_JWKS_FILE` names a copy of the key set
and nothing is fetched. To try it without a provider:
`npm run cli -- token local-issuer --sub you --role operator` runs a local
test issuer and prints a token and the two settings to start AEGIS with.
This has been tested against that local issuer only, not against a real
provider.

**Tenants.** Once the tenant registry holds anyone, every caller must be a
registered user of a tenant, sees only that tenant's intents, plans,
workflows, audit events and records of processing, and needs each role from
the registry as well as the token. Installation-wide routes (settings,
feature flags, cloud and channel connections, builds, metrics) are then only
for the principals named in `AEGIS_HOST_OPERATORS`. A tenant can tighten the release policy for itself (a release
freeze, a cost limit): a policy author proposes the change and a different
administrator approves it. Tenant isolation is not
complete; `docs/enterprise/tenant-isolation.md` lists what is scoped, with
the test for each, and what is not.

### Core Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/health` | System health check |
| `POST` | `/api/v1/intents` | Create intent from natural language |
| `GET` | `/api/v1/intents/:id` | Get intent details |
| `POST` | `/api/v1/intents/:id/plan` | Generate execution plan |
| `GET` | `/api/v1/plans/:id` | Get plan with blast radius |
| `POST` | `/api/v1/plans/:id/simulate` | Simulate execution |
| `POST` | `/api/v1/plans/:id/execute` | Execute plan |
| `GET` | `/api/v1/workflows/:id` | The workflow, and each send of each step with how it ended and a declared write's provider receipt |
| `POST` | `/api/v1/workflows/:id/approve` | Approve or reject a workflow that is waiting for approval |
| `POST` | `/api/v1/workflows/:id/cancel` | Cancel a workflow that has not started, waits for approval or is running; nothing is undone. Refused for a held or ended one |
| `GET` | `/api/v1/workflows/held` | Workflows held because a write was sent and its outcome is not known (your tenant's) |
| `POST` | `/api/v1/workflows/:id/resolve-step` | Record what a second person found about such a write: it happened, or it did not |
| `POST` | `/api/v1/workflows/:id/resume` | Resume a workflow held because the audit record of a completed write is missing; the record is written first |
| `GET` | `/api/v1/tenant/model-usage` | Your tenant's measured model usage (tokens as reported by providers) |

### Audit & Forensics

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/audit/events` | Query audit events |
| `GET` | `/api/v1/audit/verify` | Verify chain integrity; `?from=<event id>&to=<event id>` checks a part of it |
| `GET` | `/api/v1/audit/checkpoint` | A signed checkpoint of the whole ledger, to keep outside the database (installation operators with the `admin` role) |
| `POST` | `/api/v1/audit/checkpoint/check` | Whether the ledger still holds everything a checkpoint covers; body `{ "checkpoint": … }` (same callers) |
| `GET` | `/api/v1/audit/forensic/:workflowId` | Generate forensic report |
| `POST` | `/api/v1/audit/replay` | Replay execution |

### Settings & Discovery

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/settings/llm/models` | List available LLM models |
| `GET` | `/api/v1/settings/ollama/discover` | Discover Ollama models |
| `POST` | `/api/v1/test/llm` | Test LLM connection |
| `POST` | `/api/v1/test/cloud` | Validate cloud credentials |
| `GET` | `/api/v1/registry/adapters` | List tool adapters |
| `GET` | `/api/v1/integrations/search` | Search integration catalog |
| `GET` | `/api/v1/integrations/health` | Integration health status |
| `GET` | `/api/v1/compliance/controls` | Catalog frameworks and controls, each with the AEGIS rules mapped to it (`?framework=<catalog id>`) |
| `GET` | `/api/v1/compliance/gaps` | Leaf controls no AEGIS rule covers, per framework (`?framework=<catalog id>`) |
| `GET` | `/api/v1/feature-flags` | List feature flags |
| `GET` | `/api/v1/metrics` | Prometheus-format metrics endpoint |

### Example: Create and Execute Intent

```bash
# Development token (production: get one from your identity provider)
TOKEN=$(npm run -s cli -- token issue --sub user-123 --role operator)
AUTH="Authorization: Bearer $TOKEN"

# Create intent
INTENT=$(curl -s -X POST http://localhost:3000/api/v1/intents \
  -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"text": "Create an S3 bucket named my-data-bucket in us-east-1"}')

INTENT_ID=$(echo $INTENT | jq -r '.intentId')

# Generate plan
PLAN=$(curl -s -X POST -H "$AUTH" http://localhost:3000/api/v1/intents/$INTENT_ID/plan)
PLAN_ID=$(echo $PLAN | jq -r '.planId')

# Review blast radius
curl -s -H "$AUTH" http://localhost:3000/api/v1/plans/$PLAN_ID | jq '.blastRadius'

# Execute (auto-approves if low risk)
curl -s -X POST -H "$AUTH" http://localhost:3000/api/v1/plans/$PLAN_ID/execute
```

---

## Enterprise Features

### SOC 2 Compliance Reporting

Generate automated compliance reports for auditors:

```typescript
import { getSOC2Reporter } from 'aegis-t2a';

const reporter = getSOC2Reporter();

const report = await reporter.generateReport({
  start: new Date('2025-01-01'),
  end: new Date('2025-12-31'),
});

console.log(`Overall Compliance: ${report.overallCompliance}%`);
console.log(`Compliant Criteria: ${Object.values(report.criteria).filter(c => c.compliant).length}/5`);
console.log(`Findings: ${report.findings.length}`);

// Export for auditors
const json = reporter.exportToJSON(report);
const summary = reporter.generateExecutiveSummary(report);
```

### Control-Plane Event Store (deprecated)

> ⚠️ This client talks to the control-plane event-store service, which is deprecated (F11) and does not start. The in-app audit ledger is `src/audit/`.

Append events to the event store:

```typescript
import { getEventStoreClient } from 'aegis-t2a';

const eventStore = getEventStoreClient();

// Log an action
await eventStore.appendEvent({
  eventType: 'workflow.executed',
  actorId: 'agent-123',
  actorType: 'agent',
  workflowId: 'wf-456',
  action: 'execute_terraform_apply',
  resource: 'arn:aws:ec2:us-east-1:*',
  success: true,
});

// Verify chain integrity
const verification = await eventStore.verifyChain('event-1', 'event-1000');
console.log(`Chain valid: ${verification.valid}`);

// Export events for forensic analysis
const events = await eventStore.query({ limit: 100 });
console.log(`Events: ${events.length}`);
```

### Policy-Based Access Control

Define and enforce OPA policies:

```typescript
import { getPolicyEngineClient, PolicyVerdict } from 'aegis-t2a';

const policyEngine = getPolicyEngineClient();

// Create a policy
await policyEngine.createPolicy({
  name: 'Production Database Protection',
  rego: `
    package aegis

    default verdict = "allow"

    verdict = "deny" {
      input.resource == "prod-database"
      input.action == "delete"
      input.context.environment == "production"
    }
  `,
  priority: 500,
});

// Evaluate
const result = await policyEngine.evaluate({
  workflowId: 'wf-789',
  action: 'delete',
  resource: 'prod-database',
  actor: { id: 'agent-123', type: 'agent' },
  context: { environment: 'production', riskScore: 85 },
});

if (result.verdict === PolicyVerdict.DENY) {
  console.log(`Blocked: ${result.reason}`);
}
```

---

## Development

```bash
# Development mode with hot reload
npm run dev

# Run all tests
npm test

# Run security tests
npm test -- tests/security

# Type checking
npm run typecheck

# Lint
npm run lint

# Build for production
npm run build
```

### Testing Security Components

```bash
# Memory isolation tests
npm test -- tests/security/enterprise-security.test.ts

# Phase 2 security tests
npm test -- tests/security/phase2-components.test.ts
```

> **Test status (measured 2026-12-28):** TypeScript 1635 passed, 2 skipped (they need a FIPS provider); `tsc --noEmit` 0 errors; lint 0 errors (82 warnings); Rego 207/207 with 100% rule coverage; control-plane Python 24/24. No Temporal service was available, so nothing was run against one. [PLAN.md](./PLAN.md) records the counts for each finished task. CI (`.github/workflows/ci.yml`) runs the TypeScript suite, the Rego tests with a 100% rule-coverage gate, and the control-plane Python tests.

---

## Constraint Documentation

Detailed system constraints are documented in [`docs/constraints/`](./docs/constraints/):

- [Failure Modes](./docs/constraints/FAILURE_MODES.md) — Fault tolerance and recovery
- [Human Override](./docs/constraints/HUMAN_OVERRIDE.md) — Approval workflow semantics
- [Observability](./docs/constraints/OBSERVABILITY.md) — Audit and tracing requirements
- [Rollback](./docs/constraints/ROLLBACK.md) — Compensation and recovery strategies

---

## License

No license has been chosen yet, and the repository has no `LICENSE` file. Until one is added, no license is granted. (Earlier versions of this README showed an MIT badge without a license file.)

---

<div align="center">

**Built with defense-in-depth security for enterprise automation.**

[Documentation](./docs/) · [API Reference](#api-reference) · [Report Issue](https://github.com/ekuelkpodar/aegis-t2a/issues)

</div>
