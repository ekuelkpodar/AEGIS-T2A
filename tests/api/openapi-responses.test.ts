/**
 * Enterprise M8: a response the reference describes is the response the
 * server gives. Every route that says what it answers is called here on a
 * running server, and the real answer is parsed with the schema the route
 * names. A route that names a response schema and has no call here fails
 * this test, so a description cannot be added without being checked.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getExecutor } from '../../src/executor/index.js';
import { spawnSync } from 'node:child_process';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer } from '../../src/api/server.js';
import { issueDevToken, resolveAuthSettings, type AuthSettings, type Role } from '../../src/api/auth.js';
import { BadRequestAnswerSchema, buildOpenApi, ForbiddenAnswerSchema, RoleRefusalSchema, routeFacts, TenancyRefusalSchema, UnauthorizedAnswerSchema } from '../../src/api/openapi.js';
import { createRouter } from '../../src/api/routes.js';
import { getConfig, resetConfig } from '../../src/core/config.js';
import { getIntegrationHealth } from '../../src/integrations/health.js';
import { execute, queryAll } from '../../src/core/database.js';
import { computePlanChecksum } from '../../src/core/crypto.js';
import { generateIntentId, generatePlanId, generateStepId } from '../../src/core/ids.js';
import { TypedIntentSchema } from '../../src/core/types.js';
import type { PlanManifest, PlanStep, StepExecutionResult } from '../../src/core/types.js';
import { WorkflowEngine } from '../../src/workflow/index.js';
import { resetPolicyDecisionPoint, setPolicyDecisionPoint } from '../../src/core/pdp.js';
import { resetReleaseService } from '../../src/release/runtime.js';
import { initializeGateway } from '../../src/gateway/index.js';
import { getLLMProvider, setActiveProvider } from '../../src/providers/llm/index.js';
import { STAND_IN_MODEL, standInModel } from '../helpers/standin-model.js';
import { initializeRegistry } from '../../src/registry/index.js';
import { getAuditLedger } from '../../src/audit/index.js';
import { ActorType, EventType } from '../../src/core/types.js';
import { parseNamedOperations, setNamedOperations } from '../../src/executor/named-operations.js';
import { importObservations } from '../../src/graph/observations.js';
import { recordModelCall } from '../../src/providers/llm/calls.js';
import { recordRateCard } from '../../src/providers/llm/rate-card.js';
import { recordModelUsage } from '../../src/providers/llm/usage.js';
import { TenantRegistry } from '../../src/release/index.js';
import { upsertPrincipal, upsertTarget } from '../../src/release/store.js';
import { ALICE, BOB, startHarness, type Harness } from '../helpers/release-harness.js';
import { ARTIFACTS } from '../helpers/release-fixture.js';

const SECRET = 'openapi-responses-test-secret-at-least-32-chars';
let harness: Harness;
let states: string[] = [];
const policyWrites: number[] = [];
const writeStates: string[] = [];
const issuedCredentials: string[] = [];
/** The workflow that ran: its id, its plan's id, and the status it ended with. */
const ran: string[] = [];
/** The workflow that is held: its id, its plan's id, its status and its one step's id. */
const heldWorkflow: string[] = [];
/** The two workflows a finding was recorded for: first the one whose write happened, then the one whose write did not. */
const resolved: string[] = [];
/** The workflow that was cancelled before it started: its id and the status it had been stored with. */
const cancelled: string[] = [];
const PROMPT_CANARY = 'CANARY-prompt-5c2e91';
const IMPORTED_BY = 'local:synthetic-importer-7f3a';
const saved: Record<string, string | undefined> = {};
/** Every environment variable `GET /cloud/status` reads. */
const CLOUD_VARIABLES = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_REGION', 'AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET', 'GCP_PROJECT_ID', 'GOOGLE_APPLICATION_CREDENTIALS'];
let server: Server;
let base: string;
let auth: AuthSettings;

/** The only model provider this test may ask. */
const model = standInModel();
/** The tool of each step the stand-in was asked to run on a resume, and how each resume was answered: status, code, steps asked so far. */
const resumedSteps: string[] = [];
const resumes: unknown[][] = [];
/** The test's own local server that stands in for an Ollama server, what it was asked, and the address configured before. */
let standInOllama: Server | undefined;
let configuredOllama: string | undefined;
const ollamaAsked: string[] = [];
/** How the cloud test refused a provider that is not one: status, then error. */
const cloudRefused: unknown[] = [];
/** How the Ollama routes refused: a delete and a read of a model the server does not have, a pull that names none, a url from the caller. */
const ollamaRefused: number[] = [];
/** What the test's own local server, standing in for a model server, was asked. */
const localAsked: string[] = [];
/** What the requester's own approval was answered with, and how many steps had been asked for by then. */
const ownApproval: number[] = [];
/** The tool of each step the stand-in step executor was asked to run. */
const stepsAsked: string[] = [];
/** How many times the stand-in was asked for the one intent submitted and planned through the API. */
const modelAsked: number[] = [];
/** The intent of the workflow that runs below, with an id as the application makes them. One model call is recorded for it. */
const RAN_INTENT = generateIntentId();

/** How each described route is called so that it succeeds: who calls it, and the path with real ids in it. */
const CALLS: Record<string, { sub?: string; roles?: Role[]; path: string; also?: string[] }> = {
  'GET /health': { path: '/health' },
  'GET /tenant/agents': { sub: 'bob', roles: ['admin'], path: '/tenant/agents' },
  'GET /compliance/controls': { sub: 'bob', roles: ['assessor'], path: '/compliance/controls', also: ['/compliance/controls?framework=owasp-llm-top10-2025'] },
  'GET /compliance/gaps': { sub: 'bob', roles: ['assessor'], path: '/compliance/gaps', also: ['/compliance/gaps?framework=owasp-llm-top10-2025'] },
  'GET /operations': { sub: 'alice', roles: ['operator'], path: '/operations', also: ['/operations?state=verified,recovered', '/operations?limit=1', '/operations?state=canceled'] },
  // The ids are filled in once the releases exist.
  'GET /operations/:operationId': { sub: 'bob', roles: ['approver'], path: '', also: [] },
  'GET /operations/outcomes': { sub: 'alice', roles: ['operator'], path: '/operations/outcomes' },
  'GET /operations/:operationId/options': { sub: 'bob', roles: ['approver'], path: '', also: [] },
  'GET /operations/:operationId/evidence': { sub: 'bob', roles: ['assessor'], path: '', also: [] },
  'GET /tenant/agents/:agentId': { sub: 'bob', roles: ['admin'], path: '/tenant/agents/recorded-agent', also: ['/tenant/agents/release-agent'] },
  'GET /tenant/agents/:agentId/credentials': { sub: 'bob', roles: ['admin'], path: '/tenant/agents/recorded-agent/credentials', also: ['/tenant/agents/release-agent/credentials'] },
  'GET /tenant/registry-events': { sub: 'bob', roles: ['admin'], path: '/tenant/registry-events' },
  'GET /delegations': { sub: 'dana.admin', roles: ['admin'], path: '/delegations' },
  'GET /tenant/proposals': { sub: 'bob', roles: ['admin'], path: '/tenant/proposals' },
  'GET /tenant/principals': { sub: 'bob', roles: ['admin'], path: '/tenant/principals' },
  'GET /tenant/targets': { sub: 'bob', roles: ['admin'], path: '/tenant/targets' },
  'GET /tenant/compliance/evidence': { sub: 'bob', roles: ['assessor'], path: '/tenant/compliance/evidence', also: ['/tenant/compliance/evidence?framework=owasp-llm-top10-2025'] },
  'GET /tenant/model-calls': { sub: 'bob', roles: ['assessor'], path: '/tenant/model-calls', also: ['/tenant/model-calls?maxCalls=1', `/tenant/model-calls?intentId=${RAN_INTENT}`, '/tenant/model-calls?from=2020-01-01&to=2020-01-02'] },
  'GET /operations/outcomes/cost': { sub: 'alice', roles: ['operator'], path: '/operations/outcomes/cost', also: ['/operations/outcomes/cost?from=2026-01-01&to=2026-01-02'] },
  'GET /tenant/audit/checkpoint': { sub: 'bob', roles: ['assessor'], path: '/tenant/audit/checkpoint' },
  'GET /approvals/inbox': { sub: 'bob', roles: ['approver'], path: '/approvals/inbox' },
  'GET /tenant/graph/workflows': { sub: 'bob', roles: ['assessor'], path: '/tenant/graph/workflows', also: ['/tenant/graph/workflows?maxWorkflows=1'] },
  'GET /tenant/audit/export': { sub: 'bob', roles: ['assessor'], path: '/tenant/audit/export' },
  // The installation's own audit reads, as one of its administrators, who belongs to no tenant.
  'GET /feature-flags': { sub: 'root.operator', roles: ['admin'], path: '/feature-flags' },
  'GET /settings': { sub: 'root.operator', roles: ['admin'], path: '/settings' },
  'GET /health/identity': { sub: 'root.operator', roles: ['admin'], path: '/health/identity' },
  'GET /channels/status': { sub: 'root.operator', roles: ['admin'], path: '/channels/status' },
  'GET /audit/checkpoint': { sub: 'root.operator', roles: ['admin'], path: '/audit/checkpoint' },
  'GET /audit/export': { sub: 'root.operator', roles: ['admin'], path: '/audit/export' },
  'GET /audit/holds': { sub: 'root.operator', roles: ['admin'], path: '/audit/holds' },
  // Verifying is answered for the caller's own tenant. Where tenants exist, nobody is answered for the whole installation.
  'GET /audit/verify': { sub: 'bob', roles: ['assessor'], path: '/audit/verify' },
  'GET /integrations/fallbacks': { sub: 'alice', roles: ['operator'], path: '/integrations/fallbacks' },
  'GET /compliance/dpia/templates': { sub: 'bob', roles: ['assessor'], path: '/compliance/dpia/templates' },
  // The id is filled in from the list once it has been answered.
  'GET /compliance/dpia/templates/:templateId': { sub: 'bob', roles: ['assessor'], path: '' },
  // The ids are filled in once the workflow has run.
  'GET /workflows/held': { sub: 'bob', roles: ['approver'], path: '/workflows/held' },
  'GET /workflows/:workflowId': { sub: 'bob', roles: ['assessor'], path: '' },
  'GET /workflows/:workflowId/model-cost': { sub: 'bob', roles: ['assessor'], path: '' },
  'GET /plans/:planId': { sub: 'bob', roles: ['assessor'], path: '' },
  'GET /compliance/ropa': { sub: 'bob', roles: ['assessor'], path: '/compliance/ropa', also: ['/compliance/ropa?tenantId=tenant-a'] },
  // The id is the second record's, the one with only what is required.
  'GET /compliance/ropa/:ropaId': { sub: 'bob', roles: ['assessor'], path: '' },
  'GET /audit/events': { sub: 'bob', roles: ['assessor'], path: '/audit/events?limit=1000', also: ['/audit/events', '/audit/events?limit=2&offset=1', '/audit/events?startTime=2020-01-01T00:00:00.000Z&endTime=2020-01-02T00:00:00.000Z'] },
  'GET /registry/adapters': { sub: 'alice', roles: ['operator'], path: '/registry/adapters' },
  // The id is filled in from the list once it has been answered.
  'GET /registry/adapters/:adapterId': { sub: 'alice', roles: ['operator'], path: '' },
  'GET /integrations/tools': { sub: 'alice', roles: ['operator'], path: '/integrations/tools', also: ['/integrations/tools?limit=1'] },
  // The id is filled in from the list once it has been answered.
  'GET /integrations/tools/:toolId': { sub: 'alice', roles: ['operator'], path: '' },
  'GET /integrations/search': { sub: 'alice', roles: ['operator'], path: '/integrations/search?q=http', also: ['/integrations/search?q=send%20notification&limit=2', '/integrations/search?q=zzzz-no-such-word'] },
  'GET /openapi.json': { sub: 'bob', roles: ['assessor'], path: '/openapi.json' },
  // Always with a provider named: without one the route reads the machine's own LLM_PROVIDER.
  'GET /settings/models': { sub: 'root.operator', roles: ['admin'], path: '/settings/models?provider=anthropic', also: ['/settings/models?provider=gemini', '/settings/models?provider=openai', '/settings/models?provider=openrouter', '/settings/models?provider=ollama', '/settings/models?provider=no-such-provider'] },
  'GET /settings/model-usage': { sub: 'root.operator', roles: ['admin'], path: '/settings/model-usage' },
  // Read with no cloud variable set, so no provider is tried.
  'GET /cloud/status': { sub: 'root.operator', roles: ['admin'], path: '/cloud/status' },
  // Read twice: by one tenant's operator and by the other's.
  'GET /integrations/health': { sub: 'alice', roles: ['operator'], path: '/integrations/health' },
  // Asked of the test's own local server, which stands in for an Ollama server.
  'GET /settings/ollama/models': { sub: 'root.operator', roles: ['admin'], path: '/settings/ollama/models' },
  'GET /settings/ollama/discover': { sub: 'root.operator', roles: ['admin'], path: '/settings/ollama/discover' },
  'GET /settings/ollama/models/:modelName': { sub: 'root.operator', roles: ['admin'], path: '/settings/ollama/models/synthetic-model:1b' },
  'GET /metrics': { sub: 'root.operator', roles: ['admin'], path: '/metrics' },
  'GET /simulations/:simulationId': { sub: 'bob', roles: ['assessor'], path: '' },
  'GET /intents/:intentId': { sub: 'bob', roles: ['assessor'], path: `/intents/${RAN_INTENT}` },
  'GET /intents/:intentId/model-cost': { sub: 'bob', roles: ['assessor'], path: `/intents/${RAN_INTENT}/model-cost`, also: ['/intents/int_answers/model-cost'] },
  'GET /tenant/model-usage/cost': { sub: 'bob', roles: ['assessor'], path: '/tenant/model-usage/cost' },
  'GET /tenant/model-usage': { sub: 'bob', roles: ['assessor'], path: '/tenant/model-usage' },
  'GET /tenant/operations': { sub: 'bob', roles: ['assessor'], path: '/tenant/operations' },
  'GET /tenant/policy': { sub: 'bob', roles: ['assessor'], path: '/tenant/policy' },
  'GET /tenant/policy/changes': { sub: 'bob', roles: ['assessor'], path: '/tenant/policy/changes' },
  'GET /tenant/graph/governance': { sub: 'bob', roles: ['assessor'], path: '/tenant/graph/governance', also: ['/tenant/graph/governance?environment=staging&maxReleases=1', '/tenant/graph/governance?environment=production'] },
  'GET /tenant/graph/observations': { sub: 'bob', roles: ['operator'], path: '/tenant/graph/observations', also: ['/tenant/graph/observations?environment=staging', '/tenant/graph/observations?environment=production'] },
  'GET /tenant/graph/services/:service/reach': { sub: 'bob', roles: ['operator'], path: '/tenant/graph/services/billing-api/reach?environment=staging',
    also: ['/tenant/graph/services/billing-api/reach?environment=staging&direction=dependencies', '/tenant/graph/services/billing-api/reach?environment=staging&maxDepth=1',
      '/tenant/graph/services/billing-api/reach?environment=staging&maxNodes=1', '/tenant/graph/services/storefront/reach?environment=staging'] },
  'GET /tenant/graph/ownership': { sub: 'bob', roles: ['assessor'], path: '/tenant/graph/ownership', also: ['/tenant/graph/ownership?environment=staging', '/tenant/graph/ownership?environment=production'] },
};

/**
 * A route whose answer comes from the policy rules themselves. The stand-in that decides policy in this test
 * holds no rules, so the real catalogs are read once with an `opa` binary (AEGIS_OPA_BIN or PATH), as the
 * offline flow test needs one. Without it the call below is reported as skipped, not passed.
 */
const opaBin = process.env['AEGIS_OPA_BIN'] ?? 'opa';
const haveOpa = spawnSync(opaBin, ['version'], { encoding: 'utf8' }).status === 0;
const NEEDS_OPA = ['GET /policy/rules'];
const readCatalog = (path: string): unknown => {
  const out = spawnSync(opaBin, ['eval', '--format=json', '-d', 'src/governance/policy/opa', `data.${path}`], { encoding: 'utf8' });
  return (JSON.parse(out.stdout) as { result: { expressions: { value: unknown }[] }[] }).result[0]!.expressions[0]!.value;
};

/** The answers to the writes that say what they answer, made in order in the setup below, by route. */
const WRITTEN: Record<string, { status: number; json: unknown }[]> = {
  'POST /workflows/:workflowId/resolve-step': [],
  'POST /workflows/:workflowId/cancel': [],
  'POST /channels/test': [],
  'POST /intents': [],
  'POST /intents/:intentId/plan': [],
  'POST /plans/:planId/execute': [],
  'POST /workflows/:workflowId/approve': [],
  'POST /workflows/:workflowId/resume': [],
  'POST /settings/test-llm': [],
  'POST /cloud/test': [],
  'POST /settings/ollama/pull': [],
  'DELETE /settings/ollama/models/:modelName': [],
  'POST /compliance/ropa': [],
  'POST /plans/:planId/simulate': [],
  'POST /operations/releases': [],
  'POST /operations/:operationId/decision': [],
  'POST /operations/:operationId/execute': [],
  'POST /operations/:operationId/reconcile': [],
  'POST /tenant/policy/changes': [],
  'POST /tenant/policy/changes/:changeId/approve': [],
  'POST /tenant/policy/changes/:changeId/reject': [],
  'PUT /tenant/principals/:principalId/roles': [],
  'POST /tenant/proposals/:proposalId/confirm': [],
  'POST /tenant/proposals/:proposalId/reject': [],
  'POST /tenant/users': [],
  'POST /feature-flags': [],
  'POST /audit/checkpoint/check': [],
  'POST /audit/holds': [],
  'POST /audit/holds/:holdId/release': [],
  'POST /delegations': [],
  'POST /delegations/:grantId/revoke': [],
  'PUT /tenant/targets': [],
  'POST /tenant/agents/:agentId/approve': [],
  'POST /tenant/agents/:agentId/activate': [],
  'POST /tenant/agents/:agentId/credentials': [],
  'POST /tenant/agents/:agentId/credentials/:credentialId/revoke': [],
  'PUT /tenant/agents': [],
  'POST /tenant/principals/:principalId/suspend': [],
  'POST /tenant/principals/:principalId/reactivate': [],
  'POST /tenant/principals/:principalId/retire': [],
};

beforeAll(async () => {
  for (const [name, value] of Object.entries({ JWT_SECRET: SECRET, RATE_LIMIT_MAX_REQUESTS: '100000', GOVERNED_RELEASE_ENABLED: 'true', AEGIS_HOST_OPERATORS: 'root.operator', RELEASE_VERIFY_WINDOW_MS: '500', RELEASE_WRITE_TIMEOUT_MS: '300', RELEASE_SERVICE_URL: undefined, RELEASE_SERVICE_TOKEN: undefined })) {
    saved[name] = process.env[name];
    if (value !== undefined) process.env[name] = value;
  }
  // The cloud routes read these, and with one set they would try the provider it names. None is set while this
  // test runs, whatever the machine holds; each is put back when it ends.
  for (const name of CLOUD_VARIABLES) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  // The release harness makes the database, seeds the synthetic registry and runs a local fixture service.
  harness = await startHarness();
  // The server's own release service is pointed at the same local fixture service and the same stand-in policy answers.
  process.env['RELEASE_SERVICE_URL'] = harness.running.url;
  process.env['RELEASE_SERVICE_TOKEN'] = harness.running.token;
  resetConfig();
  resetReleaseService();
  // The stand-in keeps deciding; only its rule catalogs are the real ones, read from the policy files.
  if (haveOpa) {
    const catalogs: Record<string, unknown> = { 'aegis.gateway.catalog': readCatalog('aegis.gateway.catalog'), 'aegis.step.catalog': readCatalog('aegis.step.catalog') };
    harness.pdp.readData = async (path: string) => catalogs[path];
  }
  setPolicyDecisionPoint(harness.pdp);
  // The application starts the intent gateway when it starts; this harness is not the application, so it does so here.
  // Before anything can ask a model: the provider is a stand-in that runs in this process and reaches nothing.
  setActiveProvider(model);
  await initializeGateway();
  // The tool adapters the application registers when it starts: rows in the database and an index in this process.
  await initializeRegistry();
  // One agent with a record beside the seeded one that has none, so both shapes of an entry are answered.
  const registry = new TenantRegistry(() => new Date());
  registry.putAgent({ sub: 'bob', roles: ['admin'] }, {
    principalId: 'recorded-agent', displayName: 'Recorded agent (synthetic)', ownerId: 'alice', scopes: [], delegators: ['alice'],
    purpose: 'Synthetic agent for the answer test', accountableTeam: 'platform',
  });
  // Two credentials issued to that agent, one of them revoked. The credentials themselves are kept to check they are not answered.
  for (const revoke of [false, true]) {
    const issued = registry.issueAgentCredential({ sub: 'bob', roles: ['admin'] }, 'recorded-agent', {});
    issuedCredentials.push(issued.credential);
    if (revoke) registry.revokeAgentCredential({ sub: 'bob', roles: ['admin'] }, 'recorded-agent', issued.record.credentialId, { reason: 'Synthetic revocation' });
  }
  // Four releases on record: one verified, one that was unhealthy and recovered, one waiting for review, one simulated.
  const approveAndRun = async (artifact: typeof ARTIFACTS.next) => {
    const { operation } = await harness.request({ artifact });
    harness.service.decide(BOB, operation.operationId, { decision: 'approved', planDigest: operation.planDigest, reason: 'Reviewed the diff' });
    return harness.service.execute(ALICE, operation.operationId);
  };
  const verified = await approveAndRun(ARTIFACTS.next);
  harness.running.fixture.setMode('unhealthy');
  const recovered = await approveAndRun(ARTIFACTS.hotfix);
  harness.running.fixture.setMode('healthy');
  const pending = (await harness.request({ artifact: ARTIFACTS.hotfix })).operation;
  const simulated = (await harness.request({ mode: 'simulated', artifact: ARTIFACTS.hotfix })).operation;
  states = [verified, recovered, pending, simulated].map((op) => op.state);
  const [first, ...rest] = [verified, recovered, pending, simulated].map((op) => `/operations/${op.operationId}`);
  CALLS['GET /operations/:operationId'] = { sub: 'bob', roles: ['approver'], path: first!, also: rest };
  CALLS['GET /operations/:operationId/evidence'] = { sub: 'bob', roles: ['assessor'], path: `${first!}/evidence`, also: rest.map((path) => `${path}/evidence`) };
  CALLS['GET /operations/:operationId/options'] = { sub: 'bob', roles: ['approver'], path: `${first!}/options`, also: rest.map((path) => `${path}/options`) };
  // Recorded decisions of tenant-a: two under a rule the catalog maps, one under a rule it does not.
  for (const policyDecision of ['aegis.step@r1/default-deny/DENY', 'aegis.step@r2/default-deny/DENY', 'none/pdp-failure/UNAVAILABLE']) {
    await getAuditLedger().record({ eventType: EventType.STEP_COMPLETED, tenantId: 'tenant-a', actorId: 'engine', actorType: ActorType.SYSTEM, action: 'step', inputs: {}, success: true, policyDecision });
  }
  // Two model calls of tenant-a: one that reported its tokens and one that did not. The canary stands in for a prompt.
  const call = { tenantId: 'tenant-a', provider: 'synthetic', model: 'synthetic-small', purpose: 'plan', actorId: 'alice', outcome: 'answered' as const, policyDecision: 'aegis.model/model-allow-approved/ALLOW' };
  recordModelCall({ ...call, messages: [{ role: 'system', content: PROMPT_CANARY }], usage: { inputTokens: 10, outputTokens: 2 }, intentId: RAN_INTENT });
  recordModelCall({ ...call, messages: [], usage: null });
  // A third call for a model no card prices, and a synthetic rate card that prices the first: one cost is priced, one is not.
  recordModelCall({ ...call, model: 'synthetic-unpriced', messages: [], usage: { inputTokens: 7, outputTokens: 7 } });
  // The same three as measured usage, which is kept apart from the call ledger.
  const used = { tenantId: 'tenant-a', provider: 'synthetic', purpose: 'plan' };
  recordModelUsage({ ...used, model: 'synthetic-small', usage: { inputTokens: 10, outputTokens: 2 } });
  recordModelUsage({ ...used, model: 'synthetic-small', usage: null });
  recordModelUsage({ ...used, model: 'synthetic-unpriced', usage: { inputTokens: 7, outputTokens: 7 } });
  // One row that belongs to no tenant: the installation's own usage.
  recordModelUsage({ tenantId: null, provider: 'synthetic', purpose: 'plan', model: 'synthetic-small', usage: { inputTokens: 3, outputTokens: 1 } });
  await recordRateCard({
    schema: 'aegis.rate-card/v1', cardId: 'synthetic-card', version: '1', currency: 'USD', effectiveFrom: '2026-01-01', source: 'Synthetic prices for the answer test',
    prices: [{ provider: 'synthetic', model: 'synthetic-small', inputPerMillionTokens: '3', outputPerMillionTokens: '15' }],
  }, 'local:test');
  // Two more services, so that billing-api has something two steps away: storefront calls checkout, which calls billing-api.
  for (const [service, calls] of [['checkout', 'billing-api'], ['storefront', 'checkout']] as const) {
    upsertTarget({
      tenantId: 'tenant-a', project: 'payments', service, environment: 'staging', owner: `${service}-owner`, accountableTeam: 'platform', adapterId: 'synthetic', adapterVersion: '1',
      allowedArtifacts: service === 'checkout' ? [{ version: '0.1.0', digest: `sha256:${'e'.repeat(64)}`, commit: 'a'.repeat(40) }] : [],
      dependencies: [{ service: calls, relation: 'calls', owner: `${calls}-team`, observedAt: new Date().toISOString() }], synthetic: true,
      // One target records where its source lives, its business service and its sensitivity; the other records none.
      ...(service === 'checkout' ? { sourceRepository: { provider: 'github' as const, owner: 'example-org', repo: 'checkout' }, businessService: 'payments', sensitivity: 'internal' } : {}),
    }, new Date().toISOString());
  }
  // Two imported observations: one with every optional field and one with none, in each state a window can have.
  const seen = new Date().toISOString();
  await importObservations({ tenantId: 'tenant-a', source: 'synthetic-catalogue', by: IMPORTED_BY, observations: [
    { externalId: 'dep/reports:billing-api', environment: 'staging', from: 'reports', to: 'billing-api', relation: 'reads from', observedAt: seen,
      validFrom: '2026-01-01T00:00:00.000Z', validUntil: '2026-06-01T00:00:00.000Z', confidence: 'declared' },
    { externalId: 'dep/ledger:billing-api', environment: 'staging', from: 'ledger', to: 'billing-api', relation: 'calls', observedAt: seen },
  ] });
  auth = resolveAuthSettings({ nodeEnv: 'test', jwtSecret: SECRET, jwtAlgorithm: 'HS256', jwtPublicKeyFile: undefined, jwtIssuer: undefined, jwtAudience: undefined });
  server = createServer(auth).listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // Two declared operations (synthetic, at a reserved example host that is never contacted); the approved change enables one.
  setNamedOperations(parseNamedOperations({ operations: [
    { id: 'orders.add_note', description: 'Add a note to an order', owner: 'ops', origin: 'https://orders.example.com', method: 'POST', path: '/notes', effect: 'write',
      parameters: { text: { type: 'string', in: 'body' } }, credential: { secret: 'orders_api_token' } },
    { id: 'orders.read_note', description: 'Read a note of an order', owner: 'ops', origin: 'https://orders.example.com', method: 'GET', path: '/notes', effect: 'read', parameters: {} },
  ] }));
  // Three policy changes, made through the API after the releases: one approved, one turned down, one waiting.
  // Two more synthetic administrators: a proposal is decided by an administrator who did not make it.
  for (const principalId of ['carol.admin', 'dana.admin']) {
    upsertPrincipal({ principalId, tenantId: 'tenant-a', kind: 'user', status: 'active', displayName: `${principalId} (synthetic)`, scopes: [], delegators: [], roles: ['admin'], synthetic: true }, new Date().toISOString());
  }
  upsertPrincipal({ principalId: 'pat.policy', tenantId: 'tenant-a', kind: 'user', status: 'active', displayName: 'Pat (synthetic)', scopes: [], delegators: [], roles: ['policy_author'], synthetic: true }, new Date().toISOString());
  const post = async (sub: string, roles: Role[], path: string, body: unknown) => {
    const res = await fetch(`${base}/api/v1${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${issueDevToken(auth, 'test', { sub, roles })}` }, body: JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as { change?: { changeId: string } } };
  };
  // The release writes, through the API and against the local fixture service only: a request and the same request
  // again; an approval; an execute that is verified; then one whose outcome is not known, and its reconciliation.
  const write = async (route: string, sub: string, roles: Role[], path: string, body: unknown) => {
    const res = await fetch(`${base}/api/v1${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${issueDevToken(auth, 'test', { sub, roles })}` }, body: JSON.stringify(body) });
    const answer = { status: res.status, json: (await res.json()) as { operation?: { operationId: string; planDigest: string; state: string } } };
    WRITTEN[route]!.push(answer);
    return answer.json.operation!;
  };
  const requestBody = (artifact: typeof ARTIFACTS.next, key: string) => ({ service: 'billing-api', environment: 'staging', artifact, agentId: 'release-agent', idempotencyKey: `answer-test-${key}` });
  const asked = await write('POST /operations/releases', 'alice', ['operator'], '/operations/releases', requestBody(ARTIFACTS.hotfix, 'first-0001'));
  await write('POST /operations/releases', 'alice', ['operator'], '/operations/releases', requestBody(ARTIFACTS.hotfix, 'first-0001'));
  await write('POST /operations/:operationId/decision', 'bob', ['approver'], `/operations/${asked.operationId}/decision`, { decision: 'approved', planDigest: asked.planDigest, reason: 'Reviewed the diff' });
  writeStates.push((await write('POST /operations/:operationId/execute', 'alice', ['operator'], `/operations/${asked.operationId}/execute`, {})).state);
  harness.running.fixture.setMode('timeout-after-accept');
  const second = await write('POST /operations/releases', 'alice', ['operator'], '/operations/releases', requestBody(ARTIFACTS.next, 'second-0002'));
  await write('POST /operations/:operationId/decision', 'bob', ['approver'], `/operations/${second.operationId}/decision`, { decision: 'approved', planDigest: second.planDigest });
  writeStates.push((await write('POST /operations/:operationId/execute', 'alice', ['operator'], `/operations/${second.operationId}/execute`, {})).state);
  harness.running.fixture.setMode('healthy');
  writeStates.push((await write('POST /operations/:operationId/reconcile', 'alice', ['operator'], `/operations/${second.operationId}/reconcile`, {})).state);

  // Two synthetic workflows whose plans name a tool the executor knows, a declared operation, and a name it has no manifest for.
  const at = new Date().toISOString();
  execute(`INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, policy_status, confidence, created_at, updated_at, tenant_id)
           VALUES ('int_answers', 'alice', 'synthetic', '{}', 'low', 'internal', '{}', 'approved', 0.9, ?, ?, 'tenant-a')`, [at, at]);
  for (const [n, steps] of [[1, [{ toolAdapter: 'http', parameters: { method: 'POST', url: 'http://127.0.0.1:9/x' } }, { toolAdapter: 'op:orders.add_note', parameters: {} }]], [2, [{ toolAdapter: 'no-such-tool', parameters: {} }]]] as const) {
    execute(`INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at, tenant_id)
             VALUES (?, 'int_answers', 1, ?, 0, 1, 'low', 0, 'x', ?, ?, 'tenant-a')`, [`pln_answers_${n}`, JSON.stringify(steps), at, at]);
    execute("INSERT INTO workflows (workflow_id, intent_id, plan_id, plan_version, status, updated_at, tenant_id) VALUES (?, 'int_answers', ?, 1, 'completed', ?, 'tenant-a')", [`wf_answers_${n}`, `pln_answers_${n}`, at]);
  }

  // Two workflows that have really run, each with a stand-in executor that touches nothing. The first is two
  // read-only steps that complete, for the intent a model call above was recorded for. The second is one write
  // whose answer the executor reports as lost, which leaves the workflow held for a person.
  const runPlan = async (intentId: string, sideEffect: boolean, stepCount: number, executor: (step: PlanStep) => StepExecutionResult, start = true, owner: [string, string] = ['alice', 'tenant-a']) => {
    const planId = generatePlanId();
    const steps: PlanStep[] = Array.from({ length: stepCount }, (_, i) => ({
      stepId: generateStepId(), planId, sequenceNumber: i, action: sideEffect ? 'write' : 'read', description: `Synthetic step ${i}`, toolAdapter: 'http',
      parameters: { method: sideEffect ? 'POST' : 'GET', url: 'http://127.0.0.1:9/synthetic' }, sideEffect, dependencies: [], requiredCapabilities: [], idempotencyKey: `idem-${planId}-${i}`,
      estimatedCost: 0, estimatedDuration: 1, riskLevel: 'low', approvalRequired: false, timeout: 1000,
    }));
    const plan: PlanManifest = { planId, intentId, version: 1, createdAt: at, updatedAt: at, steps, totalEstimatedCost: 0, totalEstimatedDuration: 1, riskLevel: 'low', approvalRequired: false, checksum: '' };
    plan.checksum = computePlanChecksum(plan);
    // The intent as the gateway stores one, so that who asked can be read from it.
    const intent = TypedIntentSchema.parse({
      intentId, userId: owner[0], timestamp: at, nlText: 'Synthetic request', actionType: sideEffect ? 'write' : 'read', riskLevel: 'low', sensitivity: 'internal',
      budget: { currency: 'USD', limit: 1, spent: 0 }, requiredCapabilities: [], sideEffect, idempotencyKey: `idem-${intentId}`, policyStatus: 'approved', approvalRequired: false, confidence: 0.9,
    });
    execute(`INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, policy_status, confidence, created_at, updated_at, tenant_id)
             VALUES (?, ?, 'Synthetic request', ?, 'low', 'internal', ?, 'approved', 0.9, ?, ?, ?)`, [intentId, owner[0], JSON.stringify(intent), JSON.stringify(intent.budget), at, at, owner[1]]);
    execute(`INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at, tenant_id)
             VALUES (?, ?, 1, ?, 0, 1, 'low', 0, ?, ?, ?, ?)`, [planId, intentId, JSON.stringify(steps), plan.checksum, at, at, owner[1]]);
    const engine = new WorkflowEngine();
    await engine.initialize();
    engine.setStepExecutor(async (step) => executor(step));
    const created = await engine.createWorkflow(plan);
    const state = start ? await engine.startWorkflow(created.workflowId, plan) : created;
    return { workflowId: created.workflowId, planId, status: state.status, stepId: steps[0]!.stepId };
  };
  const completed = await runPlan(RAN_INTENT, false, 2, (step) => ({ stepId: step.stepId, status: 'completed', outputs: { ok: true }, durationMs: 1, costIncurred: 0 }));
  ran.push(completed.workflowId, completed.planId, completed.status);
  const lost = (step: PlanStep): StepExecutionResult => ({
    stepId: step.stepId, status: 'failed', outputs: {}, error: 'outcome_uncertain: Execution timed out after 300ms; the request may have been acted on', errorCode: 'outcome_uncertain', durationMs: 1, costIncurred: 0,
  });
  const heldOne = await runPlan(generateIntentId(), true, 1, lost);
  heldWorkflow.push(heldOne.workflowId, heldOne.planId, heldOne.status, heldOne.stepId);
  // A person's finding on two more held workflows, one each way, recorded through the API by someone other than
  // the requester. Neither plan has another step, so nothing is sent: one completes, the other fails with nothing to undo.
  for (const happened of [true, false]) {
    const one = await runPlan(generateIntentId(), true, 1, lost);
    const res = await fetch(`${base}/api/v1/workflows/${one.workflowId}/resolve-step`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'bob', roles: ['approver'] })}` }, body: JSON.stringify({ happened, note: 'Synthetic finding' }) });
    WRITTEN['POST /workflows/:workflowId/resolve-step']!.push({ status: res.status, json: await res.json() });
    resolved.push(one.workflowId);
  }
  // A simulation of the completed workflow's plan, and of the plan with one write. The simulator answers each step
  // from a canned response and sends nothing.
  for (const planId of [completed.planId, heldOne.planId]) {
    const res = await fetch(`${base}/api/v1/plans/${planId}/simulate`, { method: 'POST', headers: { authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'alice', roles: ['operator'] })}` } });
    const json = (await res.json()) as { simulation?: { simulationId: string } };
    WRITTEN['POST /plans/:planId/simulate']!.push({ status: res.status, json });
    if (planId === completed.planId) CALLS['GET /simulations/:simulationId']!.path = `/simulations/${json.simulation?.simulationId}`;
  }
  // Two records of processing made through the API by a tenant admin: one with every detail and one with only what is required.
  for (const more of [{ retentionPeriod: '30 days', processingBasis: 'contract', crossBorderTransfers: true, securityMeasures: 'Synthetic measures' }, {}]) {
    const res = await fetch(`${base}/api/v1/compliance/ropa`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'dana.admin', roles: ['admin'] })}` },
      body: JSON.stringify({ systemName: 'Synthetic system', purpose: 'Answer test', dataCategories: ['synthetic'], dataSubjects: ['nobody'], recipients: ['none'], ...more }) });
    const json = (await res.json()) as { record?: { ropaId: string } };
    WRITTEN['POST /compliance/ropa']!.push({ status: res.status, json });
    CALLS['GET /compliance/ropa/:ropaId']!.path = `/compliance/ropa/${json.record?.ropaId}`;
  }
  // An intent submitted and planned through the API by an operator of the other tenant, so that this tenant's
  // model calls stay as seeded. Both steps ask a model; the provider must be the stand-in, and is checked first.
  {
    expect(getLLMProvider().name).toBe(STAND_IN_MODEL);
    const before = model.calls.length;
    const post = async (route: string, path: string, body: unknown) => {
      const res = await fetch(`${base}/api/v1${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'mallory', roles: ['operator'] })}` }, body: JSON.stringify(body) });
      const json = (await res.json()) as { intent?: { intentId: string } };
      WRITTEN[route]!.push({ status: res.status, json });
      return json;
    };
    const submitted = await post('POST /intents', '/intents', { text: 'Read the synthetic status' });
    const planned = (await post('POST /intents/:intentId/plan', `/intents/${submitted.intent?.intentId}/plan`, {})) as { plan?: { planId: string; approvalRequired: boolean } };
    modelAsked.push(model.calls.length - before);
    // Executing a plan that needs approval makes a workflow that waits and sends nothing. The route reaches the real
    // step executor only for a plan that needs none, so this is checked before the call, which is otherwise not made.
    expect(planned.plan?.approvalRequired).toBe(true);
    const waiting = planned.plan?.approvalRequired === true ? ((await post('POST /plans/:planId/execute', `/plans/${planned.plan.planId}/execute`, {})) as { workflow?: { workflowId: string } }) : {};
    // The waiting workflow is rejected through the approval route. A rejection starts nothing; an approval would start
    // the plan with the real step executor, so none is given in this test.
    const res = await fetch(`${base}/api/v1/workflows/${waiting.workflow?.workflowId}/approve`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'mallory', roles: ['approver'] })}` }, body: JSON.stringify({ decision: 'rejected', rationale: 'Synthetic rejection' }) });
    WRITTEN['POST /workflows/:workflowId/approve']!.push({ status: res.status, json: await res.json() });
    expect(getLLMProvider().name).toBe(STAND_IN_MODEL);
    // The same plan again, and this time approved, by a second synthetic person of that tenant: nobody approves
    // their own request. An approval starts the plan, so the one step executor of this process is replaced first
    // by a stand-in that sends nothing and keeps what it was asked; that it is in place is checked before the call.
    upsertPrincipal({ principalId: 'trent', tenantId: 'tenant-b', kind: 'user', status: 'active', displayName: 'trent (synthetic)', scopes: [], delegators: [], roles: ['approver'], synthetic: true }, at);
    const standInStep = vi.spyOn(getExecutor(), 'executeStep').mockImplementation(async (step) => {
      stepsAsked.push(step.toolAdapter);
      return { stepId: step.stepId, status: 'completed', outputs: { standIn: true }, durationMs: 1, costIncurred: 0 };
    });
    expect(vi.isMockFunction(getExecutor().executeStep)).toBe(true);
    const again = (await post('POST /plans/:planId/execute', `/plans/${planned.plan!.planId}/execute`, {})) as { workflow?: { workflowId: string } };
    const own = await fetch(`${base}/api/v1/workflows/${again.workflow?.workflowId}/approve`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'mallory', roles: ['approver'] })}` }, body: JSON.stringify({ decision: 'approved' }) });
    ownApproval.push(own.status, stepsAsked.length);
    const approval = await fetch(`${base}/api/v1/workflows/${again.workflow?.workflowId}/approve`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'trent', roles: ['approver'] })}` }, body: JSON.stringify({ decision: 'approved', rationale: 'Synthetic approval' }) });
    WRITTEN['POST /workflows/:workflowId/approve']!.push({ status: approval.status, json: await approval.json() });
    expect(vi.isMockFunction(getExecutor().executeStep)).toBe(true);
    standInStep.mockRestore();
  }
  // A workflow of the other tenant held because the audit record of a completed write could not be written: the
  // ledger is made to fail for that one kind of event while the first of two writes runs. It is resumed through
  // the API twice, once while the ledger still fails and once after, and a third time when nothing holds it. The
  // step executor is the stand-in for all three, checked to be in place.
  {
    const ledger = getAuditLedger();
    const record = ledger.record.bind(ledger);
    const failing = vi.spyOn(ledger, 'record').mockImplementation(async (input) => {
      if (input.eventType === 'step_completed') throw new Error('database or disk is full');
      return record(input);
    });
    const one = await runPlan(generateIntentId(), true, 2, (step) => ({ stepId: step.stepId, status: 'completed', outputs: { ok: true }, durationMs: 1, costIncurred: 0 }), true, ['mallory', 'tenant-b']);
    const standIn = vi.spyOn(getExecutor(), 'executeStep').mockImplementation(async (step) => {
      resumedSteps.push(step.toolAdapter);
      return { stepId: step.stepId, status: 'completed', outputs: { standIn: true }, durationMs: 1, costIncurred: 0 };
    });
    expect(vi.isMockFunction(getExecutor().executeStep)).toBe(true);
    const resume = async () => {
      const res = await fetch(`${base}/api/v1/workflows/${one.workflowId}/resume`, { method: 'POST', headers: { authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'mallory', roles: ['operator'] })}` } });
      const json: unknown = await res.json();
      if (res.status === 200) WRITTEN['POST /workflows/:workflowId/resume']!.push({ status: res.status, json });
      resumes.push([res.status, (json as { code?: string }).code ?? null, resumedSteps.length]);
    };
    resumes.push([0, one.status, 0]);
    await resume();
    failing.mockRestore();
    await resume();
    await resume();
    expect(vi.isMockFunction(getExecutor().executeStep)).toBe(true);
    standIn.mockRestore();
  }
  // The model connection test, with the one provider that needs no key, pointed at a server of this test's own on
  // this machine that stands in for it: once while it listens and once after it has closed. Nothing leaves the
  // machine, and the active provider is the stand-in before and after.
  {
    const http = await import('node:http');
    const local = http.createServer((req, res) => {
      localAsked.push(`${req.method} ${req.url}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"models":[]}');
    });
    await new Promise<void>((done) => local.listen(0, '127.0.0.1', () => done()));
    const ollamaUrl = `http://127.0.0.1:${(local.address() as AddressInfo).port}`;
    const tryIt = async () => {
      const res = await fetch(`${base}/api/v1/settings/test-llm`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'root.operator', roles: ['admin'] })}` }, body: JSON.stringify({ provider: 'ollama', ollamaUrl }) });
      WRITTEN['POST /settings/test-llm']!.push({ status: res.status, json: await res.json() });
    };
    await tryIt();
    await new Promise<void>((done) => local.close(() => done()));
    await tryIt();
    expect(getLLMProvider().name).toBe(STAND_IN_MODEL);
  }
  // A server of this test's own on this machine stands in for an Ollama server, with one made-up model. The
  // configuration the process already holds is pointed at it until the test ends; the routes take the address
  // from nowhere else. A model is pulled and deleted here; the reads are made with the others.
  {
    const http = await import('node:http');
    standInOllama = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        ollamaAsked.push(`${req.method} ${req.url}${body ? ` ${body}` : ''}`);
        const named = body ? (JSON.parse(body) as { name?: string }).name : undefined;
        const known = named === 'synthetic-model:1b';
        const send = (status: number, json: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
        if (req.url === '/api/version') send(200, { version: '0.0.0-synthetic' });
        else if (req.url === '/api/tags') send(200, { models: [{ name: 'synthetic-model:1b', size: 1024, modified_at: at, digest: 'sha256:synthetic', details: { family: 'synthetic', parameter_size: '1B', quantization_level: 'Q4' } }] });
        else if (req.url === '/api/show') send(known ? 200 : 404, known ? { details: { family: 'synthetic', parameter_size: '1B', quantization_level: 'Q4' }, modelfile: '', size: 1024, modified_at: at, digest: 'sha256:synthetic' } : { error: 'not found' });
        else if (req.url === '/api/pull') send(200, { status: 'success' });
        else if (req.url === '/api/delete') send(known ? 200 : 404, {});
        else send(404, {});
      });
    });
    await new Promise<void>((done) => standInOllama!.listen(0, '127.0.0.1', () => done()));
    configuredOllama = getConfig().ollamaBaseUrl;
    getConfig().ollamaBaseUrl = `http://127.0.0.1:${(standInOllama.address() as AddressInfo).port}`;
    const ask = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${base}/api/v1${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'root.operator', roles: ['admin'] })}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, json: await res.json() };
    };
    WRITTEN['POST /settings/ollama/pull']!.push(await ask('POST', '/settings/ollama/pull', { model: 'synthetic-model:1b' }));
    WRITTEN['DELETE /settings/ollama/models/:modelName']!.push(await ask('DELETE', '/settings/ollama/models/synthetic-model:1b'));
    ollamaRefused.push((await ask('DELETE', '/settings/ollama/models/absent')).status, (await ask('GET', '/settings/ollama/models/absent')).status, (await ask('POST', '/settings/ollama/pull', {})).status, (await ask('GET', '/settings/ollama/models?url=http://127.0.0.1:9')).status);
  }
  // The cloud test, for what names nothing to try: no credentials, no kind of on-premises system, a kind that is
  // not one. Each only says what is missing; nothing is contacted. That no cloud variable is set is checked first.
  {
    expect(CLOUD_VARIABLES.filter((name) => process.env[name] !== undefined)).toEqual([]);
    for (const body of [{ provider: 'aws' }, { provider: 'aws', config: {} }, { provider: 'onprem', config: {} }, { provider: 'onprem', config: { type: 'other' } }, { provider: 'none' }]) {
      const res = await fetch(`${base}/api/v1/cloud/test`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'root.operator', roles: ['admin'] })}` }, body: JSON.stringify(body) });
      const json: unknown = await res.json();
      if (res.status === 200) WRITTEN['POST /cloud/test']!.push({ status: res.status, json });
      else cloudRefused.push(res.status, (json as { error: string }).error);
    }
  }
  // Integration health is kept in memory and written only when an adapter is called. No adapter is called here:
  // two made-up states are put where a call would put them, one with an error and one without.
  getIntegrationHealth().update('synthetic:down', 'down', 'Synthetic failure');
  getIntegrationHealth().update('synthetic:up', 'healthy');
  // The channel test, which contacts no channel: once with nothing configured, and once for each channel with
  // made-up values in the fields it looks for. The values are words, not credentials.
  for (const body of [
    { channel: 'telegram' },
    { channel: 'telegram', config: { botToken: 'synthetic-value' } },
    { channel: 'slack', config: { botToken: 'synthetic-value', signingSecret: 'synthetic-value' } },
    { channel: 'whatsapp', config: { phoneNumberId: 'synthetic-value', accessToken: 'synthetic-value' } },
  ]) {
    const res = await fetch(`${base}/api/v1/channels/test`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'root.operator', roles: ['admin'] })}` }, body: JSON.stringify(body) });
    WRITTEN['POST /channels/test']!.push({ status: res.status, json: await res.json() });
  }
  // A workflow that was stored and never started, cancelled through the API. Nothing of it was ever sent.
  {
    const neverStarted = await runPlan(generateIntentId(), true, 1, lost, false);
    const res = await fetch(`${base}/api/v1/workflows/${neverStarted.workflowId}/cancel`, { method: 'POST', headers: { authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'alice', roles: ['operator'] })}` } });
    WRITTEN['POST /workflows/:workflowId/cancel']!.push({ status: res.status, json: await res.json() });
    cancelled.push(neverStarted.workflowId, neverStarted.status);
  }
  // The workflow that completed, and the one that is held. The cost is also asked for a workflow that was only stored and has no model call.
  CALLS['GET /workflows/:workflowId'] = { sub: 'bob', roles: ['assessor'], path: `/workflows/${completed.workflowId}`, also: [`/workflows/${heldOne.workflowId}`] };
  CALLS['GET /workflows/:workflowId/model-cost'] = { sub: 'bob', roles: ['assessor'], path: `/workflows/${completed.workflowId}/model-cost`, also: ['/workflows/wf_answers_1/model-cost'] };
  CALLS['GET /plans/:planId'] = { sub: 'bob', roles: ['assessor'], path: `/plans/${completed.planId}`, also: [`/plans/${heldOne.planId}`] };

  const propose = async (changes: Record<string, unknown>) => {
    const proposed = await post('pat.policy', ['policy_author'], '/tenant/policy/changes', changes);
    WRITTEN['POST /tenant/policy/changes']!.push(proposed);
    if (!proposed.json.change) throw new Error(`A policy change was not accepted: ${proposed.status} ${JSON.stringify(proposed.json)}`);
    return proposed.json.change.changeId;
  };
  const approved = await post('bob', ['admin'], `/tenant/policy/changes/${await propose({ dailyTokenLimit: 1_000_000, approvedModels: ['ollama:synthetic-model'], enabledOperations: ['orders.add_note'], reason: 'A daily limit' })}/approve`, {});
  WRITTEN['POST /tenant/policy/changes/:changeId/approve']!.push(approved);
  policyWrites.push(approved.status);
  const rejected = await post('bob', ['admin'], `/tenant/policy/changes/${await propose({ maxCostCeilingMinor: 500, reason: 'A ceiling' })}/reject`, { reason: 'Not now' });
  WRITTEN['POST /tenant/policy/changes/:changeId/reject']!.push(rejected);
  policyWrites.push(rejected.status);
  await propose({ releaseFreeze: true, reason: 'Year-end freeze' });

  // Three role changes, last so that nothing above depends on them: one takes effect at once, and two (taking the
  // administrator role from an administrator) only become proposals that wait for a second administrator.
  const waiting: string[] = [];
  for (const [principalId, roles] of [['pat.policy', ['policy_author', 'assessor']], ['alice', ['operator', 'approver', 'assessor']], ['carol.admin', ['assessor']]] as const) {
    const res = await fetch(`${base}/api/v1/tenant/principals/${principalId}/roles`, {
      method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'bob', roles: ['admin'] })}` },
      body: JSON.stringify({ roles, reason: 'Synthetic role change' }),
    });
    const json = (await res.json()) as { proposal: { proposalId: string } | null };
    WRITTEN['PUT /tenant/principals/:principalId/roles']!.push({ status: res.status, json });
    if (json.proposal) waiting.push(json.proposal.proposalId);
  }
  // A second administrator confirms the first proposal and turns the second down.
  for (const [proposalId, verb, body] of [[waiting[0], 'confirm', {}], [waiting[1], 'reject', { reason: 'Synthetic refusal' }]] as const) {
    const res = await fetch(`${base}/api/v1/tenant/proposals/${proposalId}/${verb}`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'dana.admin', roles: ['admin'] })}` },
      body: JSON.stringify(body),
    });
    WRITTEN[`POST /tenant/proposals/:proposalId/${verb}`]!.push({ status: res.status, json: await res.json() });
  }
  // The registry's writes on users and agents, on synthetic ones made for this: a user registered, suspended,
  // reactivated, and its retirement asked for, which only becomes a proposal; an agent registered, changed, then retired.
  const admin = async (route: string, method: string, path: string, body: unknown) => {
    const res = await fetch(`${base}/api/v1${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'bob', roles: ['admin'] })}` }, body: JSON.stringify(body) });
    const json: unknown = await res.json();
    WRITTEN[route]!.push({ status: res.status, json });
    return json;
  };
  await admin('POST /tenant/users', 'POST', '/tenant/users', { principalId: 'temp.user', displayName: 'Temporary user (synthetic)', roles: ['assessor'] });
  for (const verb of ['suspend', 'reactivate', 'retire']) await admin(`POST /tenant/principals/:principalId/${verb}`, 'POST', `/tenant/principals/temp.user/${verb}`, { reason: `Synthetic ${verb}` });
  for (const purpose of ['Synthetic agent for the write answers', 'Synthetic agent, changed']) {
    await admin('PUT /tenant/agents', 'PUT', '/tenant/agents', { principalId: 'answer-agent', displayName: 'Answer agent (synthetic)', ownerId: 'alice', scopes: [], delegators: ['alice'], purpose });
  }
  // The agent's record approved and made active, a credential issued to it and revoked, all before it is retired.
  await admin('POST /tenant/agents/:agentId/approve', 'POST', '/tenant/agents/answer-agent/approve', { reason: 'Synthetic approval' });
  await admin('POST /tenant/agents/:agentId/activate', 'POST', '/tenant/agents/answer-agent/activate', { reason: 'Synthetic activation' });
  const issued = (await admin('POST /tenant/agents/:agentId/credentials', 'POST', '/tenant/agents/answer-agent/credentials', { ttlMinutes: 5 })) as { credential: string; record: { credentialId: string } };
  issuedCredentials.push(issued.credential);
  await admin('POST /tenant/agents/:agentId/credentials/:credentialId/revoke', 'POST', `/tenant/agents/answer-agent/credentials/${issued.record.credentialId}/revoke`, { reason: 'Synthetic revocation' });
  await admin('POST /tenant/principals/:principalId/retire', 'POST', '/tenant/principals/answer-agent/retire', { reason: 'Synthetic retirement' });
  // Delegation: one of the release agent's delegators lets another operator act through it, that operator passes a
  // grant on, the delegator makes a second grant of their own, and then revokes the first.
  const grant = async (sub: string, body: Record<string, unknown>) => {
    const res = await fetch(`${base}/api/v1/delegations`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${issueDevToken(auth, 'test', { sub, roles: ['operator'] })}` }, body: JSON.stringify(body) });
    const json = (await res.json()) as { grant?: { grantId: string }; error?: { message?: string } };
    WRITTEN['POST /delegations']!.push({ status: res.status, json });
    if (!json.grant) throw new Error(`grant refused: ${res.status} ${JSON.stringify(json)}`);
    return json.grant.grantId;
  };
  for (const principalId of ['olive.operator', 'omar.operator']) await admin('POST /tenant/users', 'POST', '/tenant/users', { principalId, displayName: `${principalId} (synthetic)`, roles: ['operator'] });
  const firstGrant = await grant('alice', { agentId: 'release-agent', granteeId: 'olive.operator', scopes: ['release:deploy:billing-api:staging'], reason: 'Synthetic cover' });
  await grant('olive.operator', { agentId: 'release-agent', granteeId: 'omar.operator', scopes: ['release:deploy:billing-api:staging'], parentGrantId: firstGrant, reason: 'Synthetic cover, passed on' });
  await grant('alice', { agentId: 'release-agent', granteeId: 'omar.operator', scopes: ['release:deploy:billing-api:staging'], reason: 'Synthetic cover, direct' });
  {
    const res = await fetch(`${base}/api/v1/delegations/${firstGrant}/revoke`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'alice', roles: ['operator'] })}` }, body: JSON.stringify({ reason: 'Synthetic revocation' }) });
    WRITTEN['POST /delegations/:grantId/revoke']!.push({ status: res.status, json: await res.json() });
  }
  // The installation's audit writes, as one of its administrators: a checkpoint taken and checked as it is, changed,
  // and with nothing sent; a hold on one tenant and one on the whole installation placed, and the first released.
  const host = async (route: string, path: string, body: unknown) => {
    const res = await fetch(`${base}/api/v1${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'root.operator', roles: ['admin'] })}` }, body: JSON.stringify(body) });
    const json: unknown = await res.json();
    WRITTEN[route]!.push({ status: res.status, json });
    return json;
  };
  const taken = (await (await fetch(`${base}/api/v1/audit/checkpoint`, { headers: { authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'root.operator', roles: ['admin'] })}` } })).json()) as { checkpoint: Record<string, unknown> };
  for (const checkpoint of [taken.checkpoint, { ...taken.checkpoint, eventCount: 1 }, undefined]) await host('POST /audit/checkpoint/check', '/audit/checkpoint/check', checkpoint ? { checkpoint } : {});
  const held = (await host('POST /audit/holds', '/audit/holds', { tenantId: 'tenant-a', reason: 'Synthetic hold on one tenant' })) as { hold: { holdId: string } };
  // The second hold stays in force: the database is this test's own and is thrown away with it.
  await host('POST /audit/holds', '/audit/holds', { reason: 'Synthetic hold on the installation' });
  await host('POST /audit/holds/:holdId/release', `/audit/holds/${held.hold.holdId}/release`, {});
  // Two feature flags that nothing reads, one with a description and one without.
  await host('POST /feature-flags', '/feature-flags', { name: 'synthetic.answer-test.described', enabled: true, description: 'Synthetic flag, read by nothing' });
  await host('POST /feature-flags', '/feature-flags', { name: 'synthetic.answer-test.plain', enabled: false });
  {
    const res = await fetch(`${base}/api/v1/registry/adapters`, { headers: { authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'alice', roles: ['operator'] })}` } });
    const adapters = ((await res.json()) as { adapters: { adapterId: string }[] }).adapters;
    CALLS['GET /registry/adapters/:adapterId']!.path = `/registry/adapters/${encodeURIComponent(adapters[0]!.adapterId)}`;
  }
  {
    const res = await fetch(`${base}/api/v1/integrations/tools`, { headers: { authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'alice', roles: ['operator'] })}` } });
    const tools = ((await res.json()) as { tools: { toolId: string }[] }).tools;
    CALLS['GET /integrations/tools/:toolId']!.path = `/integrations/tools/${tools[0]!.toolId}`;
  }
  // The one template's id, read from the list as a caller would find it.
  const listed = (await (await fetch(`${base}/api/v1/compliance/dpia/templates`, { headers: { authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'bob', roles: ['assessor'] })}` } })).json()) as { templates: { templateId: string }[] };
  CALLS['GET /compliance/dpia/templates/:templateId']!.path = `/compliance/dpia/templates/${listed.templates[0]!.templateId}`;
  // A target recorded with everything a tenant may say about one.
  await admin('PUT /tenant/targets', 'PUT', '/tenant/targets', {
    project: 'payments', service: 'ledger', environment: 'development', owner: 'Ledger team (synthetic)', accountableTeam: 'Platform',
    allowedArtifacts: [{ version: '0.0.1', digest: `sha256:${'f'.repeat(64)}`, commit: 'b'.repeat(40) }],
    businessService: 'payments', sensitivity: 'internal', sourceRepository: { provider: 'github', owner: 'example-org', repo: 'ledger' },
  });
});

afterAll(async () => {
  getConfig().ollamaBaseUrl = configuredOllama;
  if (standInOllama) await new Promise<void>((resolve) => standInOllama!.close(() => resolve()));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  setNamedOperations([]);
  resetReleaseService();
  resetPolicyDecisionPoint();
  await harness.close();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  resetConfig();
});

/**
 * The routes whose answer is not described, each with the reason. A route that is neither described nor here
 * fails the test below, so a new route says what it answers or is left out on purpose, in writing.
 */
const NOT_DESCRIBED: Record<string, string> = {
  'POST /build': 'a build asks a model, writes files under the working directory and runs Docker',
  'GET /build/:buildId': 'a build exists only once one has been started',
  'POST /build/:buildId/stop': 'a build exists only once one has been started',
  'GET /builds': 'a build exists only once one has been started, so only an empty list could be checked',
};

describe('a described response is the response the server gives', () => {
  it.skipIf(!haveOpa)('the policy rules answered are the real catalogs of both policies, and fit the schema the route names', async () => {
    const fact = routeFacts(createRouter(auth)).find((f) => f.method === 'GET' && f.path === '/policy/rules')!;
    const res = await fetch(`${base}/api/v1/policy/rules`, { headers: { authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'bob', roles: ['assessor'] })}` } });
    const json = (await res.json()) as { policyId: string; count: number; rules: unknown[]; policies: { policyId: string; count: number; rules: { tier: string }[] }[] };
    const fits = fact.response!.safeParse(json);
    expect([res.status, fits.success ? [] : fits.error.issues]).toEqual([200, []]);
    expect(json.policies.map((p) => [p.policyId, p.count, p.rules.length, [...new Set(p.rules.map((r) => r.tier))].sort()]))
      .toEqual([['aegis.gateway', 11, 11, ['allow', 'approval', 'deny']], ['aegis.step', 12, 12, ['allow', 'approval', 'deny']]]);
    expect([json.policyId, json.count, json.rules]).toEqual(['aegis.gateway', 11, json.policies[0]!.rules]);
  });

  it('the requester sees their own waiting release in the inbox as one someone else must review', async () => {
    const fact = routeFacts(createRouter(auth)).find((f) => f.method === 'GET' && f.path === '/approvals/inbox')!;
    const res = await fetch(`${base}/api/v1/approvals/inbox`, { headers: { authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'alice', roles: ['approver'] })}` } });
    const json = (await res.json()) as { reviewable: unknown[]; ownRequests: { operationId: string; reason: string }[] };
    expect([res.status, fact.response!.safeParse(json).success, json.reviewable, json.ownRequests.length]).toEqual([200, true, [], 1]);
  });

  it('every route that says what it answers is called, and its real answer fits the schema it names', async () => {
    const described = routeFacts(createRouter(auth)).filter((f) => f.response);
    const answered: Record<string, unknown> = {};
    expect(described.map((f) => `${f.method} ${f.path}`).sort()).toEqual([...Object.keys(CALLS), ...Object.keys(WRITTEN), ...NEEDS_OPA].sort());
    // A write was made in the setup: each answer it got fits the schema, and each status the route names was seen.
    for (const fact of described.filter((f) => f.method !== 'GET')) {
      const got = WRITTEN[`${fact.method} ${fact.path}`]!;
      for (const answer of got) {
        const fits = fact.response!.safeParse(answer.json);
        // A failure message shows the start of the answer, with a credential in it withheld.
        const shown = JSON.stringify(answer.json, (key, value: unknown) => (key === 'credential' && typeof value === 'string' ? '[withheld]' : value)).slice(0, 300);
        expect([fact.path, fact.responseStatuses!.includes(answer.status), fits.success ? [] : fits.error.issues], shown).toEqual([fact.path, true, []]);
      }
      expect([fact.path, [...new Set(got.map((a) => a.status))].sort()]).toEqual([fact.path, [...fact.responseStatuses!].sort()]);
    }
    // As measured here: the first release, of a version the fixture had already seen unhealthy, was restored; the
    // second was verified although its write got no reply in time; reconciling it then answered with it as it stood.
    expect(writeStates).toEqual(['recovered', 'verified', 'verified']);
    for (const fact of described.filter((f) => f.method === 'GET' && !NEEDS_OPA.includes(`${f.method} ${f.path}`))) {
      const how = CALLS[`${fact.method} ${fact.path}`]!;
      const headers: Record<string, string> = how.sub ? { authorization: `Bearer ${issueDevToken(auth, 'test', { sub: how.sub, roles: how.roles ?? [] })}` } : {};
      const res = await fetch(`${base}/api/v1${how.path}`, { method: fact.method, headers });
      // An answer the route says is not JSON is read as text, and must say so itself.
      const asText = fact.responseMediaType !== 'application/json';
      expect([fact.path, res.headers.get('content-type')?.split(';')[0]]).toEqual([fact.path, fact.responseMediaType]);
      const json: unknown = asText ? await res.text() : await res.json();
      const parsed = fact.response!.safeParse(json);
      expect([fact.path, res.status, parsed.success ? [] : parsed.error.issues], JSON.stringify(json).slice(0, 300)).toEqual([fact.path, 200, []]);
      answered[`${fact.method} ${fact.path}`] = json;
      // The same route asked in its other ways answers in the same shape.
      for (const other of how.also ?? []) {
        const again = await fetch(`${base}/api/v1${other}`, { method: fact.method, headers });
        const fits = fact.response!.safeParse(await again.json());
        expect([other, again.status, fits.success ? [] : fits.error.issues]).toEqual([other, 200, []]);
      }
    }
    // The inventory answered both shapes of an entry: an agent with a record and one without.
    const agents = (answered['GET /tenant/agents'] as { agents: { agentId: string; record: unknown }[] }).agents;
    expect(agents.map((a) => [a.agentId, a.record === null])).toEqual([['answer-agent', false], ['recorded-agent', false], ['release-agent', true]]);
    // The ownership answer held every kind of node and both kinds of edge.
    const graph = answered['GET /tenant/graph/ownership'] as { nodes: { kind: string }[]; edges: { kind: string }[]; unknowns: string[] };
    expect([...new Set(graph.nodes.map((n) => n.kind))].sort()).toEqual(['agent', 'service', 'team', 'user']);
    expect([...new Set(graph.edges.map((e) => e.kind))].sort()).toEqual(['DELEGATES_TO', 'OWNS']);
    expect(graph.unknowns.length).toBeGreaterThan(0);
    // The releases answered were in the four states meant, and the list held all of them with every record filled in somewhere.
    expect(states).toEqual(['verified', 'recovered', 'pending_review', 'simulated']);
    const listed = (answered['GET /operations'] as { operations: Record<string, unknown>[] }).operations;
    expect([...new Set(listed.map((op) => op['state']))].sort()).toEqual(['pending_review', 'recovered', 'simulated', 'verified']);
    for (const record of ['approval', 'receipt', 'verification', 'recovery']) expect([record, listed.some((op) => op[record] !== null), listed.some((op) => op[record] === null)]).toEqual([record, true, true]);
    // The model calls answered were one with tokens and one without, each with no cost given, and no prompt text.
    const calls = (answered['GET /tenant/model-calls'] as { calls: { inputTokens: number | null; cost: { status: string; reason?: string } }[] }).calls;
    expect(calls.map((c) => [c.inputTokens, c.cost.status, c.cost.reason ?? null]).sort()).toEqual([[10, 'priced', null], [7, 'unknown', 'model_not_on_rate_card'], [null, 'unknown', 'tokens_not_reported']].sort());
    // The usage cost had a priced row and an unpriced one, one total in one currency, and said it was not complete.
    const cost = answered['GET /tenant/model-usage/cost'] as { rows: { cost: { status: string } }[]; totals: { currency: string; amount: string }[]; complete: boolean; callsWithUnreportedTokens: number };
    expect(cost.rows.map((r) => r.cost.status).sort()).toEqual(['priced', 'unknown']);
    expect([cost.totals.map((t) => t.currency), cost.complete, cost.callsWithUnreportedTokens]).toEqual([['USD'], false, 1]);
    expect(JSON.stringify(calls)).not.toContain(PROMPT_CANARY);
    // The declared operations answered were one enabled and reviewed and one not, and the usage held a day's rows.
    const declared = (answered['GET /tenant/operations'] as { operations: { id: string; enabled: boolean; reviewed: boolean; usesCredential: boolean }[] }).operations;
    expect(declared.map((op) => [op.id, op.enabled, op.reviewed, op.usesCredential]).sort()).toEqual([['orders.add_note', true, true, true], ['orders.read_note', false, false, false]]);
    expect(JSON.stringify(declared)).not.toContain('orders_api_token');
    expect((answered['GET /tenant/model-usage'] as { usage: { unreportedCalls: number }[] }).usage.map((u) => u.unreportedCalls).sort()).toEqual([0, 1]);
    // One role change took effect and two became proposals; a second administrator confirmed one, which changed the
    // roles, and turned the other down, which changed nothing. The proposals answer then held both as decided.
    expect(WRITTEN['PUT /tenant/principals/:principalId/roles']!.map((a) => [a.status, (a.json as { proposal: unknown }).proposal === null])).toEqual([[200, true], [202, false], [202, false]]);
    expect((WRITTEN['POST /tenant/proposals/:proposalId/confirm']![0]!.json as { principal: { principalId: string; roles: string[] } }).principal).toMatchObject({ principalId: 'alice', roles: ['approver', 'assessor', 'operator'] });
    expect((answered['GET /tenant/proposals'] as { proposals: Record<string, unknown>[] }).proposals).toEqual([
      expect.objectContaining({ type: 'remove_admin_role', subject: 'alice', status: 'confirmed', proposedBy: 'bob', decidedBy: 'dana.admin' }),
      expect.objectContaining({ type: 'remove_admin_role', subject: 'carol.admin', status: 'rejected', proposedBy: 'bob', decidedBy: 'dana.admin' }),
      expect.objectContaining({ type: 'retire_user', subject: 'temp.user', status: 'pending', proposedBy: 'bob', decidedBy: null }),
    ]);
    // The grants answered were one revoked, one not revoked but cut off by that revocation above it, and one in force.
    const grants = (answered['GET /delegations'] as { grants: { grantorId: string; granteeId: string; depth: number; effective: string[]; revokedBy: string | null }[] }).grants;
    expect(grants.map((g) => [g.grantorId, g.granteeId, g.depth, g.effective, g.revokedBy])).toEqual([
      ['alice', 'olive.operator', 1, [], 'alice'],
      ['olive.operator', 'omar.operator', 2, [], null],
      ['alice', 'omar.operator', 1, ['release:deploy:billing-api:staging'], null],
    ]);
    // The workflow that ran was answered as completed, with one finished send of each of its two reads and what they put out.
    const one = answered['GET /workflows/:workflowId'] as { workflow: { status: string; completedSteps: string[]; checkpointData: { stepOutputs: Record<string, unknown> } }; attempts: { stepId: string; attempt: number; writes: boolean; state: string }[]; explicitState: string };
    expect([ran[2], one.workflow.status, one.explicitState, one.workflow.completedSteps.length]).toEqual(['completed', 'completed', 'completed', 2]);
    expect(one.attempts.map((a) => [a.stepId, a.attempt, a.writes, a.state])).toEqual(one.workflow.completedSteps.map((stepId) => [stepId, 1, false, 'completed']));
    expect(Object.keys(one.workflow.checkpointData.stepOutputs).sort()).toEqual([...one.workflow.completedSteps].sort());
    // Its plan was answered with both steps, and its model cost with the one priced call recorded for its intent.
    const plan = (answered['GET /plans/:planId'] as { plan: { intentId: string; steps: { stepId: string; sideEffect: boolean }[] } }).plan;
    expect([plan.intentId, plan.steps.map((step) => [step.stepId, step.sideEffect])]).toEqual([RAN_INTENT, one.workflow.completedSteps.map((stepId) => [stepId, false])]);
    const workflowCost = answered['GET /workflows/:workflowId/model-cost'] as Record<string, unknown>;
    expect(workflowCost).toMatchObject({ workflowId: ran[0], intentId: RAN_INTENT, tied: true, calls: { sent: 1, answered: 1 }, tokens: { input: 10, output: 2 }, cost: { totals: [{ currency: 'USD', amount: '0.00006', rows: 1 }], unknownCalls: 0, complete: true } });
    const { workflowId: _named, ...sameCost } = workflowCost;
    expect(answered['GET /intents/:intentId/model-cost']).toEqual(sameCost);
    // The held list answered the one workflow whose write has an outcome nobody knows, and said what ends the hold.
    const heldList = answered['GET /workflows/held'] as { held: Record<string, unknown>[]; count: number };
    expect([heldWorkflow[2], heldList.count]).toEqual(['paused', 1]);
    expect(heldList.held[0]).toMatchObject({ workflowId: heldWorkflow[0], planId: heldWorkflow[1], stepId: heldWorkflow[3], reason: 'unknown_outcome', attempt: 1, explicitState: 'uncertain' });
    expect(heldList.held[0]!['error']).toBe('outcome_uncertain: Execution timed out after 300ms; the request may have been acted on');
    // A finding either way was answered with the workflow as it then stood, and is on the attempt for whoever reads it.
    const findings = WRITTEN['POST /workflows/:workflowId/resolve-step']! as { status: number; json: { workflow: Record<string, unknown> } }[];
    expect(findings.map((f) => [f.status, f.json.workflow['workflowId'], f.json.workflow['status']])).toEqual([[200, resolved[0], 'completed'], [200, resolved[1], 'failed']]);
    for (const [i, happened] of [true, false].entries()) {
      const res = await fetch(`${base}/api/v1/workflows/${resolved[i]}`, { headers: { authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'bob', roles: ['assessor'] })}` } });
      const json: unknown = await res.json();
      expect(routeFacts(createRouter(auth)).find((f) => f.method === 'GET' && f.path === '/workflows/:workflowId')!.response!.safeParse(json).success).toBe(true);
      const attempt = (json as { attempts: Record<string, unknown>[] }).attempts[0]!;
      expect([attempt['state'], attempt['resolution'], attempt['resolvedBy'], attempt['resolutionNote'], typeof attempt['resolvedAt'], (json as { explicitState: string }).explicitState])
        .toEqual(happened ? ['completed', 'happened', 'bob', 'Synthetic finding', 'string', 'completed'] : ['failed', 'did_not_happen', 'bob', 'Synthetic finding', 'string', 'failed']);
    }
    // The workflow that never started was answered as cancelled, with no step done; a held one and an ended one are refused.
    const cancelAnswer = WRITTEN['POST /workflows/:workflowId/cancel']![0] as { status: number; json: { workflow: Record<string, unknown> } };
    expect([cancelled[1], cancelAnswer.status, cancelAnswer.json.workflow['workflowId'], cancelAnswer.json.workflow['status'], cancelAnswer.json.workflow['completedSteps']]).toEqual(['pending', 200, cancelled[0], 'cancelled', []]);
    const cancel = async (workflowId: string | undefined) => {
      const res = await fetch(`${base}/api/v1/workflows/${workflowId}/cancel`, { method: 'POST', headers: { authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'alice', roles: ['operator'] })}` } });
      return [res.status, ((await res.json()) as { code?: string }).code ?? null];
    };
    expect([await cancel(heldWorkflow[0]), await cancel(ran[0]), await cancel(cancelled[0])]).toEqual([[409, 'held'], [409, 'not_cancellable'], [409, 'not_cancellable']]);
    // Both simulations answered every step from a canned response and said so. The plan with a write scored a risk
    // and a recommendation; the read-only one scored none. The stored simulation reads back as it was answered.
    const sims = (WRITTEN['POST /plans/:planId/simulate']! as { status: number; json: { simulation: { status: string; riskScore: number; anomalies: string[]; stepResults: { status: string; outputs: unknown }[]; humanReviewRequired: boolean; recommendations: string[] } } }[]);
    expect(sims.map((sim) => [sim.status, sim.json.simulation.status, sim.json.simulation.riskScore, sim.json.simulation.stepResults.map((step) => [step.status, step.outputs]), sim.json.simulation.humanReviewRequired, sim.json.simulation.recommendations])).toEqual([
      [200, 'success', 0, [['success', { simulated: true, adapter: 'http' }], ['success', { simulated: true, adapter: 'http' }]], true, []],
      [200, 'success', 25, [['success', { simulated: true, adapter: 'http' }]], true, ['Add compensation actions for all steps with side effects']],
    ]);
    expect(sims[0]!.json.simulation.anomalies).toEqual(['No specific mock for adapter: http', 'No specific mock for adapter: http']);
    expect(answered['GET /simulations/:simulationId']).toEqual(sims[0]!.json);
    // Both records of processing were answered 201 in the admin's own tenant. The one with only what is required
    // leaves the details that were not given out, and reads back alone as it was answered.
    const ropa = WRITTEN['POST /compliance/ropa']! as { status: number; json: { record: Record<string, unknown> } }[];
    expect(ropa.map((r) => [r.status, r.json.record['tenantId'], r.json.record['crossBorderTransfers'], 'retentionPeriod' in r.json.record, 'securityMeasures' in r.json.record]))
      .toEqual([[201, 'tenant-a', true, true, true], [201, 'tenant-a', false, false, false]]);
    expect(answered['GET /compliance/ropa/:ropaId']).toEqual(ropa[1]!.json);
    const ropaList = answered['GET /compliance/ropa'] as { records: Record<string, unknown>[]; count: number };
    expect([ropaList.count, ropaList.records.map((r) => r['ropaId']).sort()]).toEqual([2, ropa.map((r) => r.json.record['ropaId'] as string).sort()]);
    // A member of another tenant sees neither record, alone or in a list, and may not name this tenant.
    const other = async (path: string) => {
      const res = await fetch(`${base}/api/v1${path}`, { headers: { authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'mallory', roles: ['assessor'] })}` } });
      return [res.status, ((await res.json()) as { count?: number }).count ?? null];
    };
    expect([await other('/compliance/ropa'), await other(`/compliance/ropa/${ropa[1]!.json.record['ropaId']}`), await other('/compliance/ropa?tenantId=tenant-a')]).toEqual([[200, 0], [404, null], [403, null]]);
    // The tenant's audit events, newest first, each of this tenant and numbered without a gap. From the fifth on they
    // are what this test's own workflows left: a read is on record once it completed; a write before it was sent and
    // again when its answer was lost; each finding and the cancellation under the name of the person who made it.
    const audit = answered['GET /audit/events'] as { events: { tenantId: string; tenantSeq: number; eventType: string; actorId: string; action: string; success: boolean; errorCode?: string }[]; count: number };
    expect([audit.count, audit.events.every((e) => e.tenantId === 'tenant-a'), audit.events.map((e) => e.tenantSeq)]).toEqual([audit.events.length, true, audit.events.map((_, i) => audit.events.length - i)]);
    expect([...audit.events].reverse().slice(4).map((e) => [e.eventType, e.actorId, e.action, e.success, e.errorCode ?? null])).toEqual([
      ['step_completed', 'aegis-executor', 'read', true, null],
      ['step_completed', 'aegis-executor', 'read', true, null],
      ['step_started', 'aegis-executor', 'write', true, null],
      ['step_failed', 'aegis-executor', 'write', false, 'outcome_uncertain'],
      ['step_started', 'aegis-executor', 'write', true, null],
      ['step_failed', 'aegis-executor', 'write', false, 'outcome_uncertain'],
      ['step_completed', 'bob', 'resolve_uncertain_step', true, null],
      ['step_started', 'aegis-executor', 'write', true, null],
      ['step_failed', 'aegis-executor', 'write', false, 'outcome_uncertain'],
      ['step_failed', 'bob', 'resolve_uncertain_step', false, 'did_not_happen'],
      ['workflow_cancelled', 'alice', 'cancel_workflow', true, null],
      ['legal_hold_placed', 'root.operator', 'place_legal_hold', true, null],
      ['legal_hold_released', 'root.operator', 'release_legal_hold', true, null],
    ]);
    // No event of a simulation is among them: that event carries no tenant.
    expect(audit.events.some((e) => e.action === 'simulate_plan')).toBe(false);
    // The metrics are text, not JSON, and count what this test did: six release requests, the one workflow still held.
    const metricLines = (answered['GET /metrics'] as string).split('\n');
    for (const line of ['# TYPE aegis_workflows_held gauge', 'aegis_workflows_held 1', 'aegis_workflows_audit_record_missing 0', 'aegis_release_operations_requested_total 6',
      'aegis_release_outcomes_verified_total 2', 'aegis_release_outcomes_recovered_total 2', 'aegis_release_unknown_outcomes_total 1']) expect(metricLines).toContain(line);
    // The six adapters the application registers when it starts, each one said to write and each with its signature.
    const adapterList = answered['GET /registry/adapters'] as { adapters: { adapterId: string; sideEffects: boolean; riskLevel: string; signature?: string }[]; count: number };
    expect([adapterList.count, adapterList.adapters.map((a) => [a.adapterId, a.sideEffects, a.riskLevel, typeof a.signature])]).toEqual([6, [
      ['http:request', true, 'medium', 'string'], ['shell:command', true, 'high', 'string'], ['database:query', true, 'high', 'string'],
      ['notification:send', true, 'low', 'string'], ['zapier:mcp', true, 'medium', 'string'], ['webhook:invoke', true, 'medium', 'string'],
    ]]);
    expect(answered['GET /registry/adapters/:adapterId']).toEqual({ adapter: adapterList.adapters[0] });
    // The catalog holds one tool for each registered adapter and one of its own (Webhooks, which names no adapter),
    // in order of name; a search answers the entries that match, best first.
    const toolList = answered['GET /integrations/tools'] as { tools: { toolId: string; name: string; metadata: { adapterId?: string } }[]; count: number };
    expect([toolList.count, toolList.tools.map((t) => [t.name, t.metadata.adapterId ?? null])]).toEqual([7, [
      ['Database Query', 'database:query'], ['HTTP Request', 'http:request'], ['Notification', 'notification:send'], ['Shell Command', 'shell:command'],
      ['Webhook Invoke', 'webhook:invoke'], ['Webhooks', null], ['Zapier MCP Bridge', 'zapier:mcp'],
    ]]);
    expect(answered['GET /integrations/tools/:toolId']).toEqual({ tool: toolList.tools[0] });
    const found = answered['GET /integrations/search'] as { results: { entry: { capabilityKey: string }; tool: { name: string }; score: number }[]; count: number };
    expect([found.count > 0, found.results[0]!.tool.name, found.results[0]!.entry.capabilityKey.startsWith('http:'), found.results.map((r) => r.score)]).toEqual([true, 'HTTP Request', true, found.results.map((r) => r.score).sort((x, y) => y - x)]);
    // The reference the server answers holds the same paths and methods as the one built here from the same routes.
    const served = answered['GET /openapi.json'] as { openapi: string; paths: Record<string, Record<string, unknown>> };
    const built = buildOpenApi(createRouter(auth), '0.0.0') as { openapi: string; paths: Record<string, Record<string, unknown>> };
    const operations = (doc: { paths: Record<string, Record<string, unknown>> }) => Object.entries(doc.paths).flatMap(([path, ops]) => Object.keys(ops).map((method) => `${method} ${path}`)).sort();
    expect([served.openapi, operations(served)]).toEqual([built.openapi, operations(built)]);
    // The models listed for a provider come from the code: every one named, and no price or context size claimed.
    const modelList = answered['GET /settings/models'] as { provider: string; models: { id: string; priceInputPerMTokens: unknown; priceOutputPerMTokens: unknown; contextTokens: unknown }[] };
    expect([modelList.provider, modelList.models.length > 0, modelList.models.every((m) => m.priceInputPerMTokens === null && m.priceOutputPerMTokens === null && m.contextTokens === null)]).toEqual(['anthropic', true, true]);
    // The intent submitted through the API was stored for its caller as a read that policy allowed, and its plan was
    // the stand-in's one read, stored and signed. The model was asked twice, once for each, and only the stand-in.
    const intentMade = WRITTEN['POST /intents']![0] as { status: number; json: { intent: Record<string, unknown>; policyResult: Record<string, unknown> } };
    expect([intentMade.status, intentMade.json.intent['userId'], intentMade.json.intent['nlText'], intentMade.json.intent['sideEffect'], intentMade.json.intent['policyStatus'], intentMade.json.policyResult['allowed'], intentMade.json.policyResult['ruleId']])
      .toEqual([201, 'mallory', 'Read the synthetic status', false, 'approved', true, 'release-allow-read']);
    const planMade = WRITTEN['POST /intents/:intentId/plan']![0] as { status: number; json: { plan: { intentId: string; checksum: string; steps: { toolAdapter: string; sideEffect: boolean }[]; signature?: string; approvalRequired: boolean }; warnings: string[] } };
    expect([planMade.status, planMade.json.plan.intentId, planMade.json.plan.steps.map((step) => [step.toolAdapter, step.sideEffect]), typeof planMade.json.plan.signature, planMade.json.plan.approvalRequired])
      .toEqual([201, intentMade.json.intent['intentId'], [['http:request', false]], 'string', true]);
    expect(planMade.json.warnings).toEqual(['Plan appears weakly aligned with the original intent', 'Plan does not cover required capabilities from the intent']);
    expect([modelAsked, model.calls.length]).toEqual([[2], 2]);
    // Executing that plan made a workflow that waits for approval, with no step started. Measured, and recorded as
    // open question 19: the workflow read back says `approvalRequired: false` although it waits, because a stored
    // workflow does not keep that flag. Its status is what says it waits.
    const executed = WRITTEN['POST /plans/:planId/execute']![0] as { status: number; json: { workflow: Record<string, unknown> } };
    expect([executed.status, executed.json.workflow['status'], executed.json.workflow['approvalRequired'], executed.json.workflow['completedSteps'], 'startedAt' in executed.json.workflow])
      .toEqual([201, 'awaiting_approval', false, [], false]);
    // The installation's own usage is the one row that belongs to no tenant, and none of a tenant's.
    expect(answered['GET /settings/model-usage']).toMatchObject({ usage: [{ provider: 'synthetic', model: 'synthetic-small', purpose: 'plan', calls: 1, unreportedCalls: 0, inputTokens: 3, outputTokens: 1 }] });
    expect((answered['GET /settings/model-usage'] as { usage: unknown[] }).usage).toHaveLength(1);
    // The channel test never answered a success: a missing field, then "not verified" for each channel.
    expect((WRITTEN['POST /channels/test']! as { status: number; json: { success: boolean; verified: boolean; error: string } }[]).map((a) => [a.status, a.json.success, a.json.verified, a.json.error]))
      .toEqual([[200, false, false, 'missing_configuration'], [200, false, false, 'not_verified'], [200, false, false, 'not_verified'], [200, false, false, 'not_verified']]);
    // The rejection was answered with the workflow as it then stood, and with no approval.
    const decided = WRITTEN['POST /workflows/:workflowId/approve']![0] as { status: number; json: { workflow: Record<string, unknown>; approval?: unknown } };
    expect([decided.status, decided.json.workflow['workflowId'], decided.json.workflow['status'], decided.json.workflow['error'], 'approval' in decided.json, decided.json.workflow['completedSteps'], 'startedAt' in decided.json.workflow])
      .toEqual([200, executed.json.workflow['workflowId'], 'cancelled', 'Rejected by mallory: Synthetic rejection', false, [], false]);
    // The approval was refused to the requester herself, with nothing run. Given by a second person it ran the plan:
    // the stand-in step executor was asked for the one read and nothing else, and the answer carries the approval,
    // which names the plan it covers and stops counting a day later.
    const approved = WRITTEN['POST /workflows/:workflowId/approve']![1] as { status: number; json: { workflow: Record<string, unknown>; approval: { approverId: string; planChecksum: string; expiresAt: string } } };
    expect([ownApproval, stepsAsked]).toEqual([[403, 0], ['http:request']]);
    expect([approved.status, approved.json.workflow['status'], (approved.json.workflow['completedSteps'] as unknown[]).length, approved.json.approval.approverId, approved.json.approval.planChecksum])
      .toEqual([200, 'completed', 1, 'trent', planMade.json.plan.checksum]);
    expect(Math.round((Date.parse(approved.json.approval.expiresAt) - Date.parse(approved.json.workflow['startedAt'] as string)) / 3_600_000)).toBe(24);
    // The workflow was held after its first write. Resumed while the record still could not be written it was
    // answered still held, with nothing run; resumed once it could, the second write ran on the stand-in and the
    // workflow completed; a third resume found nothing held.
    expect(resumes).toEqual([[0, 'paused', 0], [200, null, 0], [200, null, 1], [409, 'not_resumable', 1]]);
    expect(resumedSteps).toEqual(['http']);
    const resumed = WRITTEN['POST /workflows/:workflowId/resume']! as { json: { workflow: { status: string; error?: string; completedSteps: string[] } } }[];
    expect(resumed.map((r) => [r.json.workflow.status, r.json.workflow.completedSteps.length, r.json.workflow.error?.split(':')[0] ?? null])).toEqual([['paused', 1, 'evidence_not_recorded'], ['completed', 2, null]]);
    // With no cloud variable set, no provider is configured and none is tried. The local Docker check depends on
    // the machine: it either finds nothing or says it is connected.
    expect(CLOUD_VARIABLES.filter((name) => process.env[name] !== undefined)).toEqual([]);
    const cloud = answered['GET /cloud/status'] as { providers: Record<string, { configured: boolean; connected?: boolean }> };
    expect([cloud.providers['aws'], cloud.providers['azure'], cloud.providers['gcp']]).toEqual([{ configured: false }, { configured: false }, { configured: false }]);
    expect([{ configured: false }, { configured: true, connected: true }]).toContainEqual(cloud.providers['onprem']);
    // The cloud test only said what was missing, each with a 200, and refused a provider that is not one.
    expect((WRITTEN['POST /cloud/test'] as { json: { success: boolean; message: string } }[]).map((r) => [r.json.success, r.json.message])).toEqual([
      [false, 'Missing AWS credentials (accessKeyId, secretAccessKey)'], [false, 'Missing AWS credentials (accessKeyId, secretAccessKey)'],
      [false, 'Missing on-premises type (ssh, docker, kubernetes)'], [false, 'Unknown on-premises type: other'],
    ]);
    expect(cloudRefused).toEqual([400, 'Invalid cloud provider']);
    // Each connection test that reached the gate is on record, three in all: the two for AWS and the local Docker
    // check of the status read. The record names who asked and belongs to no tenant, so no tenant's assessor
    // reads it, and an operator of the installation, who belongs to no tenant, is refused the events read
    // altogether: the installation's own records are read through the whole export only.
    expect(queryAll<Record<string, unknown>>("SELECT tenant_id, tenant_seq, actor_id, action, success FROM audit_events WHERE event_type = 'connection_tested' ORDER BY rowid"))
      .toEqual(Array.from({ length: 3 }, () => ({ tenant_id: null, tenant_seq: null, actor_id: 'root.operator', action: 'connection_test', success: 0 })));
    const eventsRead = async (sub: string, roles: Role[]) => {
      const res = await fetch(`${base}/api/v1/audit/events?limit=1000`, { headers: { authorization: `Bearer ${issueDevToken(auth, 'test', { sub, roles })}` } });
      const json = (await res.json()) as { events?: { eventType: string }[] };
      return [res.status, json.events?.filter((e) => e.eventType === 'connection_tested').length ?? null];
    };
    expect([await eventsRead('bob', ['assessor']), await eventsRead('mallory', ['assessor']), await eventsRead('root.operator', ['assessor']), await eventsRead('root.operator', ['admin'])])
      .toEqual([[200, 0], [200, 0], [403, null], [403, null]]);
    const exportedTests = (answered['GET /audit/export'] as { events: { eventType: string; actorId: string; tenantId?: string | null }[] }).events.filter((e) => e.eventType === 'connection_tested');
    expect(exportedTests.length).toBeGreaterThanOrEqual(2);
    expect(exportedTests.every((e) => e.actorId === 'root.operator' && (e.tenantId ?? null) === null)).toBe(true);
    // Integration health as it was put there, in adapter order, the error only where there was one. It is one list
    // for the installation: the other tenant's operator reads the same.
    const health = answered['GET /integrations/health'] as { health: Record<string, unknown>[]; count: number };
    expect(health.health.map((h) => [h['adapterId'], h['status'], h['lastError'], 'lastError' in h])).toEqual([['synthetic:down', 'down', 'Synthetic failure', true], ['synthetic:up', 'healthy', undefined, false]]);
    expect(health.count).toBe(2);
    const otherTenant = await fetch(`${base}/api/v1/integrations/health`, { headers: { authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'mallory', roles: ['operator'] })}` } });
    expect(await otherTenant.json()).toEqual(health);
    // The Ollama routes, asked of the stand-in server: the pull and the delete it did, the list, the discovery and
    // one model as it described them, and the refusals. The stand-in was asked only what these calls need.
    expect([WRITTEN['POST /settings/ollama/pull'], WRITTEN['DELETE /settings/ollama/models/:modelName']]).toEqual([
      [{ status: 200, json: { success: true, message: 'Model synthetic-model:1b pulled successfully' } }],
      [{ status: 200, json: { success: true, message: 'Model synthetic-model:1b deleted' } }],
    ]);
    expect(ollamaRefused).toEqual([500, 404, 400, 400]);
    const ollamaUrl = getConfig().ollamaBaseUrl;
    expect(answered['GET /settings/ollama/models']).toEqual({ models: ['synthetic-model:1b'], url: ollamaUrl });
    const discovered = answered['GET /settings/ollama/discover'] as { available: boolean; url: string; version: string; models: Record<string, unknown>[] };
    expect([discovered.available, discovered.url, discovered.version, discovered.models]).toEqual([true, ollamaUrl, '0.0.0-synthetic', [(answered['GET /settings/ollama/models/:modelName'] as { model: unknown }).model]]);
    expect(discovered.models[0]).toMatchObject({ name: 'synthetic-model:1b', displayName: 'Synthetic Model', size: 1024, sizeFormatted: '1.0 KB', family: 'synthetic', parameterSize: '1B', capabilities: { chat: true, embedding: false, vision: false, functionCalling: false } });
    expect(ollamaAsked.map((line) => line.split(' ').slice(0, 2).join(' '))).toEqual([
      'POST /api/pull', 'DELETE /api/delete', 'DELETE /api/delete', 'POST /api/show',
      'GET /api/tags', 'GET /api/version', 'GET /api/tags', 'POST /api/show',
    ]);
    // The connection test said the local server answered while it listened and did not once it had closed, each
    // with a 200; the server was asked one thing, once.
    expect(WRITTEN['POST /settings/test-llm']).toEqual([
      { status: 200, json: { success: true, provider: 'ollama', message: 'Connection successful' } },
      { status: 200, json: { success: false, provider: 'ollama', message: 'Connection failed' } },
    ]);
    expect(localAsked).toEqual(['GET /api/tags']);
    // The requester's own finding is refused, and so is a second finding on a workflow that is no longer held. Neither changes anything.
    const find = async (sub: string, workflowId: string | undefined) => {
      const res = await fetch(`${base}/api/v1/workflows/${workflowId}/resolve-step`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${issueDevToken(auth, 'test', { sub, roles: ['approver'] })}` }, body: JSON.stringify({ happened: true, note: 'Synthetic finding' }) });
      return [res.status, ((await res.json()) as { code?: string }).code ?? null];
    };
    expect([await find('alice', heldWorkflow[0]), await find('bob', resolved[0])]).toEqual([[403, null], [409, 'not_held']]);
    expect((answered['GET /intents/:intentId'] as { intent: Record<string, unknown> }).intent).toMatchObject({ intentId: RAN_INTENT, userId: 'alice', nlText: 'Synthetic request', sideEffect: false, policyStatus: 'approved' });
    // The same workflow read alone says the same: paused at its one write, whose single send is uncertain.
    const pausedRes = await fetch(`${base}/api/v1/workflows/${heldWorkflow[0]}`, { headers: { authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'bob', roles: ['assessor'] })}` } });
    const paused = (await pausedRes.json()) as { workflow: { status: string; currentStepId: string }; attempts: { writes: boolean; state: string; errorCode: string }[]; explicitState: string };
    expect([paused.workflow.status, paused.workflow.currentStepId, paused.explicitState, paused.attempts.map((a) => [a.writes, a.state, a.errorCode])])
      .toEqual(['paused', heldWorkflow[3], 'uncertain', [[true, 'uncertain', 'outcome_uncertain']]]);
    // The workflows answered named a tool the executor knows, a declared operation, and a name it has no manifest for.
    const workflows = answered['GET /tenant/graph/workflows'] as { nodes: Record<string, unknown>[]; edges: { from: string; to: string; steps: Record<string, number> }[]; limits: Record<string, unknown>; unknowns: string[] };
    expect(workflows.nodes.filter((n) => n['kind'] === 'tool').map((n) => [n['name'], n['known'], n['namedOperation'], n['generic'] ?? null]))
      .toEqual([['http', true, false, true], ['no-such-tool', false, false, null], ['op:orders.add_note', true, true, false]]);
    const seeded = (e: { from: string }) => e.from.startsWith('workflow:wf_answers_');
    const ranEdges = workflows.edges.filter((e) => !seeded(e)).map((e) => [e.from, e.to, e.steps]).sort((x, y) => String(x[0]).localeCompare(String(y[0])));
    expect(workflows.edges.filter(seeded).map((e) => [e.from, e.to, e.steps])).toEqual([
      ['workflow:wf_answers_1', 'tool:http', { read: 0, write: 1, unknown: 0 }],
      ['workflow:wf_answers_1', 'tool:op:orders.add_note', { read: 0, write: 1, unknown: 0 }],
      ['workflow:wf_answers_2', 'tool:no-such-tool', { read: 0, write: 0, unknown: 1 }],
    ]);
    // The four workflows that ran have made-up ids, so they come in any order: two reads for one, one write for each of the others.
    // The cancelled workflow is read too: its one write is in its plan, though it was never sent.
    const oneWrite = (workflowId: string | undefined) => [`workflow:${workflowId}`, 'tool:http', { read: 0, write: 1, unknown: 0 }];
    expect(ranEdges).toEqual([oneWrite(heldWorkflow[0]), oneWrite(resolved[0]), oneWrite(resolved[1]), oneWrite(cancelled[0]), [`workflow:${ran[0]}`, 'tool:http', { read: 2, write: 0, unknown: 0 }]].sort((x, y) => String(x[0]).localeCompare(String(y[0]))));
    expect([workflows.limits, workflows.unknowns.some((u) => u.includes('no-such-tool'))]).toEqual([{ maxWorkflows: 50, workflowsRead: 7, stoppedAtLimit: false }, true]);
    // The audit copy answered was the caller's own tenant's, every event in it that tenant's, with a public key and no private one.
    const copy = answered['GET /tenant/audit/export'] as { tenantId: string; eventCount: number; events: { tenantId: string }[]; publicKeys: { public_key_pem: string }[] };
    expect([copy.tenantId, copy.eventCount > 0, copy.events.length === copy.eventCount, [...new Set(copy.events.map((e) => e.tenantId))]]).toEqual(['tenant-a', true, true, ['tenant-a']]);
    expect([copy.publicKeys.length > 0, copy.publicKeys.every((k) => k.public_key_pem.startsWith('-----BEGIN PUBLIC KEY-----')), JSON.stringify(copy).includes('PRIVATE')]).toEqual([true, true, false]);
    // The flags answered were the two set, one with a description and one without; the fallbacks were the catalog's own.
    const flags = answered['GET /feature-flags'] as { flags: { name: string; enabled: boolean; description?: string }[]; count: number };
    expect([flags.flags.map((f) => [f.name, f.enabled, f.description !== undefined]), flags.count]).toEqual([[['synthetic.answer-test.described', true, true], ['synthetic.answer-test.plain', false, false]], 2]);
    const fallbacks = answered['GET /integrations/fallbacks'] as { fallbacks: { matchType: string }[]; count: number };
    expect([fallbacks.fallbacks.length > 0, fallbacks.count === fallbacks.fallbacks.length]).toEqual([true, true]);
    // The settings answered said whether each key is set and held no field for a key itself.
    const settings = answered['GET /settings'] as { llm: Record<string, unknown> };
    expect(Object.keys(settings.llm).filter((k) => /key/i.test(k)).map((k) => typeof settings.llm[k])).toEqual(['boolean', 'boolean', 'boolean', 'boolean']);
    // The templates answered held the built-in one, with sections and questions, and the single read answered the same one.
    const templates = (answered['GET /compliance/dpia/templates'] as { templates: { templateId: string; sections: { questions: string[] }[] }[]; count: number });
    expect([templates.count, templates.templates[0]!.sections.length > 0, templates.templates[0]!.sections.every((sec) => sec.questions.length > 0)]).toEqual([1, true, true]);
    expect((answered['GET /compliance/dpia/templates/:templateId'] as { template: unknown }).template).toEqual(templates.templates[0]);
    // The identity answer named its parts and gave the worst of their states as its own.
    const identity = answered['GET /health/identity'] as { status: string; components: Record<string, { status: string }> };
    expect([Object.keys(identity.components).sort(), Object.values(identity.components).map((c) => c.status).includes(identity.status)]).toEqual([['scopeManager', 'spire', 'workloadIAM'], true]);
    // The channels answer is the handler's fixed text.
    expect(answered['GET /channels/status']).toEqual({ channels: { web: { enabled: true, status: 'active' }, telegram: { enabled: false, status: 'inactive' }, slack: { enabled: false, status: 'inactive' }, whatsapp: { enabled: false, status: 'inactive' } } });
    // The checkpoint held as taken, and not once changed or when nothing was sent.
    expect(WRITTEN['POST /audit/checkpoint/check']!.map((a) => { const c = a.json as { holds: boolean; problems: string[] }; return [c.holds, c.problems.length > 0]; })).toEqual([[true, false], [false, true], [false, true]]);
    // The holds answered were one on a tenant, released, and one on the whole installation, in force.
    const holds = (answered['GET /audit/holds'] as { holds: { tenantId: string | null; placedBy: string; releasedBy: string | null }[] }).holds;
    expect(holds.map((h) => [h.tenantId, h.placedBy, h.releasedBy]).sort()).toEqual([['tenant-a', 'root.operator', 'root.operator'], [null, 'root.operator', null]].sort());
    // The installation's copy named no tenant and held no private key; the caller's own tenant's events verified.
    const whole = answered['GET /audit/export'] as { eventCount: number; events: unknown[]; publicKeys: { public_key_pem: string }[] };
    expect([whole.eventCount > 0, whole.events.length === whole.eventCount, 'tenantId' in whole, JSON.stringify(whole.publicKeys).includes('PRIVATE')]).toEqual([true, true, false, false]);
    const verified = answered['GET /audit/verify'] as Record<string, unknown>;
    expect([verified['valid'], verified['errors'], (verified['eventsChecked'] as number) > 0, 'tenantEvents' in verified, 'range' in verified]).toEqual([true, [], true, false, false]);
    // The reviewer's inbox held the release that waits for review, as one they could decide and not as their own.
    const inbox = answered['GET /approvals/inbox'] as { reviewable: { state: string; requesterId: string }[]; ownRequests: unknown[] };
    expect([inbox.reviewable.map((o) => [o.state, o.requesterId]), inbox.ownRequests]).toEqual([[['pending_review', 'alice']], []]);
    // The checkpoint answered was the caller's own tenant's, with numbered events behind it and a signature.
    const checkpoint = (answered['GET /tenant/audit/checkpoint'] as { checkpoint: { tenantId: string; tenantSeq: number; lastEventId: string | null; signature: string } }).checkpoint;
    expect([checkpoint.tenantId, checkpoint.tenantSeq > 0, checkpoint.lastEventId !== null, checkpoint.signature.length > 20]).toEqual(['tenant-a', true, true, true]);
    // The cost per verified outcome was not available, and said why: some of the usage has no price. No amount stood beside the reason.
    const outcomeCost = answered['GET /operations/outcomes/cost'] as { outcomes: Record<string, number>; cost: { complete: boolean }; costPerVerifiedOutcome: Record<string, unknown> };
    expect(outcomeCost.outcomes).toEqual({ verifiedLive: 2, recoveredLive: 2, failedLive: 0, otherEndedLive: 0, notEndedLive: 1, simulated: 1 });
    expect([outcomeCost.cost.complete, outcomeCost.costPerVerifiedOutcome]).toEqual([false, { available: false, reasons: ['cost_unknown_for_some_usage'] }]);
    // The agent's record went from registered to approved to active; the revoked credential's answer held no credential.
    expect(['POST /tenant/agents/:agentId/approve', 'POST /tenant/agents/:agentId/activate'].map((route) => (WRITTEN[route]![0]!.json as { record: { lifecycle: string } }).record.lifecycle)).toEqual(['approved', 'active']);
    const revoked = WRITTEN['POST /tenant/agents/:agentId/credentials/:credentialId/revoke']![0]!.json as { credential: { revokedAt: string | null; revokedBy: string | null } };
    expect([revoked.credential.revokedAt !== null, revoked.credential.revokedBy, JSON.stringify(revoked).includes(issuedCredentials[2]!)]).toEqual([true, 'bob', false]);
    expect((WRITTEN['PUT /tenant/targets']![0]!.json as { target: Record<string, unknown> }).target).toMatchObject({ service: 'ledger', businessService: 'payments', sensitivity: 'internal', sourceRepository: { provider: 'github', owner: 'example-org', repo: 'ledger' }, synthetic: false });
    // The user made for it was suspended and reactivated, and its retirement only waits; the agent was retired at once, for good.
    const principalStates = (route: string) => WRITTEN[route]!.map((a) => { const p = (a.json as { principal: { status: string; retiredAt: string | null } }).principal; return [a.status, p.status, p.retiredAt !== null]; });
    expect(['POST /tenant/users', 'POST /tenant/principals/:principalId/suspend', 'POST /tenant/principals/:principalId/reactivate', 'POST /tenant/principals/:principalId/retire'].map(principalStates))
      .toEqual([[[201, 'active', false], [201, 'active', false], [201, 'active', false]], [[200, 'suspended', false]], [[200, 'active', false]], [[202, 'active', false], [200, 'suspended', true]]]);
    expect(WRITTEN['PUT /tenant/agents']!.map((a) => { const j = a.json as { created: boolean; record: { purpose: string; version: number } }; return [a.status, j.created, j.record.purpose, j.record.version]; }))
      .toEqual([[201, true, 'Synthetic agent for the write answers', 1], [200, false, 'Synthetic agent, changed', 2]]);
    const principalsNow = (answered['GET /tenant/principals'] as { principals: { principalId: string; roles: string[] }[] }).principals;
    expect(principalsNow.find((p) => p.principalId === 'carol.admin')!.roles).toEqual(['admin']);
    // The credentials answered were one usable and one revoked, and neither credential is in any answer of this test.
    const credentials = (answered['GET /tenant/agents/:agentId/credentials'] as { credentials: { revokedAt: string | null }[] }).credentials;
    expect(credentials.map((c) => c.revokedAt !== null).sort()).toEqual([false, true]);
    expect(issuedCredentials).toHaveLength(3);
    expect(issuedCredentials.every((credential) => typeof credential === 'string' && credential.length >= 20)).toBe(true);
    for (const credential of issuedCredentials) expect(JSON.stringify(answered)).not.toContain(credential);
    // The registry's records answered were linked, each to the one before.
    const events = (answered['GET /tenant/registry-events'] as { events: { seq: number; prevHash: string; recordHash: string; type: string }[] }).events;
    // Where a tenant's registry records are handed out, as of now: in the evidence of each of its releases, whole or
    // up to the time of that export, and in the read above. They are a chain of their own, so the export of the
    // audit ledger holds none of them, and the tenant's view of evidence by control does not count them.
    const within = (route: string) => { const text = JSON.stringify(answered[route]); return events.filter((e) => text.includes(e.recordHash)).length; };
    expect([within('GET /operations/:operationId/evidence'), within('GET /audit/export'), within('GET /tenant/compliance/evidence')]).toEqual([events.length, 0, 0]);
    expect(events.length).toBeGreaterThan(3);
    expect(events.every((e, i) => i === 0 || e.prevHash === events[i - 1]!.recordHash)).toBe(true);
    // The registry answers held users and agents, and a target with and one without what a tenant may record about it.
    const principals = (answered['GET /tenant/principals'] as { principals: { kind: string; roles: string[] }[] }).principals;
    expect([[...new Set(principals.map((p) => p.kind))].sort(), principals.some((p) => p.roles.includes('policy_author'))]).toEqual([['agent', 'user'], true]);
    const targets = (answered['GET /tenant/targets'] as { targets: { service: string; sourceRepository?: unknown; businessService?: string; sensitivity?: string; allowedArtifacts: { commit?: string }[] }[] }).targets;
    expect(targets.map((t) => [t.service, t.sourceRepository !== undefined, t.businessService ?? null, t.sensitivity ?? null, t.allowedArtifacts.some((a) => a.commit !== undefined)]))
      .toEqual([['billing-api', false, null, null, false], ['checkout', true, 'payments', 'internal', true], ['ledger', true, 'payments', 'internal', true], ['storefront', false, null, null, false]]);
    expect((answered['GET /tenant/agents/:agentId'] as { record: unknown }).record).not.toBeNull();
    // The policy answered was the changed one, and the changes answered were in three states.
    expect(policyWrites).toEqual([200, 200]);
    expect((answered['GET /tenant/policy'] as { policy: Record<string, unknown> }).policy).toMatchObject({ version: 1, dailyTokenLimit: 1_000_000, approvedModels: ['ollama:synthetic-model'], updatedBy: 'bob', releaseFreeze: false });
    expect((answered['GET /tenant/policy/changes'] as { changes: { status: string }[] }).changes.map((c) => c.status).sort()).toEqual(['approved', 'pending', 'rejected']);
    // The evidence held a signed timeline, the registry's records and public keys, and no private key.
    const pkg = (answered['GET /operations/:operationId/evidence'] as { evidence: { timeline: unknown[]; registry?: { records: unknown[] }; publicKeys: { public_key_pem: string }[]; summary: { state: string } } }).evidence;
    expect([pkg.summary.state, pkg.timeline.length > 0, (pkg.registry?.records.length ?? 0) > 0, pkg.publicKeys.length > 0]).toEqual(['verified', true, true, true]);
    expect(pkg.publicKeys.every((k) => k.public_key_pem.includes('BEGIN PUBLIC KEY'))).toBe(true);
    expect(JSON.stringify(pkg)).not.toMatch(/PRIVATE KEY/);
    // The outcomes counted the verified and the recovered release as outcomes, and the simulated one as neither.
    expect((answered['GET /operations/outcomes'] as { outcomes: Record<string, unknown> }).outcomes)
      .toMatchObject({ tenantId: 'tenant-a', liveOperations: 5, simulatedOperations: 1, verifiedLiveOutcomes: 2, recoveredLiveOutcomes: 2, countedOutcomes: 4 });
    // The options answer set out all three options and recommended none.
    const options = (answered['GET /operations/:operationId/options'] as { comparison: { options: { option: string }[] } }).comparison;
    expect(options.options.map((o) => o.option).sort()).toEqual(['defer', 'release', 'staged']);
    expect(JSON.stringify(options)).not.toMatch(/"(score|rank|recommended)"/);
    // The catalog answers held controls with and without a mapped rule, and gaps as well as covered controls.
    const controls = (answered['GET /compliance/controls'] as { frameworks: { controls: { mappings: { tested: boolean; test_file?: string }[] }[] }[] }).frameworks.flatMap((f) => f.controls);
    expect([controls.some((c) => c.mappings.length > 0), controls.some((c) => c.mappings.length === 0)]).toEqual([true, true]);
    expect(controls.flatMap((c) => c.mappings).every((m) => m.tested === (typeof m.test_file === 'string'))).toBe(true);
    const gaps = (answered['GET /compliance/gaps'] as { frameworks: { covered: unknown[]; gaps: unknown[] }[] }).frameworks;
    expect([gaps.some((f) => f.covered.length > 0), gaps.some((f) => f.gaps.length > 0)]).toEqual([true, true]);
    // The evidence answer counted this tenant's recorded decisions under at least one mapped rule.
    const evidence = answered['GET /tenant/compliance/evidence'] as { frameworks: { controls: { mappings: { evidence: { events: number; firstAt?: string } }[] }[] }[] };
    const mappings = evidence.frameworks.flatMap((f) => f.controls.flatMap((c) => c.mappings));
    expect(evidence.frameworks.length).toBeGreaterThan(1);
    expect(mappings.some((m) => m.evidence.events > 0 && typeof m.evidence.firstAt === 'string')).toBe(true);
    expect(mappings.some((m) => m.evidence.events === 0 && m.evidence.firstAt === undefined)).toBe(true);
    expect((evidence as unknown as { unmappedDecisions: { rule_id: string }[] }).unmappedDecisions.map((d) => d.rule_id)).toContain('pdp-failure');
    // The reach answer went two steps, and said it was not the whole answer.
    const reach = answered['GET /tenant/graph/services/:service/reach'] as { visited: { service: string; depth: number }[]; complete: boolean; unknowns: string[] };
    expect(reach.visited.map((v) => [v.service, v.depth])).toEqual(expect.arrayContaining([['checkout', 1], ['storefront', 2]]));
    expect([reach.complete, reach.unknowns.length > 0]).toEqual([false, true]);
    // The observations answer held one with a window that ended and one with none, and never who imported them.
    const observed = answered['GET /tenant/graph/observations'] as { observations: { validity: string }[] };
    expect(observed.observations.map((o) => o.validity).sort()).toEqual(['ended', 'no_window']);
    expect(JSON.stringify(observed)).not.toContain(IMPORTED_BY);
    // The governance answer held every kind of node, both kinds of edge, and a live and a simulated release.
    const governance = answered['GET /tenant/graph/governance'] as { nodes: { kind: string; mode?: string }[]; edges: { kind: string }[] };
    expect([...new Set(governance.nodes.map((n) => n.kind))].sort()).toEqual(['evidence', 'policy', 'service']);
    expect([...new Set(governance.edges.map((e) => e.kind))].sort()).toEqual(['EVIDENCES', 'GOVERNED_BY']);
    expect(governance.nodes.flatMap((n) => (n.mode ? [n.mode] : [])).sort()).toEqual(['live', 'live', 'live', 'live', 'live', 'simulated']);
  });

  it('every guarded route refuses with the 401 and the 403 body the reference shows', async () => {
    const facts = routeFacts(createRouter(auth));
    const call = async (f: (typeof facts)[number], headers: Record<string, string>) => {
      const res = await fetch(`${base}/api/v1${f.path.replace(/:[A-Za-z]+/g, 'x')}`, { method: f.method, headers: { 'content-type': 'application/json', ...headers }, ...(f.method === 'GET' ? {} : { body: '{}' }) });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };
    const everyRole: Role[] = ['operator', 'approver', 'assessor', 'admin', 'policy_author'];
    const unregistered: Record<number, string[]> = {};
    let guarded = 0;
    for (const f of facts) {
      const route = `${f.method} ${f.path}`;
      if (!f.needsToken) { expect(route).toBe('GET /health'); continue; }
      guarded += 1;
      // No token, and a token that is not one: 401, the same body.
      for (const headers of [{}, { authorization: 'Bearer not-a-token' }]) {
        const refused = await call(f, headers);
        expect([refused.status, UnauthorizedAnswerSchema.safeParse(refused.json).success], route).toEqual([401, true]);
      }
      // A registered person whose token carries no role: 403, naming the route's roles and then admin.
      const noRole = await call(f, { authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'alice', roles: [] })}` });
      expect([noRole.status, RoleRefusalSchema.safeParse(noRole.json).success, ForbiddenAnswerSchema.safeParse(noRole.json).success], route).toEqual([403, true, true]);
      expect(noRole.json['requiredRoles'], route).toEqual([...(f.roles ?? []), 'admin']);
      // Every role, and registered in no tenant: refused by the tenancy check wherever the route reaches it.
      const nobody = await call(f, { authorization: `Bearer ${issueDevToken(auth, 'test', { sub: 'nobody.at.all', roles: everyRole })}` });
      (unregistered[nobody.status] ??= []).push(route);
      if (nobody.status === 403) expect([TenancyRefusalSchema.safeParse(nobody.json).success, nobody.json['code']], route).toEqual([true, 'unknown_principal']);
    }
    expect(guarded).toBe(111);
    // Two routes refuse the empty body first, and one finds no such operation; the rest refuse the caller.
    expect([unregistered[403]!.length, unregistered[400], unregistered[404]]).toEqual([108, ['POST /operations/releases', 'POST /operations/:operationId/decision'], ['GET /operations/:operationId/evidence']]);
    // The reference shows those bodies on every guarded operation.
    const doc = buildOpenApi(createRouter(auth), '0.0.0') as { paths: Record<string, Record<string, { responses: Record<string, { content?: Record<string, { schema: { anyOf?: unknown[]; required?: string[] } }> }> }>> };
    const shown = Object.values(doc.paths).flatMap((byMethod) => Object.values(byMethod));
    expect(shown.filter((op) => op.responses['401']?.content?.['application/json']?.schema.required?.join() === 'error,reason')).toHaveLength(111);
    expect(shown.filter((op) => op.responses['403']?.content?.['application/json']?.schema.anyOf?.length === 3)).toHaveLength(111);
  });

  it('a query value a read route declares, given twice or as an object, is refused, or read as not given where the route says so', async () => {
    // Express gives a list for a name given twice and an object for `name[x]=`. A route that cast either to text
    // would hand on something that is not text.
    const out: Record<string, string> = {};
    let asked = 0;
    for (const f of routeFacts(createRouter(auth))) {
      if (f.method !== 'GET') continue;
      const shape = (f.schemas?.query as unknown as { shape?: Record<string, unknown> } | undefined)?.shape;
      if (!shape) continue;
      for (const name of Object.keys(shape)) {
        // And a value the declared schema itself refuses for this name (a count or a time that is not one): the
        // handler has to refuse it too, or the reference promises a check the route does not make.
        const declaredRefuses = !f.schemas!.query!.safeParse({ [name]: 'x' }).success;
        for (const [kind, query] of [['twice', `${name}=a&${name}=b`], ['object', `${name}[x]=a`], ...(declaredRefuses ? [['not what it declares', `${name}=x`] as const] : [])] as const) {
          let status = 0;
          for (const who of [{ sub: 'dana.admin', roles: ['admin'] }, { sub: 'alice', roles: ['operator', 'approver', 'assessor', 'admin', 'policy_author'] }, { sub: 'root.operator', roles: ['admin'] }]) {
            const res = await fetch(`${base}/api/v1${f.path.replace(/:[A-Za-z]+/g, 'x')}?${query}`, { headers: { authorization: `Bearer ${issueDevToken(auth, 'test', who as { sub: string; roles: Role[] })}` } });
            status = res.status;
            await res.text();
            if (status !== 403) break;
          }
          asked += 1;
          if (status !== 400) out[`${f.path} ${name} ${kind}`] = String(status);
        }
      }
    }
    // Fifty-two for the twenty-six declared names, twice and as an object, and fifteen names whose schema refuses "x".
    expect(asked).toBe(67);
    // Sixty-three are a 400. Two routes read a value that is not one name as no name, on purpose: the list of
    // records of processing then answers for the caller's own tenant, as it does with no name, and the model list
    // answers for the configured provider.
    expect(out).toEqual({
      '/compliance/ropa tenantId twice': '200', '/compliance/ropa tenantId object': '200',
      '/settings/models provider twice': '200', '/settings/models provider object': '200',
    });
  });

  it('a request its schema refuses is answered with a 400 that says at least the error, in one of six shapes', async () => {
    const shapes: Record<string, number> = {};
    const notRefused: string[] = [];
    const notSwept: string[] = [];
    for (const f of routeFacts(createRouter(auth))) {
      const route = `${f.method} ${f.path}`;
      if (!f.schemas || (f.schemas.nothing && !f.schemas.refuses)) continue;
      // The model connection test builds a provider from whatever it is sent and the machine's own settings, so
      // nothing made up is sent to it here; its refusals have their own test.
      if (route === 'POST /settings/test-llm') { notSwept.push(route); continue; }
      // One input the route's own schema refuses, for the body, for the query and for a name it refuses outright.
      const tries: { query: string; body?: unknown }[] = [];
      if (f.schemas.body) {
        const bad = [{ __invalid__: true }, []].find((candidate) => !f.schemas!.body!.safeParse(candidate).success);
        if (bad) tries.push({ query: '', body: bad });
      }
      if (f.schemas.query) {
        const bad = [{ limit: 'x' }, { from: 'x' }, { q: '' }, { provider: ['a', 'b'] }, { tenantId: '' }].find((candidate) => !f.schemas!.query!.safeParse(candidate).success);
        if (bad) tries.push({ query: `?${new URLSearchParams(bad as never).toString()}` });
      }
      if (f.schemas.refuses) tries.push({ query: `?${f.schemas.refuses[0]}=x` });
      if (!tries.length) { notSwept.push(route); continue; }
      for (const t of tries) {
        let status = 0;
        let json: Record<string, unknown> = {};
        // A tenant's administrator, then a person with every role, then an operator of the installation: the first the route lets in.
        for (const who of [{ sub: 'dana.admin', roles: ['admin'] }, { sub: 'alice', roles: ['operator', 'approver', 'assessor', 'admin', 'policy_author'] }, { sub: 'root.operator', roles: ['admin'] }]) {
          const res = await fetch(`${base}/api/v1${f.path.replace(/:[A-Za-z]+/g, 'x')}${t.query}`, { method: f.method, headers: { 'content-type': 'application/json', authorization: `Bearer ${issueDevToken(auth, 'test', who as { sub: string; roles: Role[] })}` }, ...(f.method === 'GET' ? {} : { body: JSON.stringify(t.body ?? {}) }) });
          status = res.status;
          json = (await res.json()) as Record<string, unknown>;
          if (status !== 403) break;
        }
        if (status !== 400) { notRefused.push(`${status} ${route}`); continue; }
        expect(BadRequestAnswerSchema.safeParse(json).success, route).toBe(true);
        const shape = Object.keys(json).sort().join(',');
        shapes[shape] = (shapes[shape] ?? 0) + 1;
      }
    }
    // Thirty-nine refusals, in five sets of fields; `details` is a list in some and one sentence in others, which makes six.
    expect(shapes).toEqual({ 'code,details,error,requestId': 24, error: 6, 'code,error': 4, 'details,error': 3, 'error,success': 2 });
    // Three are not a 400: one answers whatever it is sent, one reads what is not one name as no name, and the builder is off.
    expect(notRefused.sort()).toEqual(['200 GET /settings/models', '200 POST /audit/checkpoint/check', '404 POST /build']);
    expect(notSwept).toHaveLength(10);
    // The reference shows that body wherever it shows a 400.
    const doc = buildOpenApi(createRouter(auth), '0.0.0') as { paths: Record<string, Record<string, { responses: Record<string, { content?: Record<string, { schema: { required?: string[] } }> }> }>> };
    const with400 = Object.values(doc.paths).flatMap((byMethod) => Object.values(byMethod)).filter((op) => op.responses['400']);
    expect([with400.length, with400.filter((op) => op.responses['400']!.content?.['application/json']?.schema.required?.join() === 'error').length]).toEqual([51, 51]);
  });

  it('the reference shows that schema as the 200 answer, and shows no 200 for a route that says nothing', () => {
    const doc = buildOpenApi(createRouter(auth), '0.0.0-test') as { paths: Record<string, Record<string, { responses: Record<string, { description: string; content?: { 'application/json': { schema: unknown } } }> }>> };
    expect(doc.paths['/health']!['get']!.responses['200']).toEqual({
      description: 'The answer when the request succeeds.',
      content: { 'application/json': { schema: { type: 'object', properties: { status: { type: 'string', enum: ['healthy'] }, timestamp: { type: 'string' }, version: { type: 'string' } }, required: ['status', 'timestamp', 'version'], additionalProperties: false } } },
    });
    expect(doc.paths['/health']!['get']!.responses['default']!.description).toBe('Any other answer: not described yet.');
    let shown = 0;
    for (const ops of Object.values(doc.paths)) for (const op of Object.values(ops)) if (op.responses['200'] ?? op.responses['201']) shown += 1;
    expect(shown).toBe(Object.keys(CALLS).length + Object.keys(WRITTEN).length + NEEDS_OPA.length);
    // A proposed change is answered 201 and nothing else that succeeds.
    expect(Object.keys(doc.paths['/tenant/policy/changes']!['post']!.responses).filter((status) => status.startsWith('2'))).toEqual(['201']);
    // A release request says it answers 201 when it made a release and 200 when the same request was made before.
    expect(Object.keys(doc.paths['/operations/releases']!['post']!.responses).sort()).toEqual(['200', '201', '400', '401', '403', 'default']);
    // A list of several shapes is shown as one of them, each with its own fields.
    const nodes = (doc.paths['/tenant/graph/ownership']!['get']!.responses['200']!.content!['application/json'].schema as { properties: { nodes: { items: { oneOf?: unknown[]; anyOf?: unknown[] } } } }).properties.nodes.items;
    expect((nodes.oneOf ?? nodes.anyOf ?? []).length).toBe(4);
    expect(doc.paths['/builds']!['get']!.responses['default']!.description).toBe('Not described yet.');
    // Every route either says what it answers or is on the written list of those that do not, and never both.
    const all = routeFacts(createRouter(auth));
    expect(all.filter((f) => !f.response).map((f) => `${f.method} ${f.path}`).sort()).toEqual(Object.keys(NOT_DESCRIBED).sort());
    expect(all.filter((f) => f.response).length + Object.keys(NOT_DESCRIBED).length).toBe(all.length);
    // The one answer that is not JSON is shown under its own media type, as text.
    expect(doc.paths['/metrics']!['get']!.responses['200']!.content).toMatchObject({ 'text/plain': { schema: { type: 'string' } } });
  });
});
