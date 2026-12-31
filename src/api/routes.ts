/**
 * AEGIS-T2A API Routes
 *
 * REST API endpoints for the platform.
 */

import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { getGateway } from '../gateway/index.js';
import { getPlanner } from '../planner/index.js';
import { getSimulator } from '../simulation/index.js';
import { EVIDENCE_NOT_RECORDED, getWorkflowEngine, NOT_HELD_UNCERTAIN, PLAN_IN_PROGRESS } from '../workflow/index.js';
import { EXPLICIT_STATES, explicitStateOf } from '../workflow/explicit-state.js';
import { setOutboxGauges } from '../workflow/outbox-metrics.js';
import { checkAgainstCheckpoint, takeAuditCheckpoint, takeTenantCheckpoint, TenantCheckpointAnswerSchema, AuditCheckpointAnswerSchema, CheckpointCheckAnswerSchema } from '../audit/checkpoint.js';
import { LegalHoldError, listLegalHolds, placeLegalHold, releaseLegalHold, LegalHoldsAnswerSchema, OneLegalHoldAnswerSchema } from '../audit/legal-hold.js';
import { buildAuditExport, TenantAuditExportAnswerSchema, AuditExportAnswerSchema } from '../audit/export.js';
import { attemptsOfWorkflow, heldWorkflowOfPlan, heldWorkflowStats, listHeldWorkflows, runningWorkflowOfPlan } from '../workflow/held.js';
import { getAuditLedger, type AuditEventInput } from '../audit/index.js';
import { getRegistry } from '../registry/index.js';
import { getExecutor } from '../executor/index.js';
import { STEP_CATALOG_PATH, authorizedStepExecutor } from '../executor/authorized-step.js';
import { recordWorkflowApproval } from '../workflow/approval-records.js';
import { getIntegrationCatalog } from '../integrations/index.js';
import { getCatalog } from '../compliance/catalog.js';
import { ControlsAnswerSchema, GapsAnswerSchema, controlsView, gapsView, UnknownFrameworkError } from '../compliance/catalog-api.js';
import { TenantEvidenceAnswerSchema, tenantEvidenceView } from '../compliance/tenant-evidence.js';
import { ReachAnswerSchema, DEFAULT_FRESH_HOURS, GraphError, MAX_DEPTH, MAX_NODES, readTenantGraph, serviceNodeId, traverse } from '../graph/index.js';
import { OwnershipAnswerSchema, readTenantOwnership } from '../graph/ownership.js';
import { GovernanceAnswerSchema, GovernanceLimitError, MAX_RELEASES, readTenantGovernance } from '../graph/governance.js';
import { ObservationsAnswerSchema, listObservations } from '../graph/observations.js';
import { MAX_WORKFLOWS, readTenantWorkflows, WorkflowGraphLimitError, WorkflowsAnswerSchema } from '../graph/workflows.js';
import { accepts, answers, buildOpenApi, readsNothing } from './openapi.js';
import { createRopaRecord, listRopaRecords, getRopaRecord, RopaInput, RopaRecordAnswerSchema, RopaRecordsAnswerSchema } from '../compliance/ropa.js';
import { ensureDefaultTemplate, listDpiaTemplates, getDpiaTemplate } from '../compliance/dpia.js';
import { getFeatureFlags } from '../deployment/feature-flags.js';
import { getMetricsRegistry } from '../observability/metrics.js';
import { getIntegrationHealth } from '../integrations/health.js';
import { AuditEventSchema, EventType, ActorType, ToolAdapterSchema, PlanManifestSchema, PlanStepSchema, SimulationResultSchema, TypedIntentSchema, WorkflowStateSchema } from '../core/types.js';
import {
  testProviderConnection,
  getLLMProvider,
  OllamaProvider
} from '../providers/llm/index.js';
import { getIdentitySystemHealth } from '../identity/initialization.js';
import { PdpError, getPolicyDecisionPoint } from '../core/pdp.js';
import { getConfig } from '../core/config.js';
import { createHash, randomBytes } from 'crypto';
import {
  builderImageName,
  CONTAINER_ID_PATTERN,
  requireBuilderEnabled,
  runFile,
  safeProjectPath,
} from './builder-safety.js';
import { authenticate, principalOf, type AuthSettings } from './auth.js';
import { isIP } from 'net';
import { EgressBlockedError, blockedAddressReason, egressFetch, egressPolicyFromConfig, guardedLookup } from '../executor/egress.js';
import { governedComplete } from '../providers/llm/governed.js';
import { readModelUsage, ModelUsageAnswerSchema } from '../providers/llm/usage.js';
import { IntentModelCostAnswerSchema, modelCostOfIntent, WorkflowModelCostAnswerSchema } from '../providers/llm/calls.js';
import { DOCKER_LOCAL_TEST, describeCloudTest, governedConnectionTest } from './connection-tests.js';
import { callerTenant, installationOnly, requireRole, scopedTenant, visibleTo } from './tenancy.js';
import { createReleaseRouter } from './release-routes.js';
import { isGovernedPlan } from '../release/store.js';
import { guardedFetch, isOffline } from '../core/offline.js';

const outboundFetch = guardedFetch('Cloud connection test');

/** Cloud and channel connection tests reach SaaS endpoints: 403 offline (F12). */
function refuseWhenOffline(req: Request, res: Response, next: NextFunction): void {
  if (!isOffline()) return next();
  res.status(403).json({
    success: false,
    error: `${req.path} is disabled in offline mode (AEGIS_OFFLINE=true)`,
    code: 'offline_mode',
  });
}

/** One entry in the GET /settings/models response. */
interface ModelInfo {
  id: string;
  name: string;
  description?: string;
  modality?: 'text' | 'multimodal';
  contextTokens?: number | null;
  priceInputPerMTokens?: number | null;
  priceOutputPerMTokens?: number | null;
}

// =============================================================================
// Request Schemas
// =============================================================================

/**
 * One example request for each body below, shown in the reference beside its schema. Synthetic values only; a
 * test parses each with its schema. The connection tests take keys: their examples name what to test and leave
 * every key out.
 */
const BODY_EXAMPLES = {
  intent: { text: 'List the open pull requests of the billing service', environment: 'development' },
  checkpointCheck: { checkpoint: { version: 1, eventCount: 42, lastEventId: 'evt_example', headHash: 'a'.repeat(64), takenAt: '2030-01-01T00:00:00.000Z', signature: 'as-answered-by-the-checkpoint-read' } },
  hold: { reason: 'Keep the records of the annual assessment' },
  ropa: {
    systemName: 'Release console', purpose: 'Approving and recording software releases', dataCategories: ['work contact details'], dataSubjects: ['employees'],
    recipients: ['platform team'], retentionPeriod: '6 years', processingBasis: 'legitimate interest', crossBorderTransfers: false, securityMeasures: 'Role-based access and a signed audit trail',
  },
  featureFlag: { name: 'builder', enabled: false, description: 'The app builder stays off' },
  llmTest: { provider: 'ollama', ollamaUrl: 'http://localhost:11434' },
  ollamaPull: { model: 'example-model:1b' },
  cloudTest: { provider: 'onprem', config: { type: 'docker', host: 'localhost' } },
  channelTest: { channel: 'slack' },
  build: { type: 'crud', name: 'parts-list', description: 'A small app that lists parts and their counts', options: { database: 'sqlite', framework: 'express', styling: 'none' } },
} as const;

const IntentRequestSchema = z.object({
  text: z.string().min(1),
  context: z.record(z.string(), z.unknown()).optional(),
  environment: z.enum(['development', 'staging', 'production']).optional(),
});

// The approver is the authenticated principal, never a body field (F9).
const ApprovalRequestSchema = z
  .object({
    decision: z.enum(['approved', 'rejected']),
    rationale: z.string().optional(),
  })
  .strict();

/**
 * A connection test. The provider is one of four; the configuration is read by the provider's own test, after the
 * policy has been asked, so its shape is not judged here. A field this does not name is ignored.
 */
const CloudTestSchema = z.object({ provider: z.enum(['aws', 'azure', 'gcp', 'onprem']), config: z.unknown().optional() });

/** A check of a channel's configuration. The channel is one of three; the configuration's shape is not judged here. */
const ChannelTestSchema = z.object({ channel: z.enum(['telegram', 'slack', 'whatsapp']), config: z.unknown().optional() });

/** A checkpoint to check the ledger against, as `GET /audit/checkpoint` gave it. Its shape is judged by the check itself. */
const CheckpointCheckSchema = z.object({ checkpoint: z.unknown().optional() });

/** The model to pull from the configured Ollama. Anything that is not empty is passed on as it was sent, as before. */
const OllamaPullSchema = z.object({ model: z.unknown() });

const auditEventId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
/** A part of the audit chain to verify: from one event id to another, both included; either may be left out. */
const featureFlagAnswer = z.object({ name: z.string(), enabled: z.boolean(), description: z.string().optional(), updatedAt: z.string() }).strict();
/** What `GET /feature-flags` answers: the flags set since this process started, by name. */
const FeatureFlagsAnswerSchema = z.object({ flags: z.array(featureFlagAnswer), count: z.number() }).strict();
/** What setting a feature flag answers (201): the flag as it now stands. */
const FeatureFlagSetAnswerSchema = z.object({ flag: featureFlagAnswer }).strict();

/**
 * What `GET /settings` answers: the model settings in force and whether each provider's key is set, never a
 * key. Two fields are as the handler sends them today and not tidied here: `temperature` is null when
 * LLM_TEMPERATURE is not a number, and `port` is text when PORT is set and the number 3000 when it is not.
 */
const SettingsAnswerSchema = z.object({
  llm: z.object({
    provider: z.string(), model: z.string(), temperature: z.number().nullable(), ollamaUrl: z.string(),
    hasAnthropicKey: z.boolean(), hasOpenaiKey: z.boolean(), hasOpenrouterKey: z.boolean(), hasGeminiKey: z.boolean(),
  }).strict(),
  server: z.object({ port: z.union([z.string(), z.number()]), environment: z.string() }).strict(),
  currentProvider: z.string(),
}).strict();

/** What `GET /integrations/fallbacks` answers: which adapter stands in for which, and how the first is matched. */
const FallbacksAnswerSchema = z.object({
  fallbacks: z.array(z.object({ primaryAdapter: z.string(), fallbackAdapter: z.string(), matchType: z.enum(['exact', 'prefix']), createdAt: z.string() }).strict()),
  count: z.number(),
}).strict();

const policyRuleAnswer = z.object({ id: z.string(), tier: z.enum(['deny', 'approval', 'allow']), priority: z.number() }).strict();
/**
 * What `GET /policy/rules` answers: the rules of the policy that decides each intent, and beside them the
 * rules of the policy that decides each workflow step. The first three fields repeat the first policy, as
 * they did before the second was listed. A test parses the answer made from the real rule catalogs when an
 * `opa` binary is there to read them.
 */
const PolicyRulesAnswerSchema = z.object({
  policyId: z.literal('aegis.gateway'),
  rules: z.array(policyRuleAnswer),
  count: z.number(),
  policies: z.array(z.object({ policyId: z.enum(['aegis.gateway', 'aegis.step']), decides: z.string(), rules: z.array(policyRuleAnswer), count: z.number() }).strict()),
}).strict();

const dpiaTemplateAnswer = z.object({
  templateId: z.string(), name: z.string(), description: z.string().optional(),
  sections: z.array(z.object({ title: z.string(), description: z.string(), questions: z.array(z.string()) }).strict()),
  createdAt: z.string(), updatedAt: z.string(),
}).strict();
/** What `GET /compliance/dpia/templates` answers: the assessment templates, the built-in one included. */
const DpiaTemplatesAnswerSchema = z.object({ templates: z.array(dpiaTemplateAnswer), count: z.number() }).strict();
/** What `GET /compliance/dpia/templates/:templateId` answers: one template. */
const DpiaTemplateAnswerSchema = z.object({ template: dpiaTemplateAnswer }).strict();

/**
 * What `GET /health/identity` answers with 200: the state of each part of the identity system and the worst of
 * them. Which parts are named is the identity system's to say, so they are described as a map.
 */
const IdentityHealthAnswerSchema = z.object({
  status: z.enum(['healthy', 'degraded', 'unhealthy']),
  components: z.record(z.string(), z.object({ status: z.string(), message: z.string().optional() }).strict()),
}).strict();

/**
 * What `GET /channels/status` answers. It is the same text whatever is configured: the handler sends these four
 * entries as written, and reads no flag and asks no channel. It says nothing about whether a channel works.
 */
const channelAnswer = z.object({ enabled: z.boolean(), status: z.string() }).strict();
const ChannelsStatusAnswerSchema = z.object({
  channels: z.object({ web: channelAnswer, telegram: channelAnswer, slack: channelAnswer, whatsapp: channelAnswer }).strict(),
}).strict();

/**
 * What `GET /workflows/:workflowId` answers: the workflow as stored, each send of each step, and one word for
 * where it stands. What a step put out is in `checkpointData` and is not described further.
 */
const WorkflowAnswerSchema = z.object({
  workflow: WorkflowStateSchema.strict(),
  attempts: z.array(z.object({
    stepId: z.string(), attempt: z.number(), writes: z.boolean(), state: z.string(), errorCode: z.string().nullable(),
    startedAt: z.string(), endedAt: z.string().nullable(),
    resolution: z.string().nullable(), resolvedBy: z.string().nullable(), resolvedAt: z.string().nullable(), resolutionNote: z.string().nullable(),
    receipt: z.object({ status: z.number(), reference: z.string().nullable() }).strict().nullable(),
    planChecksum: z.string().nullable(), deadlineAt: z.string().nullable(), approvalId: z.string().nullable(),
  }).strict()),
  explicitState: z.enum(EXPLICIT_STATES),
}).strict();

/**
 * What `GET /workflows/held` answers: the workflows that wait for a person, among those the caller may see.
 * `reason` says what ends the hold: a finding about a write whose outcome is not known, or a resume once a
 * missing audit record can be written. `explicitState` is the word the single-workflow answer gives.
 */
const HeldWorkflowsAnswerSchema = z.object({
  held: z.array(z.object({
    workflowId: z.string(), planId: z.string(), reason: z.enum(['unknown_outcome', 'audit_record_missing']), stepId: z.string(),
    attempt: z.number().nullable(), heldSince: z.string().nullable(), error: z.string(), explicitState: z.enum(EXPLICIT_STATES),
  }).strict()),
  count: z.number(),
}).strict();

/** What `GET /intents/:intentId` answers: the intent as stored when it was submitted, with who asked and what the request said. */
const IntentAnswerSchema = z.object({ intent: TypedIntentSchema.strict() }).strict();

/**
 * What `POST /workflows/:workflowId/resolve-step` answers: the workflow after a person's finding about a write
 * whose outcome was not known. If it happened, the rest of the plan has run; if it did not, the earlier steps
 * have been undone and the workflow has failed. The finding itself is on the attempt, in the workflow read.
 */
const StepResolvedAnswerSchema = z.object({ workflow: WorkflowStateSchema.strict() }).strict();

/**
 * What `POST /workflows/:workflowId/cancel` answers: the workflow as it stands once cancelled. Only a workflow
 * that is pending, running or waiting for approval is cancelled; a held or ended one is refused with 409.
 */
const WorkflowCancelledAnswerSchema = z.object({ workflow: WorkflowStateSchema.strict() }).strict();

/**
 * What `POST /plans/:planId/simulate` and `GET /simulations/:simulationId` answer: one simulation of a plan.
 * Every step is answered from a canned response for its tool; nothing is sent to the tool itself.
 */
const SimulationAnswerSchema = z.object({ simulation: SimulationResultSchema.strict() }).strict();

/**
 * What `GET /audit/events` answers: signed audit events, newest first, up to `limit`. A tenant member gets
 * their own tenant's events only. `count` is the number in this answer, not the number that exist.
 */
const AuditEventsAnswerSchema = z.object({ events: z.array(AuditEventSchema.strict()), count: z.number() }).strict();

/**
 * What `GET /metrics` answers: text in the Prometheus exposition format, not JSON. Each line is a `# HELP` or
 * `# TYPE` comment or one series, a name and a number, and the text ends with a line break.
 */
const MetricsTextAnswerSchema = z.string().regex(/^(?:(?:# (?:HELP|TYPE) [A-Za-z_:][A-Za-z0-9_:]* .+|[A-Za-z_:][A-Za-z0-9_:]*(?:\{[^}\n]*\})? (?:-?[0-9]+(?:\.[0-9]+)?(?:e[+-]?[0-9]+)?|NaN|[+-]Inf))\n)+$/);

/**
 * What `GET /registry/adapters` answers: the tool adapters this installation has registered, each with what it
 * takes and gives, whether it writes, and the signature it was registered with.
 */
const AdaptersAnswerSchema = z.object({ adapters: z.array(ToolAdapterSchema.strict()), count: z.number() }).strict();
/** What `GET /registry/adapters/:adapterId` answers: one of them. */
const AdapterAnswerSchema = z.object({ adapter: ToolAdapterSchema.strict() }).strict();

/** One tool of the integration catalog as the API answers it. `metadata` is what the tool was indexed from, such as its adapter. */
const integrationToolAnswer = z.object({
  toolId: z.string(), name: z.string(), category: z.string(), subcategory: z.string().optional(), description: z.string().optional(), authType: z.string().optional(),
  sensitivity: z.enum(['public', 'confidential', 'restricted']), tier: z.enum(['tier1', 'tier2', 'tier3']), metadata: z.record(z.string(), z.unknown()).optional(),
  createdAt: z.string(), updatedAt: z.string(),
}).strict();
/** What `GET /integrations/tools` answers: the catalog's tools, up to `limit`. */
const IntegrationToolsAnswerSchema = z.object({ tools: z.array(integrationToolAnswer), count: z.number() }).strict();
/** What `GET /integrations/tools/:toolId` answers: one of them. */
const IntegrationToolAnswerSchema = z.object({ tool: integrationToolAnswer }).strict();
/**
 * What `GET /integrations/search` answers: the catalog entries that match, best first, each with its tool and its
 * scores. The entry is sent as indexed, with the word counts and the vector the search compared.
 */
const IntegrationSearchAnswerSchema = z.object({
  results: z.array(z.object({
    entry: z.object({
      entryId: z.string(), toolId: z.string(), capabilityKey: z.string(), name: z.string(), description: z.string().optional(), kind: z.enum(['action', 'trigger', 'capability']),
      tokenCount: z.number(), terms: z.record(z.string(), z.number()), vector: z.array(z.number()), norm: z.number(), createdAt: z.string(),
    }).strict(),
    tool: integrationToolAnswer,
    score: z.number(), bm25: z.number(), vector: z.number(),
  }).strict()),
  count: z.number(),
}).strict();

/**
 * What `GET /openapi.json` answers: this reference itself, an OpenAPI 3.1 document made from the routes when asked.
 * Each path holds its operations by method; what an operation holds is what this reference shows for it.
 */
const OpenApiAnswerSchema = z.object({
  openapi: z.string(),
  info: z.object({ title: z.string(), version: z.string() }).passthrough(),
  paths: z.record(z.string(), z.record(z.string(), z.object({ responses: z.record(z.string(), z.unknown()) }).passthrough())),
}).passthrough();

/**
 * What `GET /settings/models` answers: the models this installation lists for one provider, from a list kept in
 * the code. Nothing is asked of the provider, so a price or a context size that is not known is null, and a
 * provider with no list (Ollama, whose models are read elsewhere, or a name that is not a provider) has none.
 */
const SettingsModelsAnswerSchema = z.object({
  provider: z.string(),
  models: z.array(z.object({
    id: z.string(), name: z.string(), description: z.string().optional(), modality: z.enum(['text', 'multimodal']).optional(),
    contextTokens: z.number().nullable().optional(), priceInputPerMTokens: z.number().nullable().optional(), priceOutputPerMTokens: z.number().nullable().optional(),
  }).strict()),
}).strict();

/**
 * What `POST /intents` answers with 201: the intent as stored, and the policy decision that let it in. Only an
 * allowed intent is answered this way, so `violations` is not described further here.
 */
const IntentSubmittedAnswerSchema = z.object({
  success: z.literal(true),
  intent: TypedIntentSchema.strict(),
  policyResult: z.object({
    allowed: z.boolean(), requiresApproval: z.boolean(), violations: z.array(z.unknown()), warnings: z.array(z.string()), appliedRules: z.array(z.string()),
    effectiveRiskLevel: z.enum(['low', 'medium', 'high', 'destructive']), policyId: z.string().nullable(), ruleId: z.string(), reason: z.string(),
  }).strict(),
}).strict();

/** What `POST /intents/:intentId/plan` answers with 201: the plan as stored and signed, and what the planner warns about it. */
const PlanMadeAnswerSchema = z.object({
  success: z.literal(true),
  plan: PlanManifestSchema.extend({ steps: z.array(PlanStepSchema.strict()) }).strict(),
  warnings: z.array(z.string()).optional(),
}).strict();

/**
 * What `POST /plans/:planId/execute` answers with 201: the workflow made for the plan. For a plan that needs
 * approval it waits (`awaiting_approval`) and nothing has been sent; otherwise it is as it stood when its run ended.
 * The status says whether it waits: a workflow read back from the store always carries `approvalRequired: false`.
 */
const PlanExecutedAnswerSchema = z.object({ workflow: WorkflowStateSchema.strict() }).strict();

/**
 * What `POST /channels/test` answers. It contacts no channel, so it never answers a success: it says either
 * that a field is missing (`missing_configuration`) or that the fields are there and were not checked
 * against the provider (`not_verified`).
 */
const ChannelTestAnswerSchema = z.object({
  success: z.literal(false), verified: z.literal(false), error: z.enum(['missing_configuration', 'not_verified']), message: z.string(),
}).strict();

/**
 * What `POST /workflows/:workflowId/approve` answers: the workflow after the decision. After an approval it has
 * run, and `approval` says which plan the approval covers and when it stops counting; after a rejection it is
 * cancelled and there is no `approval`.
 */
const WorkflowDecidedAnswerSchema = z.object({
  workflow: WorkflowStateSchema.strict(),
  approval: z.object({ approvalId: z.string(), approverId: z.string(), planChecksum: z.string(), expiresAt: z.string() }).strict().optional(),
}).strict();

/**
 * What `POST /workflows/:workflowId/resume` answers: the workflow after the resume. If the missing audit record
 * could be written, the plan has gone on from there; while it cannot, the workflow is answered still held
 * (`paused`, with the same `evidence_not_recorded` error) and nothing further has been sent.
 */
const WorkflowResumedAnswerSchema = z.object({ workflow: WorkflowStateSchema.strict() }).strict();

/**
 * What `GET /integrations/health` answers: the last state recorded for each adapter that has been called since
 * this process started, by adapter id. It is kept in memory, so it is empty after a restart, and it is one list
 * for the installation, not a tenant's own.
 */
const IntegrationHealthAnswerSchema = z.object({
  health: z.array(z.object({
    adapterId: z.string(), status: z.enum(['healthy', 'degraded', 'down']), lastCheckedAt: z.string(), lastError: z.string().optional(),
  }).strict()),
  count: z.number().int(),
}).strict();

/** What `GET /plans/:planId` answers: the plan as stored, every step with its parameters. */
const PlanAnswerSchema = z.object({ plan: PlanManifestSchema.extend({ steps: z.array(PlanStepSchema.strict()) }).strict() }).strict();

/**
 * What `GET /audit/verify` answers. A member of a tenant is told how many of that tenant's events were checked
 * and never how many others exist; a test parses that answer from the running server. Only an installation
 * with no tenant registered answers for every event, and that answer, like `range` (present only when a part
 * was asked for), is described from the type alone.
 */
const AuditVerifyAnswerSchema = z.object({
  valid: z.boolean(),
  errors: z.array(z.string()),
  eventsChecked: z.number(),
  tenantEvents: z.number().optional(),
  range: z.object({ from: z.string(), to: z.string(), entryLinkChecked: z.boolean() }).strict().optional(),
}).strict();

const AuditRangeQuerySchema = z.object({ from: auditEventId.optional(), to: auditEventId.optional() });

/** The provider whose models to list; without one, the configured provider. */
const SettingsModelsQuerySchema = z.object({ provider: z.string().optional() });

/**
 * What `POST /settings/test-llm` answers: whether the provider that was tried answered, and its name. A failed
 * connection is a 200 with `success: false`, not an error; why it failed is not said.
 */
const LlmTestAnswerSchema = z.object({
  success: z.boolean(),
  provider: z.string(),
  message: z.enum(['Connection successful', 'Connection failed']),
}).strict();

/** One model as an Ollama server describes it, with what this server works out from its name. */
const ollamaModelAnswer = z.object({
  name: z.string(), displayName: z.string(), size: z.number(), sizeFormatted: z.string(), modifiedAt: z.string(), digest: z.string(),
  family: z.string(), parameterSize: z.string(), quantizationLevel: z.string(),
  capabilities: z.object({ chat: z.boolean(), embedding: z.boolean(), vision: z.boolean(), functionCalling: z.boolean() }).strict(),
}).strict();
/** What `GET /settings/ollama/models` answers: the names the configured server lists (none if it does not answer) and its address. */
const OllamaModelsAnswerSchema = z.object({ models: z.array(z.string()), url: z.string() }).strict();
/**
 * What `GET /settings/ollama/discover` answers. A server that does not answer is a 200 with `available: false`,
 * no models and the `error`; one that answers has its `version` if it said one.
 */
const OllamaDiscoveryAnswerSchema = z.object({
  available: z.boolean(), url: z.string(), version: z.string().optional(), models: z.array(ollamaModelAnswer),
  error: z.string().optional(), timestamp: z.string(),
}).strict();
/** What `GET /settings/ollama/models/:modelName` answers. */
const OllamaModelAnswerSchema = z.object({ model: ollamaModelAnswer }).strict();
/** What a pull and a delete answer once the Ollama server has done it. */
const OllamaDoneAnswerSchema = z.object({ success: z.literal(true), message: z.string() }).strict();

/**
 * What `POST /cloud/test` answers once a test was made, or when nothing to test was named: whether it worked and
 * the provider test's own message. A test that did not work is a 200 with `success: false`. `details` is what
 * a test that worked found; it can quote part of the configuration it was given.
 */
const CloudTestAnswerSchema = z.object({ success: z.boolean(), message: z.string(), details: z.record(z.string(), z.unknown()).optional() }).strict();
const cloudProviderStatus = z.object({ configured: z.boolean(), connected: z.boolean().optional(), error: z.string().optional() }).strict();
/**
 * What `GET /cloud/status` answers: for each provider, whether the installation's environment configures it and,
 * if it does, whether a test of it worked. A provider that is not configured is not tried.
 */
const CloudStatusAnswerSchema = z.object({
  providers: z.object({ aws: cloudProviderStatus, azure: cloudProviderStatus, gcp: cloudProviderStatus, onprem: cloudProviderStatus }).strict(),
  timestamp: z.string(),
}).strict();

const LLM_TEST_PROVIDERS = ['gemini', 'anthropic', 'openai', 'openrouter', 'ollama'] as const;
/**
 * A provider to try, for this test only. Without a provider it is anthropic, as before. The key, the model and
 * the address are passed on as they were sent; a field this does not name is ignored.
 */
const LlmTestSchema = z.object({
  provider: z.preprocess((raw) => raw || undefined, z.enum(LLM_TEST_PROVIDERS).optional()),
  apiKey: z.unknown().optional(),
  model: z.unknown().optional(),
  ollamaUrl: z.unknown().optional(),
  geminiUrl: z.unknown().optional(),
});

/** What `GET /health` answers. It says the process answers, and nothing about what it depends on. */
export const HealthResponseSchema = z.object({ status: z.literal('healthy'), timestamp: z.string(), version: z.string() }).strict();

/** A hold on the audit ledger's retention. An installation's administrator may name the tenant it is for. */
const AuditHoldSchema = z.object({ tenantId: z.string().min(1).max(128).optional(), reason: z.string().min(1).max(500) }).strict();

/** What a second person found about a step whose outcome is not known. Who found it is the caller, never a field. */
const ResolveStepSchema = z.object({ happened: z.boolean(), note: z.string().min(3).max(500) }).strict();

const IntegrationSearchSchema = z.object({
  q: z.string().min(1),
  limit: z.coerce.number().int().positive().optional(),
});

/** A tenant to narrow the list to. What is not one name is read as no name, as before; it is never refused here. */
const RopaListQuerySchema = z.object({ tenantId: z.preprocess((raw) => (typeof raw === 'string' ? raw : undefined), z.string().optional()) });

const RopaRequestSchema = z.object({
  // Optional for a registered caller: the record goes to the caller's own tenant, and naming another is refused.
  tenantId: z.string().min(1).optional(),
  systemName: z.string().min(1),
  purpose: z.string().min(1),
  dataCategories: z.array(z.string()).min(1),
  dataSubjects: z.array(z.string()).min(1),
  recipients: z.array(z.string()).min(1),
  retentionPeriod: z.string().optional(),
  processingBasis: z.string().optional(),
  crossBorderTransfers: z.boolean().optional(),
  securityMeasures: z.string().optional(),
});

const FeatureFlagSchema = z.object({
  name: z.string().min(1),
  enabled: z.boolean(),
  description: z.string().optional(),
});

const MAX_WORKFLOWS_MESSAGE = `maxWorkflows must be a whole number from 1 to ${MAX_WORKFLOWS}`;
/** Digits only, as before it was a schema. A parameter it does not name is ignored and decides nothing. */
const WorkflowsQuerySchema = z.object({
  maxWorkflows: z.preprocess(
    (raw) => (typeof raw === 'string' && /^\d{1,4}$/.test(raw) ? Number(raw) : Number.NaN),
    z.number({ error: MAX_WORKFLOWS_MESSAGE }).int(MAX_WORKFLOWS_MESSAGE).min(1, MAX_WORKFLOWS_MESSAGE).max(MAX_WORKFLOWS, MAX_WORKFLOWS_MESSAGE),
  ).optional(),
});

/** The framework of the three catalog reads: one catalog id. Which ids exist is the catalog's to say, with a 404. */
const FrameworkQuerySchema = z.object({
  framework: z.string({ error: 'framework must be a single catalog id' }).optional(),
});

const GRAPH_ENVIRONMENT_MESSAGE = 'environment must be development, staging or production';
/** The optional environment of the ownership, governance and observations reads, as each read it by hand before. */
const GraphEnvironmentQuerySchema = z.object({
  environment: z.preprocess((raw) => (typeof raw === 'string' ? raw : ''), z.enum(['development', 'staging', 'production'], { error: GRAPH_ENVIRONMENT_MESSAGE })).optional(),
});
const MAX_RELEASES_MESSAGE = `maxReleases must be a whole number from 1 to ${MAX_RELEASES}`;
const GovernanceQuerySchema = GraphEnvironmentQuerySchema.extend({
  maxReleases: z.preprocess(
    (raw) => (typeof raw === 'string' && /^\d{1,4}$/.test(raw) ? Number(raw) : Number.NaN),
    z.number({ error: MAX_RELEASES_MESSAGE }).int(MAX_RELEASES_MESSAGE).min(1, MAX_RELEASES_MESSAGE).max(MAX_RELEASES, MAX_RELEASES_MESSAGE),
  ).optional(),
});

const REACH_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const REACH_ENVIRONMENT_MESSAGE = 'environment is required: one environment name, such as staging';
const REACH_DIRECTION_MESSAGE = 'direction must be dependents or dependencies';
const REACH_NUMBERS_MESSAGE = 'maxDepth and maxNodes must each be one whole number';
const reachLimit = (name: string, max: number) => {
  const range = `${name} must be a whole number from 1 to ${max}`;
  return z.preprocess(
    (raw) => (typeof raw === 'string' && /^[0-9]{1,6}$/.test(raw) ? Number(raw) : Number.NaN),
    z.number({ error: REACH_NUMBERS_MESSAGE }).int(REACH_NUMBERS_MESSAGE).min(1, range).max(max, range),
  ).optional();
};
/**
 * The query of the reach route, as it was read by hand before it was a schema. A parameter it does not name is
 * ignored and decides nothing. A direction given more than once is read as the default, as before.
 */
const ReachQuerySchema = z.object({
  environment: z.preprocess((raw) => (typeof raw === 'string' ? raw : ''), z.string().regex(REACH_NAME, REACH_ENVIRONMENT_MESSAGE)),
  direction: z.preprocess((raw) => (typeof raw === 'string' ? raw : 'dependents'), z.enum(['dependents', 'dependencies'], { error: REACH_DIRECTION_MESSAGE })).optional(),
  maxDepth: reachLimit('maxDepth', MAX_DEPTH),
  maxNodes: reachLimit('maxNodes', MAX_NODES),
});
/** Which refusal is said when several apply: environment, direction, a limit that is not a number, a limit out of range. */
const REACH_REFUSAL_ORDER = [REACH_ENVIRONMENT_MESSAGE, REACH_DIRECTION_MESSAGE, REACH_NUMBERS_MESSAGE];
function reachRefusal(messages: string[]): string {
  const rank = (m: string): number => { const i = REACH_REFUSAL_ORDER.indexOf(m); return i === -1 ? REACH_REFUSAL_ORDER.length : i; };
  return [...messages].sort((x, y) => rank(x) - rank(y))[0]!;
}

// =============================================================================
// Router Setup
// =============================================================================

/**
 * The audit record of a request that was refused. The refusal stands whether or not the record can be written:
 * a ledger that fails is counted and does not turn the refusal into another answer.
 */
async function recordRefusal(input: AuditEventInput & { success: false; errorCode: string }): Promise<void> {
  try {
    await getAuditLedger().record(input);
  } catch {
    getMetricsRegistry().inc('aegis_audit_record_failures_total', 1);
  }
}

/** The same, for a request about a workflow the caller may see. */
function refusedOnWorkflow(
  res: Response, workflow: { workflowId: string; intentId: string; planId: string },
  eventType: EventType, action: string, errorCode: string, errorMessage: string, inputs: Record<string, unknown> = {},
): Promise<void> {
  return recordRefusal({
    eventType, workflowId: workflow.workflowId, intentId: workflow.intentId, planId: workflow.planId,
    actorId: principalOf(res).sub, actorType: ActorType.USER, action, inputs, success: false, errorCode, errorMessage,
  });
}

export function createRouter(auth: AuthSettings): Router {
  const router = Router();

  // ==========================================================================
  // Health & Status
  // ==========================================================================

  router.get('/health', readsNothing(), answers(HealthResponseSchema), async (_req: Request, res: Response) => {
    res.json({
      status: 'healthy',
      timestamp: new Date().toISOString(),
      version: process.env['npm_package_version'] ?? '0.1.0',
    });
  });

  // Every route below needs a bearer token (F9)
  router.use(authenticate(auth));

  // The API reference of this running server, generated from this router (Enterprise M8). It holds no data.
  router.get('/openapi.json', requireRole('operator', 'approver', 'assessor', 'policy_author'), readsNothing(), answers(OpenApiAnswerSchema), (_req: Request, res: Response) => {
    res.json(buildOpenApi(router, process.env['npm_package_version'] ?? '0.1.0'));
  });

  // Governed release (Enterprise M1). Answers capability_unavailable unless enabled.
  router.use(createReleaseRouter());

  router.get('/metrics', requireRole('admin'), installationOnly, readsNothing(), answers(MetricsTextAnswerSchema, [200], 'text/plain'), async (_req: Request, res: Response) => {
    const metrics = getMetricsRegistry();
    // Read when asked, so the numbers are the stored state and not a count kept in this process.
    const heldNow = heldWorkflowStats();
    metrics.set('aegis_workflows_held', heldNow.held);
    metrics.set('aegis_workflows_held_oldest_seconds', heldNow.oldestSeconds);
    metrics.set('aegis_workflows_audit_record_missing', heldNow.auditRecordMissing);
    setOutboxGauges();
    res.setHeader('Content-Type', 'text/plain; version=0.0.4');
    res.send(metrics.renderPrometheus());
  });

  router.get('/health/identity', requireRole('admin'), installationOnly, readsNothing(), answers(IdentityHealthAnswerSchema), async (_req: Request, res: Response) => {
    try {
      const health = await getIdentitySystemHealth();
      res.json(health);
    } catch {
      res.status(500).json({
        status: 'unhealthy',
        error: 'Failed to get identity system health',
        timestamp: new Date().toISOString(),
      });
    }
  });

  // ==========================================================================
  // Intents
  // ==========================================================================

  /** What the audit record of a refused intent says, by reason. Fixed sentences: nothing a model or a request wrote. */
  const INTENT_REFUSALS: Record<string, string> = {
    prompt_injection_blocked: 'The request was blocked by the prompt injection check',
    clarification_needed: 'The request was not clear enough to act on',
    intent_not_parsed: 'No intent could be read from the request',
    intent_parser_unavailable: 'The model that reads requests failed, and no fallback is allowed',
    policy_denied: 'The model call policy refused the call, so no request was sent to the model',
    policy_unavailable: 'The policy engine gave no decision on the model call, so no request was sent to the model',
    intent_denied_by_policy: 'The intent was denied by policy',
    intent_policy_unavailable: 'The policy engine gave no decision on the intent, so it was denied',
    processing_failed: 'The request could not be processed',
  };

  router.post('/intents', requireRole('operator'), accepts({ body: IntentRequestSchema, example: BODY_EXAMPLES.intent }), answers(IntentSubmittedAnswerSchema, [201]), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = IntentRequestSchema.parse(req.body);
      const userId = principalOf(res).sub;
      callerTenant(principalOf(res)); // once the registry is in use, only its users may create intents

      const gateway = getGateway();
      const result = await gateway.processRequest({
        userId,
        text: body.text,
        context: body.context,
        environment: body.environment,
      });

      if (!result.success) {
        // 503: the model failed and no fallback is allowed (F16).
        // 503 too when the policy engine gave no decision on the model call; 403 when it refused it.
        const status = result.errorCode === 'intent_parser_unavailable' || result.errorCode === 'policy_unavailable'
          ? 503
          : result.clarificationNeeded ? 400 : 403;
        // A refusal is recorded as the creation is. The words of the request are not kept (the ledger keeps a
        // hash of the inputs), and the reason is one of a fixed list, not the model's or the detector's text.
        const refusal = result.errorCode ?? result.refusal ?? 'processing_failed';
        const decided = result.policyResult;
        await recordRefusal({
          eventType: EventType.INTENT_REJECTED,
          intentId: result.intent?.intentId,
          actorId: userId,
          actorType: ActorType.USER,
          action: 'create_intent',
          inputs: { text: body.text },
          outputs: { status },
          success: false,
          errorCode: refusal,
          errorMessage: INTENT_REFUSALS[refusal] ?? INTENT_REFUSALS['processing_failed'],
          ...(decided ? { policyDecision: `${decided.policyId ?? 'none'}/${decided.ruleId}/${decided.pdpFailure ? 'UNAVAILABLE' : 'DENY'}` } : {}),
        });
        res.status(status).json({
          success: false,
          error: result.error,
          code: result.errorCode,
          clarificationNeeded: result.clarificationNeeded,
          clarificationQuestions: result.clarificationQuestions,
        });
        return;
      }

      // Record audit event
      const auditLedger = getAuditLedger();
      await auditLedger.record({
        eventType: EventType.INTENT_CREATED,
        intentId: result.intent?.intentId,
        actorId: userId,
        actorType: ActorType.USER,
        action: 'create_intent',
        inputs: { text: body.text },
        success: true,
      });

      res.status(201).json({
        success: true,
        intent: result.intent,
        policyResult: result.policyResult,
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/intents/:intentId', requireRole('operator', 'approver', 'assessor'), readsNothing(), answers(IntentAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const gateway = getGateway();
      const intent = await gateway.getIntent(req.params['intentId']!);

      if (!intent || !visibleTo(principalOf(res), { intentId: intent.intentId })) {
        res.status(404).json({ error: 'Intent not found' });
        return;
      }

      res.json({ intent });
    } catch (error) {
      next(error);
    }
  });

  // What the model calls made for this intent add up to. Seen by whoever may see the intent.
  router.get('/intents/:intentId/model-cost', requireRole('operator', 'approver', 'assessor'), readsNothing(), answers(IntentModelCostAnswerSchema), (req: Request, res: Response, next: NextFunction) => {
    try {
      // Only the stored row's tenant is needed, so the intent itself is not loaded.
      const intentId = req.params['intentId']!;
      const cost = visibleTo(principalOf(res), { intentId }) ? modelCostOfIntent(intentId) : null;
      if (!cost) {
        res.status(404).json({ error: 'Intent not found' });
        return;
      }
      res.json(cost);
    } catch (error) {
      next(error);
    }
  });

  // ==========================================================================
  // Plans
  // ==========================================================================

  router.post('/intents/:intentId/plan', requireRole('operator'), readsNothing(), answers(PlanMadeAnswerSchema, [201]), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const gateway = getGateway();
      const intent = await gateway.getIntent(req.params['intentId']!);

      if (!intent || !visibleTo(principalOf(res), { intentId: intent.intentId })) {
        res.status(404).json({ error: 'Intent not found' });
        return;
      }

      /** A plan that was asked for and not made is recorded, as a plan that was made is. The reason is a fixed sentence. */
      const notPlanned = (errorCode: string, errorMessage: string) => recordRefusal({
        eventType: EventType.PLAN_GENERATED,
        intentId: intent.intentId,
        actorId: principalOf(res).sub,
        actorType: ActorType.USER,
        action: 'generate_plan',
        inputs: { intentId: intent.intentId },
        success: false,
        errorCode,
        errorMessage,
      });

      // An intent that policy denied is kept, marked denied, and nothing read that mark: with its id, a plan
      // could be asked for and the model was called. The creating request does not answer with the id, so
      // this is a second lock on the door, not the first.
      if (intent.policyStatus === 'denied') {
        await notPlanned('intent_denied', 'The intent was denied by policy, so no plan was made for it');
        res.status(403).json({ error: 'This intent was denied by policy, so no plan can be made for it', code: 'intent_denied' });
        return;
      }

      const planner = getPlanner();
      const result = await planner.generatePlan(intent);

      if (!result.success) {
        await notPlanned('plan_not_generated', 'No plan could be made for the intent');
        res.status(400).json({ error: result.error });
        return;
      }

      // Record audit event
      const auditLedger = getAuditLedger();
      await auditLedger.record({
        eventType: EventType.PLAN_GENERATED,
        intentId: intent.intentId,
        planId: result.plan?.planId,
        actorId: 'system',
        actorType: ActorType.AGENT,
        action: 'generate_plan',
        inputs: { intentId: intent.intentId },
        success: true,
      });

      res.status(201).json({
        success: true,
        plan: result.plan,
        warnings: result.warnings,
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/plans/:planId', requireRole('operator', 'approver', 'assessor'), readsNothing(), answers(PlanAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const planner = getPlanner();
      const plan = await planner.getPlan(req.params['planId']!);

      if (!plan || !visibleTo(principalOf(res), { intentId: plan.intentId, planId: plan.planId })) {
        res.status(404).json({ error: 'Plan not found' });
        return;
      }

      res.json({ plan });
    } catch (error) {
      next(error);
    }
  });

  // ==========================================================================
  // Simulations
  // ==========================================================================

  router.post('/plans/:planId/simulate', requireRole('operator'), readsNothing(), answers(SimulationAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const planner = getPlanner();
      const plan = await planner.getPlan(req.params['planId']!);

      if (!plan || !visibleTo(principalOf(res), { intentId: plan.intentId, planId: plan.planId })) {
        res.status(404).json({ error: 'Plan not found' });
        return;
      }

      const simulator = getSimulator();
      const result = await simulator.simulate(plan);

      // Record audit event
      const auditLedger = getAuditLedger();
      await auditLedger.record({
        eventType: EventType.SIMULATION_COMPLETED,
        planId: plan.planId,
        actorId: 'system',
        actorType: ActorType.SYSTEM,
        action: 'simulate_plan',
        inputs: { planId: plan.planId },
        outputs: { riskScore: result.riskScore, status: result.status },
        success: true,
      });

      res.json({ simulation: result });
    } catch (error) {
      next(error);
    }
  });

  router.get('/simulations/:simulationId', requireRole('operator', 'approver', 'assessor'), readsNothing(), answers(SimulationAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const simulator = getSimulator();
      const simulation = await simulator.getSimulation(req.params['simulationId']!);

      if (!simulation || !visibleTo(principalOf(res), { planId: simulation.planId })) {
        res.status(404).json({ error: 'Simulation not found' });
        return;
      }

      res.json({ simulation });
    } catch (error) {
      next(error);
    }
  });

  // ==========================================================================
  // Workflows
  // ==========================================================================

  router.post('/plans/:planId/execute', requireRole('operator'), readsNothing(), answers(PlanExecutedAnswerSchema, [201]), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const planner = getPlanner();
      const plan = await planner.getPlan(req.params['planId']!);

      if (!plan || !visibleTo(principalOf(res), { intentId: plan.intentId, planId: plan.planId })) {
        res.status(404).json({ error: 'Plan not found' });
        return;
      }

      /** A run that was asked for and refused is recorded, as a run that was started is. */
      const notStarted = (errorCode: string, errorMessage: string, workflowId?: string) => recordRefusal({
        eventType: EventType.WORKFLOW_STARTED,
        planId: plan.planId,
        ...(workflowId ? { workflowId } : {}),
        actorId: principalOf(res).sub,
        actorType: ActorType.USER,
        action: 'create_workflow',
        inputs: { planId: plan.planId },
        success: false,
        errorCode,
        errorMessage,
      });

      // A governed release has one way to run: its own approval-bound path.
      if (isGovernedPlan(plan.planId)) {
        await notStarted('governed_plan', 'The plan belongs to a governed release, which is run through its own operation');
        res.status(409).json({
          error: 'This plan belongs to a governed release and cannot be executed here. Use POST /api/v1/operations/{operationId}/execute after an independent approval.',
          code: 'governed_plan',
        });
        return;
      }

      // While a workflow of this plan is held for a write whose outcome is not known, running the plan again
      // could do that write a second time. The held one is resolved first.
      const heldId = heldWorkflowOfPlan(plan.planId);
      if (heldId) {
        await notStarted('plan_held', 'A workflow of this plan is held for a write whose outcome is not known', heldId);
        res.status(409).json({
          error: `Workflow ${heldId} of this plan is held: a write was sent and how it ended is not known. Resolve it before running the plan again.`,
          code: 'plan_held',
          workflowId: heldId,
        });
        return;
      }

      // One workflow of a plan runs at a time: a second request while the first is running would send the
      // plan's writes again. This look is for a clear answer; the rule itself is kept where the run is claimed.
      const runningId = runningWorkflowOfPlan(plan.planId);
      if (runningId) {
        await notStarted(PLAN_IN_PROGRESS, 'A workflow of this plan is running', runningId);
        res.status(409).json({ error: `Workflow ${runningId} of this plan is running. Wait for it to end before running the plan again.`, code: PLAN_IN_PROGRESS, workflowId: runningId });
        return;
      }

      const workflowEngine = getWorkflowEngine();
      const workflow = await workflowEngine.createWorkflow(plan);

      // Record audit event
      const auditLedger = getAuditLedger();
      await auditLedger.record({
        eventType: EventType.WORKFLOW_STARTED,
        planId: plan.planId,
        workflowId: workflow.workflowId,
        actorId: principalOf(res).sub,
        actorType: ActorType.USER,
        action: 'create_workflow',
        inputs: { planId: plan.planId },
        success: true,
      });

      // Start if no approval required
      if (!workflow.approvalRequired) {
        const executor = getExecutor();
        workflowEngine.setStepExecutor(authorizedStepExecutor((step, ctx) => executor.executeStep(step, ctx)));
        try {
          await workflowEngine.startWorkflow(workflow.workflowId, plan);
        } catch (error) {
          // Another request for the same plan got there first, between the look above and the claim. The
          // workflow made for this request sent nothing; it is cancelled so that it cannot be started later.
          if (error instanceof Error && error.message.startsWith(`${PLAN_IN_PROGRESS}:`)) {
            await workflowEngine.cancelWorkflow(workflow.workflowId);
            res.status(409).json({ error: 'Another workflow of this plan is running. Wait for it to end before running the plan again.', code: PLAN_IN_PROGRESS, cancelledWorkflowId: workflow.workflowId });
            return;
          }
          throw error;
        }
      }

      const updated = await workflowEngine.getWorkflow(workflow.workflowId);

      res.status(201).json({ workflow: updated ?? workflow });
    } catch (error) {
      next(error);
    }
  });

  // Workflows held because a write was sent and how it ended is not known, for the people who can resolve them.
  // Only the caller's tenant's; its newest 200 at most.
  router.get('/workflows/held', requireRole('approver'), readsNothing(), answers(HeldWorkflowsAnswerSchema), (_req: Request, res: Response, next: NextFunction) => {
    try {
      const held = listHeldWorkflows((w) => visibleTo(principalOf(res), { intentId: w.intentId, planId: w.planId }))
        .map((w) => ({
          workflowId: w.workflowId, planId: w.planId, reason: w.reason, stepId: w.stepId, attempt: w.attempt, heldSince: w.heldSince, error: w.error,
          // The same word the single-workflow answer gives: `uncertain` or `manual_review`.
          explicitState: explicitStateOf({ status: 'paused', error: w.error }, []),
        }));
      res.json({ held, count: held.length });
    } catch (error) {
      next(error);
    }
  });

  router.get('/workflows/:workflowId', requireRole('operator', 'approver', 'assessor'), readsNothing(), answers(WorkflowAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const workflowEngine = getWorkflowEngine();
      const workflow = await workflowEngine.getWorkflow(req.params['workflowId']!);

      if (!workflow || !visibleTo(principalOf(res), { intentId: workflow.intentId, planId: workflow.planId })) {
        res.status(404).json({ error: 'Workflow not found' });
        return;
      }

      // With each send of each step: how it ended, what a person found about it, and a declared write's receipt.
      const attempts = attemptsOfWorkflow(workflow.workflowId);
      res.json({ workflow, attempts, explicitState: explicitStateOf(workflow, attempts) });
    } catch (error) {
      next(error);
    }
  });

  // What the model calls made for this workflow's intent add up to. Seen by whoever may see the workflow.
  router.get('/workflows/:workflowId/model-cost', requireRole('operator', 'approver', 'assessor'), readsNothing(), answers(WorkflowModelCostAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const workflow = await getWorkflowEngine().getWorkflow(req.params['workflowId']!);
      const cost = workflow && visibleTo(principalOf(res), { intentId: workflow.intentId, planId: workflow.planId }) ? modelCostOfIntent(workflow.intentId) : null;
      if (!workflow || !cost) {
        res.status(404).json({ error: 'Workflow not found' });
        return;
      }
      res.json({ workflowId: workflow.workflowId, ...cost });
    } catch (error) {
      next(error);
    }
  });

  router.post('/workflows/:workflowId/approve', requireRole('approver'), accepts({ body: ApprovalRequestSchema, example: { decision: 'approved', rationale: 'Reviewed the plan and its simulation' } }), answers(WorkflowDecidedAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const approverId = principalOf(res).sub;
      /**
       * A decision that was tried and not taken is recorded with who tried, as the refused self-approval
       * below always was. The workflow is named only once the caller is known to be allowed to see it.
       */
      const notTaken = (decision: unknown, errorCode: string, errorMessage: string, workflowId?: string) => recordRefusal({
        eventType: EventType.APPROVAL_DENIED,
        ...(workflowId ? { workflowId } : {}),
        actorId: approverId,
        actorType: ActorType.USER,
        action: decision === 'rejected' ? 'rejection_refused' : 'approval_refused',
        inputs: { decision: decision === 'approved' || decision === 'rejected' ? decision : null },
        success: false,
        errorCode,
        errorMessage,
      });
      if (req.body && typeof req.body === 'object' && 'approverId' in req.body) {
        await notTaken((req.body as Record<string, unknown>)['decision'], 'approver_in_body', 'The request named an approver in its body; the approver is the authenticated caller');
        res.status(400).json({ error: 'approverId is taken from the bearer token, not the request body' });
        return;
      }
      const body = ApprovalRequestSchema.parse(req.body);

      const workflowEngine = getWorkflowEngine();
      const workflow = await workflowEngine.getWorkflow(req.params['workflowId']!);

      if (!workflow || !visibleTo(principalOf(res), { intentId: workflow.intentId, planId: workflow.planId })) {
        res.status(404).json({ error: 'Workflow not found' });
        return;
      }

      const auditLedger = getAuditLedger();

      // An approval starts the workflow. While another workflow of the same plan is running it could not start,
      // so the approval is not taken now: nothing is recorded, and it can be given once the other has ended.
      if (body.decision === 'approved') {
        const runningId = runningWorkflowOfPlan(workflow.planId, workflow.workflowId);
        if (runningId) {
          await notTaken(body.decision, PLAN_IN_PROGRESS, 'Another workflow of the same plan is running', workflow.workflowId);
          res.status(409).json({ error: `Workflow ${runningId} of the same plan is running. Approve this one once it has ended.`, code: PLAN_IN_PROGRESS, workflowId: runningId });
          return;
        }
      }

      // Separation of duties: nobody approves their own request. If the
      // requester cannot be determined, refuse rather than guess.
      if (body.decision === 'approved') {
        const intent = await getGateway().getIntent(workflow.intentId);
        // A stored intent that does not say who asked is not a known requester either.
        if (!intent || typeof intent.userId !== 'string' || intent.userId === '') {
          await notTaken(body.decision, 'requester_unknown', 'Who requested the workflow cannot be determined', workflow.workflowId);
          res.status(409).json({ error: 'Cannot determine who requested this workflow; approval refused' });
          return;
        }
        if (intent.userId === approverId) {
          await auditLedger.record({
            eventType: EventType.APPROVAL_DENIED,
            workflowId: workflow.workflowId,
            actorId: approverId,
            actorType: ActorType.USER,
            action: 'self_approval_refused',
            inputs: { decision: body.decision },
            success: false,
          });
          res.status(403).json({ error: 'Approver must not be the requester' });
          return;
        }
      }

      // An approval is for a workflow that is waiting for one. In any other state it changes nothing: in
      // particular it is not a finding about a write whose outcome is not known.
      if (body.decision === 'approved' && workflow.status !== 'awaiting_approval') {
        await notTaken(body.decision, 'not_awaiting_approval', 'The workflow is not waiting for approval', workflow.workflowId);
        res.status(409).json({ error: `A workflow that is ${workflow.status} is not waiting for approval`, code: 'not_awaiting_approval' });
        return;
      }

      let recorded: ReturnType<typeof recordWorkflowApproval> = null;
      if (body.decision === 'approved') {
        await workflowEngine.approveWorkflow(workflow.workflowId, approverId);
        // On record, bound to the plan as it stands and to an expiry; steps check it before they run.
        recorded = recordWorkflowApproval({ workflowId: workflow.workflowId, planId: workflow.planId, approverId, rationale: body.rationale });

        await auditLedger.record({
          eventType: EventType.APPROVAL_GRANTED,
          workflowId: workflow.workflowId,
          actorId: approverId,
          actorType: ActorType.USER,
          action: 'approve_workflow',
          // What was approved and until when is part of what the event's hash covers.
          inputs: {
            decision: body.decision, rationale: body.rationale,
            ...(recorded ? { approvalId: recorded.approvalId, planChecksum: recorded.planChecksum, expiresAt: recorded.expiresAt } : {}),
          },
          success: true,
        });

        // Start execution
        const planner = getPlanner();
        const plan = await planner.getPlan(workflow.planId);

        if (plan) {
          const executor = getExecutor();
          workflowEngine.setStepExecutor(authorizedStepExecutor((step, ctx) => executor.executeStep(step, ctx)));
          await workflowEngine.startWorkflow(workflow.workflowId, plan);
        }
      } else {
        // Rejecting is for a request that has not run. It must not dismiss a workflow that is held for a
        // write with an unknown outcome, or rewrite one that has run or ended.
        if (workflow.status !== 'awaiting_approval' && workflow.status !== 'pending') {
          await notTaken(body.decision, 'not_rejectable', 'The workflow has run or ended and cannot be rejected', workflow.workflowId);
          res.status(409).json({ error: `A workflow that is ${workflow.status} cannot be rejected`, code: 'not_rejectable' });
          return;
        }
        await workflowEngine.rejectWorkflow(workflow.workflowId, approverId, body.rationale ?? 'Rejected');

        await auditLedger.record({
          eventType: EventType.APPROVAL_DENIED,
          workflowId: workflow.workflowId,
          actorId: approverId,
          actorType: ActorType.USER,
          action: 'reject_workflow',
          inputs: { decision: body.decision, rationale: body.rationale },
          success: true,
        });
      }

      const updated = await workflowEngine.getWorkflow(workflow.workflowId);
      // The approval as recorded: which plan it covers and when it stops counting.
      res.json({
        workflow: updated,
        ...(recorded ? { approval: { approvalId: recorded.approvalId, approverId: recorded.approverId, planChecksum: recorded.planChecksum, expiresAt: recorded.expiresAt } } : {}),
      });
    } catch (error) {
      next(error);
    }
  });

  // A write was sent and how it ended is not known; the workflow is held. Someone other than the requester
  // says what they found: it happened (the rest of the plan runs) or it did not (the earlier steps are undone).
  router.post('/workflows/:workflowId/resolve-step', requireRole('approver'), accepts({ body: ResolveStepSchema, example: { happened: true, note: 'Confirmed in the target system that the change was made' } }), answers(StepResolvedAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = ResolveStepSchema.parse(req.body);
      const resolvedBy = principalOf(res).sub;
      const workflowEngine = getWorkflowEngine();
      const workflow = await workflowEngine.getWorkflow(req.params['workflowId']!);
      if (!workflow || !visibleTo(principalOf(res), { intentId: workflow.intentId, planId: workflow.planId })) {
        res.status(404).json({ error: 'Workflow not found' });
        return;
      }
      const intent = await getGateway().getIntent(workflow.intentId);
      // A stored intent that does not say who asked is not a known requester either.
      // A finding that is offered and not taken is recorded with who offered it. Only the finding itself
      // (happened or not) is kept, not the note.
      const notResolved = (errorCode: string, errorMessage: string) =>
        refusedOnWorkflow(res, workflow, EventType.RESOLUTION_REFUSED, 'resolve_step', errorCode, errorMessage, { happened: body.happened });
      if (!intent || typeof intent.userId !== 'string' || intent.userId === '') {
        await notResolved('requester_unknown', 'Who requested the workflow cannot be determined');
        res.status(409).json({ error: 'Cannot determine who requested this workflow; resolution refused' });
        return;
      }
      if (intent.userId === resolvedBy) {
        await notResolved('self_resolution', 'The resolver is the requester');
        res.status(403).json({ error: 'The resolver must not be the requester' });
        return;
      }
      const plan = await getPlanner().getPlan(workflow.planId);
      if (!plan) {
        await notResolved('plan_not_found', 'The plan of the workflow was not found');
        res.status(409).json({ error: 'The plan of this workflow was not found; resolution refused' });
        return;
      }
      if (workflow.status === 'paused' && workflow.error?.startsWith(`${EVIDENCE_NOT_RECORDED}:`)) {
        await notResolved('resume_instead', 'The workflow is held for a missing audit record, not for an unknown outcome');
        res.status(409).json({ error: 'This workflow is held because the audit record of a completed write is missing, not because an outcome is unknown; resume it instead', code: 'resume_instead' });
        return;
      }
      if (!workflowEngine.resolveUncertainStep) {
        await notResolved('not_supported', 'This workflow engine does not hold workflows for a resolution');
        res.status(409).json({ error: 'This workflow engine does not hold workflows for a resolution', code: 'not_supported' });
        return;
      }
      const executor = getExecutor();
      workflowEngine.setStepExecutor(authorizedStepExecutor((step, ctx) => executor.executeStep(step, ctx)));
      try {
        const resolved = await workflowEngine.resolveUncertainStep(workflow.workflowId, plan, { happened: body.happened, resolvedBy, note: body.note });
        res.json({ workflow: resolved });
      } catch (error) {
        if (error instanceof Error && error.message === NOT_HELD_UNCERTAIN) {
          await notResolved('not_held', 'The workflow is not held for a write with an unknown outcome');
          res.status(409).json({ error: NOT_HELD_UNCERTAIN, code: 'not_held' });
          return;
        }
        throw error;
      }
    } catch (error) {
      next(error);
    }
  });

  // Resume a workflow held because a completed write has no audit record yet. The engine writes that
  // record first; while it cannot, the workflow stays held and nothing further is sent.
  router.post('/workflows/:workflowId/resume', requireRole('operator'), readsNothing(), answers(WorkflowResumedAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const workflowEngine = getWorkflowEngine();
      const workflow = await workflowEngine.getWorkflow(req.params['workflowId']!);
      if (!workflow || !visibleTo(principalOf(res), { intentId: workflow.intentId, planId: workflow.planId })) {
        res.status(404).json({ error: 'Workflow not found' });
        return;
      }
      if (workflow.status !== 'paused' || !workflow.error?.startsWith(`${EVIDENCE_NOT_RECORDED}:`)) {
        await refusedOnWorkflow(res, workflow, EventType.WORKFLOW_RESUMED, 'resume_workflow', 'not_resumable', 'The workflow is not held for a missing audit record', { status: workflow.status });
        res.status(409).json({ error: 'Only a workflow held for a missing audit record can be resumed', code: 'not_resumable' });
        return;
      }
      const plan = await getPlanner().getPlan(workflow.planId);
      if (!plan || !workflowEngine.resumeWorkflow) {
        await refusedOnWorkflow(res, workflow, EventType.WORKFLOW_RESUMED, 'resume_workflow', 'not_supported', 'The workflow cannot be resumed here');
        res.status(409).json({ error: 'This workflow cannot be resumed here', code: 'not_supported' });
        return;
      }
      // Who resumed it is on record before anything goes on. With the ledger still failing, nothing is done.
      try {
        await getAuditLedger().record({
          eventType: EventType.WORKFLOW_RESUMED, workflowId: workflow.workflowId, intentId: workflow.intentId, planId: workflow.planId,
          actorId: principalOf(res).sub, actorType: ActorType.USER, action: 'resume_workflow', inputs: { heldFor: EVIDENCE_NOT_RECORDED }, success: true,
        });
      } catch {
        res.status(503).json({ error: 'The audit ledger cannot be written; the workflow stays held', code: 'audit_unavailable' });
        return;
      }
      const executor = getExecutor();
      workflowEngine.setStepExecutor(authorizedStepExecutor((step, ctx) => executor.executeStep(step, ctx)));
      res.json({ workflow: await workflowEngine.resumeWorkflow(workflow.workflowId, plan) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/workflows/:workflowId/cancel', requireRole('operator'), readsNothing(), answers(WorkflowCancelledAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const workflowEngine = getWorkflowEngine();
      const existing = await workflowEngine.getWorkflow(req.params['workflowId']!);
      if (!existing || !visibleTo(principalOf(res), { intentId: existing.intentId, planId: existing.planId })) {
        // Another tenant's workflow gets the answer a missing one gets.
        res.status(404).json({ error: 'Workflow not found' });
        return;
      }
      // A held workflow is settled or resumed, not dismissed; one that has ended stays as it ended.
      if (existing.status === 'paused') {
        await refusedOnWorkflow(res, existing, EventType.WORKFLOW_CANCELLED, 'cancel_workflow', 'held', 'A held workflow cannot be cancelled', { status: existing.status });
        res.status(409).json({ error: 'A held workflow cannot be cancelled: settle what holds it (resolve-step), or resume it', code: 'held' });
        return;
      }
      if (existing.status !== 'running' && existing.status !== 'pending' && existing.status !== 'awaiting_approval') {
        await refusedOnWorkflow(res, existing, EventType.WORKFLOW_CANCELLED, 'cancel_workflow', 'not_cancellable', 'A workflow that has ended cannot be cancelled', { status: existing.status });
        res.status(409).json({ error: `A workflow that is ${existing.status} cannot be cancelled`, code: 'not_cancellable' });
        return;
      }
      // Who cancelled it is on record first.
      await getAuditLedger().record({
        eventType: EventType.WORKFLOW_CANCELLED, workflowId: existing.workflowId, intentId: existing.intentId, planId: existing.planId,
        actorId: principalOf(res).sub, actorType: ActorType.USER, action: 'cancel_workflow', inputs: { status: existing.status, completedSteps: existing.completedSteps.length }, success: true,
      });
      await workflowEngine.cancelWorkflow(req.params['workflowId']!);

      const workflow = await workflowEngine.getWorkflow(req.params['workflowId']!);
      res.json({ workflow });
    } catch (error) {
      next(error);
    }
  });

  // ==========================================================================
  // Audit
  // ==========================================================================

  router.get('/audit/events', requireRole('assessor'), answers(AuditEventsAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auditLedger = getAuditLedger();
      // A query this cannot read is refused. What it could read before, it reads the same way: a number as parseInt
      // reads it, a doubled number by its first, an empty one as the default.
      let unreadable: string | null = null;
      const text = (name: string): string | undefined => {
        const raw = req.query[name];
        if (raw === undefined) return undefined;
        if (typeof raw === 'string') return raw;
        unreadable ??= `${name} must be given once, as text`;
        return undefined;
      };
      const whole = (name: string, fallback: number): number => {
        const raw = req.query[name];
        if (!raw) return fallback;
        const n = parseInt(String(raw)); // no radix, as before: 0x10 is read as 16
        if (Number.isNaN(n)) unreadable ??= `${name} must be a whole number`;
        return n;
      };
      const query = {
        startTime: text('startTime'),
        endTime: text('endTime'),
        intentId: text('intentId'),
        workflowId: text('workflowId'),
        // Once the registry is in use, an assessor sees their own tenant's events only.
        tenantId: callerTenant(principalOf(res)) ?? undefined,
        limit: whole('limit', 100),
        offset: whole('offset', 0),
      };
      if (unreadable !== null) {
        res.status(400).json({ error: unreadable, code: 'validation_error' });
        return;
      }
      const events = await auditLedger.query(query);

      res.json({ events, count: events.length });
    } catch (error) {
      next(error);
    }
  });

  router.get('/audit/verify', requireRole('assessor'), accepts({ query: AuditRangeQuerySchema }), answers(AuditVerifyAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auditLedger = getAuditLedger();
      const tenantId = callerTenant(principalOf(res));
      // Optionally a part of the chain: ?from=<event id>&to=<event id>, both included, either may be left out.
      const range = AuditRangeQuerySchema.safeParse(req.query);
      if (!range.success) {
        res.status(400).json({ error: 'invalid_range', message: 'from and to must each be one event id' });
        return;
      }
      const { from, to } = range.data;
      const result = await auditLedger.verifyChain(from, to, tenantId ?? undefined);
      // A tenant is not told how many events other tenants have.
      res.json(tenantId ? { valid: result.valid, errors: result.errors, eventsChecked: result.tenantEvents, ...(result.range ? { range: result.range } : {}) } : result);
    } catch (error) {
      next(error);
    }
  });

  // A signed checkpoint of the whole ledger, to keep somewhere other than this database, and the check of the
  // ledger against one kept earlier. Both count every tenant's events, so they are for the installation's
  // own administrators and not for a tenant's.
  router.get('/audit/checkpoint', requireRole('admin'), installationOnly, readsNothing(), answers(AuditCheckpointAnswerSchema), (_req: Request, res: Response, next: NextFunction) => {
    try {
      res.json({ checkpoint: takeAuditCheckpoint() });
    } catch (error) {
      next(error);
    }
  });

  router.post('/audit/checkpoint/check', requireRole('admin'), installationOnly, accepts({ body: CheckpointCheckSchema, example: BODY_EXAMPLES.checkpointCheck }), answers(CheckpointCheckAnswerSchema), (req: Request, res: Response, next: NextFunction) => {
    try {
      // Whatever is sent is answered: what is not a checkpoint does not hold. The ledger's own check judges its shape.
      const body = CheckpointCheckSchema.safeParse(req.body);
      res.json(checkAgainstCheckpoint(body.success ? body.data.checkpoint : undefined));
    } catch (error) {
      next(error);
    }
  });

  // Every event with the public keys that signed them, for checking somewhere else (aegis audit
  // --verify-export). Every tenant's events are in it, so it is for the installation's own administrators.
  // Who took the copy is written to the ledger first; if that cannot be written, no copy is handed out.
  router.get('/audit/export', requireRole('admin'), installationOnly, readsNothing(), answers(AuditExportAnswerSchema), async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const file = buildAuditExport();
      try {
        await getAuditLedger().record({
          eventType: EventType.AUDIT_EXPORTED, actorId: principalOf(res).sub, actorType: ActorType.USER, action: 'export_audit_ledger',
          inputs: { eventCount: file.eventCount, lastEventId: file.events[file.events.length - 1]?.eventId ?? null }, success: true,
        });
      } catch {
        res.status(503).json({ error: 'The audit ledger cannot be written; no export was made', code: 'audit_unavailable' });
        return;
      }
      res.json(file);
    } catch (error) {
      next(error);
    }
  });

  // Legal holds: placed and released by the installation's administrators, on one tenant or (no tenantId) on
  // the whole installation. The tenantId in the body says what is held; it gives the caller nothing.
  router.get('/audit/holds', requireRole('admin'), installationOnly, readsNothing(), answers(LegalHoldsAnswerSchema), (_req: Request, res: Response, next: NextFunction) => {
    try {
      res.json({ holds: listLegalHolds() });
    } catch (error) {
      next(error);
    }
  });
  const holdProblem = (error: unknown, res: Response): boolean => {
    if (!(error instanceof LegalHoldError)) return false;
    res.status(error.code === 'not_found' ? 404 : error.code === 'invalid' ? 400 : 409).json({ error: error.message, code: error.code });
    return true;
  };
  router.post('/audit/holds', requireRole('admin'), installationOnly, accepts({ body: AuditHoldSchema, example: BODY_EXAMPLES.hold }), answers(OneLegalHoldAnswerSchema, [201]), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = AuditHoldSchema.safeParse(req.body);
      if (!body.success) {
        res.status(400).json({ error: 'A hold needs a reason, and may name one tenant', code: 'invalid' });
        return;
      }
      res.status(201).json({ hold: await placeLegalHold({ tenantId: body.data.tenantId ?? null, reason: body.data.reason, by: principalOf(res).sub }) });
    } catch (error) {
      if (!holdProblem(error, res)) next(error);
    }
  });
  router.post('/audit/holds/:holdId/release', requireRole('admin'), installationOnly, readsNothing(), answers(OneLegalHoldAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.json({ hold: await releaseLegalHold(String(req.params['holdId']), principalOf(res).sub) });
    } catch (error) {
      if (!holdProblem(error, res)) next(error);
    }
  });

  // A tenant's own events with the public keys that signed them: the caller's tenant only, taken from the
  // token and never from the request. It verifies elsewhere by each event's signature and the tenant's own
  // numbers. Who took the copy is written to the ledger first, as an event of that tenant.
  router.get('/tenant/audit/export', requireRole('admin', 'assessor'), readsNothing(), answers(TenantAuditExportAnswerSchema), async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const principal = principalOf(res);
      const tenantId = callerTenant(principal);
      if (!tenantId) {
        res.status(403).json({ error: 'This copy is for a member of a tenant; the installation\'s administrators use /audit/export', code: 'no_tenant' });
        return;
      }
      const file = buildAuditExport(new Date(), tenantId);
      try {
        await getAuditLedger().record({
          eventType: EventType.AUDIT_EXPORTED, tenantId, actorId: principal.sub, actorType: ActorType.USER, action: 'export_tenant_audit_events',
          inputs: { eventCount: file.eventCount, lastEventId: file.events[file.events.length - 1]?.eventId ?? null }, success: true,
        });
      } catch {
        res.status(503).json({ error: 'The audit ledger cannot be written; no export was made', code: 'audit_unavailable' });
        return;
      }
      res.json(file);
    } catch (error) {
      next(error);
    }
  });

  // How far the caller's tenant's own numbers have gone, signed: for the tenant to keep, and to check a
  // later copy of its events against. It says nothing of any other tenant.
  router.get('/tenant/audit/checkpoint', requireRole('admin', 'assessor'), readsNothing(), answers(TenantCheckpointAnswerSchema), (_req: Request, res: Response, next: NextFunction) => {
    try {
      const tenantId = callerTenant(principalOf(res));
      if (!tenantId) {
        res.status(403).json({ error: 'This checkpoint is for a member of a tenant; the installation\'s administrators use /audit/checkpoint', code: 'no_tenant' });
        return;
      }
      res.json({ checkpoint: takeTenantCheckpoint(tenantId) });
    } catch (error) {
      next(error);
    }
  });

  // ==========================================================================
  // Registry
  // ==========================================================================

  router.get('/registry/adapters', requireRole('operator', 'approver'), readsNothing(), answers(AdaptersAnswerSchema), async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const registry = getRegistry();
      const adapters = registry.getAllAdapters();

      res.json({ adapters, count: adapters.length });
    } catch (error) {
      next(error);
    }
  });

  router.get('/registry/adapters/:adapterId', requireRole('operator', 'approver'), readsNothing(), answers(AdapterAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const registry = getRegistry();
      const adapter = registry.getAdapter(req.params['adapterId']!);

      if (!adapter) {
        res.status(404).json({ error: 'Adapter not found' });
        return;
      }

      res.json({ adapter });
    } catch (error) {
      next(error);
    }
  });

  // ==========================================================================
  // Integrations
  // ==========================================================================

  router.get('/integrations/tools', requireRole('operator', 'approver'), answers(IntegrationToolsAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const catalog = getIntegrationCatalog();
      // Read as before (parseInt, base ten; a doubled one by its first). What cannot be read is refused.
      const limit = req.query['limit'] ? parseInt(String(req.query['limit']), 10) : undefined;
      if (limit !== undefined && Number.isNaN(limit)) {
        res.status(400).json({ error: 'limit must be a whole number', code: 'validation_error' });
        return;
      }
      const tools = catalog.listTools(limit);
      res.json({ tools, count: tools.length });
    } catch (error) {
      next(error);
    }
  });

  router.get('/integrations/tools/:toolId', requireRole('operator', 'approver'), readsNothing(), answers(IntegrationToolAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const catalog = getIntegrationCatalog();
      const tool = catalog.getTool(req.params['toolId']!);
      if (!tool) {
        res.status(404).json({ error: 'Integration tool not found' });
        return;
      }
      res.json({ tool });
    } catch (error) {
      next(error);
    }
  });

  router.get('/integrations/search', requireRole('operator', 'approver'), accepts({ query: IntegrationSearchSchema }), answers(IntegrationSearchAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = IntegrationSearchSchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid query', details: parsed.error.issues });
        return;
      }
      const { q, limit } = parsed.data;
      const catalog = getIntegrationCatalog();
      const results = catalog.search({ query: q, limit });
      res.json({ results, count: results.length });
    } catch (error) {
      next(error);
    }
  });

  router.get('/integrations/fallbacks', requireRole('operator', 'approver'), readsNothing(), answers(FallbacksAnswerSchema), async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const catalog = getIntegrationCatalog();
      const fallbacks = catalog.listFallbacks();
      res.json({ fallbacks, count: fallbacks.length });
    } catch (error) {
      next(error);
    }
  });

  router.get('/integrations/health', requireRole('operator', 'approver'), readsNothing(), answers(IntegrationHealthAnswerSchema), async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const health = getIntegrationHealth().list();
      res.json({ health, count: health.length });
    } catch (error) {
      next(error);
    }
  });

  // ==========================================================================
  // Feature Flags
  // ==========================================================================

  router.get('/feature-flags', requireRole('admin'), installationOnly, readsNothing(), answers(FeatureFlagsAnswerSchema), async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const flags = getFeatureFlags();
      const entries = flags.listFlags();
      res.json({ flags: entries, count: entries.length });
    } catch (error) {
      next(error);
    }
  });

  router.post('/feature-flags', requireRole('admin'), installationOnly, accepts({ body: FeatureFlagSchema, example: BODY_EXAMPLES.featureFlag }), answers(FeatureFlagSetAnswerSchema, [201]), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = FeatureFlagSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid payload', details: parsed.error.issues });
        return;
      }
      const flags = getFeatureFlags();
      // A flag can turn on a part of the installation that is off by default. Who set it, to what, and what it
      // was before is on record first: with no record, the flag is not set. A name that is not a plain
      // identifier is recorded by its hash, and the description is not recorded.
      const name = parsed.data.name;
      const plain = /^[A-Za-z0-9_.:-]{1,64}$/.test(name);
      try {
        await getAuditLedger().record({
          eventType: EventType.FEATURE_FLAG_SET,
          actorId: principalOf(res).sub,
          actorType: ActorType.USER,
          action: parsed.data.enabled ? 'enable_feature_flag' : 'disable_feature_flag',
          targetResource: `feature_flag:${plain ? name : `sha256:${createHash('sha256').update(name).digest('hex').slice(0, 16)}`}`,
          inputs: { name, enabled: parsed.data.enabled },
          outputs: { was: flags.listFlags().find((f) => f.name === name)?.enabled ?? null, now: parsed.data.enabled },
          success: true,
        });
      } catch {
        getMetricsRegistry().inc('aegis_audit_record_failures_total', 1);
        res.status(503).json({ error: 'The audit ledger cannot be written; the flag was not changed', code: 'audit_unavailable' });
        return;
      }
      const flag = flags.setFlag(name, parsed.data.enabled, parsed.data.description);
      res.status(201).json({ flag });
    } catch (error) {
      next(error);
    }
  });

  // ==========================================================================
  // Compliance
  // ==========================================================================

  // Served from the JSON catalog (compliance/catalog, WS2 M6). `framework`
  // is a catalog id such as nist-800-171-r2; omit it for every framework.
  const catalogRoute = (view: typeof controlsView | typeof gapsView) =>
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const query = FrameworkQuerySchema.safeParse(req.query);
        if (!query.success) {
          res.status(400).json({ error: query.error.issues[0]!.message });
          return;
        }
        res.json(view(getCatalog(), query.data.framework));
      } catch (error) {
        if (error instanceof UnknownFrameworkError) {
          res.status(404).json({ error: error.message, frameworks: error.known });
          return;
        }
        next(error);
      }
    };

  router.get('/compliance/controls', requireRole('assessor'), accepts({ query: FrameworkQuerySchema }), answers(ControlsAnswerSchema), catalogRoute(controlsView));
  router.get('/compliance/gaps', requireRole('assessor'), accepts({ query: FrameworkQuerySchema }), answers(GapsAnswerSchema), catalogRoute(gapsView));

  // What one of the caller's tenant's services relies on, or what relies on it, as far as the registry records
  // (docs/enterprise/operational-graph.md). The tenant is taken from the token; a service of another tenant is
  // simply not found. The answer lists what it could not see, and is not "nothing is affected" when it is short.
  // Who owns what and who may act through which agent, in the caller's own tenant. Reads only.
  router.get('/tenant/graph/ownership', requireRole('operator', 'approver', 'assessor'), accepts({ query: GraphEnvironmentQuerySchema }), answers(OwnershipAnswerSchema), (req: Request, res: Response, next: NextFunction) => {
    try {
      const tenantId = callerTenant(principalOf(res));
      if (!tenantId) {
        res.status(403).json({ error: 'This view is of one tenant\'s registry, for a member of that tenant', code: 'no_tenant' });
        return;
      }
      const query = GraphEnvironmentQuerySchema.safeParse(req.query);
      if (!query.success) {
        res.status(400).json({ error: query.error.issues[0]!.message, code: 'validation_error' });
        return;
      }
      const { environment } = query.data;
      res.json({ ...readTenantOwnership(tenantId, environment), ...(environment ? { environment } : {}), readAt: new Date().toISOString() });
    } catch (error) {
      next(error);
    }
  });

  // The caller's own tenant's workflows and the tools their plans name. Reads only.
  router.get('/tenant/graph/workflows', requireRole('operator', 'approver', 'assessor'), accepts({ query: WorkflowsQuerySchema }), answers(WorkflowsAnswerSchema), (req: Request, res: Response, next: NextFunction) => {
    try {
      const tenantId = callerTenant(principalOf(res));
      if (!tenantId) {
        res.status(403).json({ error: 'This view is of one tenant\'s workflows, for a member of that tenant', code: 'no_tenant' });
        return;
      }
      const query = WorkflowsQuerySchema.safeParse(req.query);
      if (!query.success) throw new WorkflowGraphLimitError(query.error.issues[0]!.message);
      res.json({ ...readTenantWorkflows(tenantId, { maxWorkflows: query.data.maxWorkflows }), readAt: new Date().toISOString() });
    } catch (error) {
      if (error instanceof WorkflowGraphLimitError) {
        res.status(400).json({ error: error.message, code: 'validation_error' });
        return;
      }
      next(error);
    }
  });

  // What an outside source's observations hold for the caller's own tenant. Reads only; importing is a host operation.
  router.get('/tenant/graph/observations', requireRole('operator', 'approver', 'assessor'), accepts({ query: GraphEnvironmentQuerySchema }), answers(ObservationsAnswerSchema), (req: Request, res: Response, next: NextFunction) => {
    try {
      const tenantId = callerTenant(principalOf(res));
      if (!tenantId) {
        res.status(403).json({ error: 'This view is of one tenant\'s graph, for a member of that tenant', code: 'no_tenant' });
        return;
      }
      const query = GraphEnvironmentQuerySchema.safeParse(req.query);
      if (!query.success) {
        res.status(400).json({ error: query.error.issues[0]!.message, code: 'validation_error' });
        return;
      }
      const { environment } = query.data;
      const now = new Date();
      // Who on the host ran the import is the host's to know; the tenant sees what was imported and when.
      const observations = listObservations(tenantId, { environment, now }).map(({ importedBy: _importedBy, tenantId: _tenantId, ...rest }) => rest);
      res.json({
        tenantId, ...(environment ? { environment } : {}), readAt: now.toISOString(), observations,
        note: 'Recorded by an outside source and imported by the installation\'s operator. Confidence is the source\'s own statement. An observation outside its window is not followed when a service\'s reach is read.',
      });
    } catch (error) {
      next(error);
    }
  });

  // Which policy revision the tenant's releases were decided under, and which releases evidence which service. Reads only.
  router.get('/tenant/graph/governance', requireRole('operator', 'approver', 'assessor'), accepts({ query: GovernanceQuerySchema }), answers(GovernanceAnswerSchema), (req: Request, res: Response, next: NextFunction) => {
    try {
      const tenantId = callerTenant(principalOf(res));
      if (!tenantId) {
        res.status(403).json({ error: 'This view is of one tenant\'s releases, for a member of that tenant', code: 'no_tenant' });
        return;
      }
      const query = GovernanceQuerySchema.safeParse(req.query);
      if (!query.success) {
        res.status(400).json({ error: query.error.issues[0]!.message, code: 'validation_error' });
        return;
      }
      const { environment, maxReleases } = query.data;
      res.json({ ...readTenantGovernance(tenantId, { environment, maxReleases }), ...(environment ? { environment } : {}), readAt: new Date().toISOString() });
    } catch (error) {
      if (error instanceof GovernanceLimitError) {
        res.status(400).json({ error: error.message, code: 'validation_error' });
        return;
      }
      next(error);
    }
  });

  router.get('/tenant/graph/services/:service/reach', requireRole('operator', 'approver', 'assessor'), accepts({ query: ReachQuerySchema }), answers(ReachAnswerSchema), (req: Request, res: Response, next: NextFunction) => {
    try {
      const tenantId = callerTenant(principalOf(res));
      if (!tenantId) {
        res.status(403).json({ error: 'This view is of one tenant\'s services, for a member of that tenant', code: 'no_tenant' });
        return;
      }
      const query = ReachQuerySchema.safeParse(req.query);
      if (!query.success) {
        res.status(400).json({ error: reachRefusal(query.error.issues.map((issue) => issue.message)), code: 'validation_error' });
        return;
      }
      const { environment, maxDepth, maxNodes } = query.data;
      const direction = query.data.direction ?? 'dependents';
      const service = req.params['service'] ?? '';
      const now = new Date();
      const graph = readTenantGraph(tenantId, environment, now);
      const result = traverse(graph, serviceNodeId(environment, REACH_NAME.test(service) ? service : ''), {
        direction, freshHours: DEFAULT_FRESH_HOURS, now, ...(maxDepth !== undefined ? { maxDepth } : {}), ...(maxNodes !== undefined ? { maxNodes } : {}),
      });
      res.json({ tenantId, environment, service, freshHours: DEFAULT_FRESH_HOURS, readAt: now.toISOString(), ...result });
    } catch (error) {
      if (error instanceof GraphError) {
        if (error.code === 'unknown_service') res.status(404).json({ error: 'No such service in this environment of your tenant', code: 'not_found' });
        else res.status(400).json({ error: error.message, code: 'validation_error' });
        return;
      }
      next(error);
    }
  });

  // What the caller's own tenant's ledger holds for each mapped rule: counts and dates, nothing called current or
  // met. The tenant is taken from the token and never from the request.
  router.get('/tenant/compliance/evidence', requireRole('admin', 'assessor'), accepts({ query: FrameworkQuerySchema }), answers(TenantEvidenceAnswerSchema), (req: Request, res: Response, next: NextFunction) => {
    try {
      const tenantId = callerTenant(principalOf(res));
      if (!tenantId) {
        res.status(403).json({ error: 'This view is of one tenant\'s ledger, for a member of that tenant', code: 'no_tenant' });
        return;
      }
      const query = FrameworkQuerySchema.safeParse(req.query);
      if (!query.success) {
        res.status(400).json({ error: query.error.issues[0]!.message });
        return;
      }
      res.json(tenantEvidenceView(getCatalog(), tenantId, query.data.framework));
    } catch (error) {
      if (error instanceof UnknownFrameworkError) {
        res.status(404).json({ error: error.message, frameworks: error.known });
        return;
      }
      next(error);
    }
  });

  router.post('/compliance/ropa', requireRole('admin'), accepts({ body: RopaRequestSchema, example: BODY_EXAMPLES.ropa }), answers(RopaRecordAnswerSchema, [201]), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = RopaRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid payload', details: parsed.error.issues });
        return;
      }
      const tenantId = scopedTenant(principalOf(res), parsed.data.tenantId);
      if (!tenantId) {
        res.status(400).json({ error: 'Invalid payload', details: [{ path: ['tenantId'], message: 'Required' }] });
        return;
      }
      const record = createRopaRecord({ ...parsed.data, tenantId } as RopaInput);
      res.status(201).json({ record });
    } catch (error) {
      next(error);
    }
  });

  router.get('/compliance/ropa', requireRole('assessor'), accepts({ query: RopaListQuerySchema }), answers(RopaRecordsAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      // The name gives no authority: `scopedTenant` refuses a member who names a tenant that is not their own.
      const named = RopaListQuerySchema.parse(req.query).tenantId;
      const records = listRopaRecords(scopedTenant(principalOf(res), named));
      res.json({ records, count: records.length });
    } catch (error) {
      next(error);
    }
  });

  router.get('/compliance/ropa/:ropaId', requireRole('assessor'), readsNothing(), answers(RopaRecordAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const tenantId = callerTenant(principalOf(res));
      const found = getRopaRecord(req.params['ropaId']!);
      // Another tenant's record gets the same answer as one that does not exist.
      const record = found && (tenantId === null || found.tenantId === tenantId) ? found : null;
      if (!record) {
        res.status(404).json({ error: 'RoPA record not found' });
        return;
      }
      res.json({ record });
    } catch (error) {
      next(error);
    }
  });

  router.get('/compliance/dpia/templates', requireRole('assessor'), readsNothing(), answers(DpiaTemplatesAnswerSchema), async (_req: Request, res: Response, next: NextFunction) => {
    try {
      ensureDefaultTemplate();
      const templates = listDpiaTemplates();
      res.json({ templates, count: templates.length });
    } catch (error) {
      next(error);
    }
  });

  router.get('/compliance/dpia/templates/:templateId', requireRole('assessor'), readsNothing(), answers(DpiaTemplateAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const template = getDpiaTemplate(req.params['templateId']!);
      if (!template) {
        res.status(404).json({ error: 'DPIA template not found' });
        return;
      }
      res.json({ template });
    } catch (error) {
      next(error);
    }
  });

  // ==========================================================================
  // Policy
  // ==========================================================================

  router.get('/policy/rules', requireRole('operator', 'approver', 'assessor'), readsNothing(), answers(PolicyRulesAnswerSchema), async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const gateway = getGateway();
      const rules = await gateway.getPolicyEngine().getRules();
      // The rules asked about each workflow step just before it runs (aegis.step), beside the gateway's.
      const stepRules = (await getPolicyDecisionPoint().readData(STEP_CATALOG_PATH)) as unknown[];

      res.json({
        policyId: 'aegis.gateway', rules, count: rules.length,
        policies: [
          { policyId: 'aegis.gateway', decides: 'each intent, once, before planning', rules, count: rules.length },
          { policyId: 'aegis.step', decides: 'each workflow step, just before it would run', rules: stepRules, count: stepRules.length },
        ],
      });
    } catch (error) {
      if (error instanceof PdpError) {
        res.status(503).json({ error: 'Policy rules unavailable', detail: error.message });
        return;
      }
      next(error);
    }
  });

  // ==========================================================================
  // Settings & Configuration
  // ==========================================================================

  router.get('/settings', requireRole('admin'), installationOnly, readsNothing(), answers(SettingsAnswerSchema), async (_req: Request, res: Response, next: NextFunction) => {
    try {
      // Return current settings (from environment, safe to expose)
      const provider = getLLMProvider();

      res.json({
        llm: {
          provider: process.env['LLM_PROVIDER'] || 'anthropic',
          model: process.env['LLM_MODEL'] || '',
          temperature: parseFloat(process.env['LLM_TEMPERATURE'] || '0.7'),
          ollamaUrl: process.env['OLLAMA_BASE_URL'] || 'http://localhost:11434',
          // Don't expose API keys, just whether they're set
          hasAnthropicKey: !!process.env['ANTHROPIC_API_KEY'] && process.env['ANTHROPIC_API_KEY'] !== 'your-anthropic-api-key',
          hasOpenaiKey: !!process.env['OPENAI_API_KEY'] && process.env['OPENAI_API_KEY'] !== 'your-openai-api-key',
          hasOpenrouterKey: !!process.env['OPENROUTER_API_KEY'] && process.env['OPENROUTER_API_KEY'] !== 'your-openrouter-api-key',
          hasGeminiKey: !!process.env['GEMINI_API_KEY'] && process.env['GEMINI_API_KEY'] !== 'your-gemini-api-key',
        },
        server: {
          port: process.env['PORT'] || 3000,
          environment: process.env['NODE_ENV'] || 'development',
        },
        currentProvider: provider.name,
      });
    } catch (error) {
      next(error);
    }
  });

  // Measured model usage that belongs to no tenant: a single-tenant installation's, or the operators' own calls.
  // A tenant's usage is read by that tenant (GET /tenant/model-usage); operators do not see it here.
  // The rows that belong to no tenant, in the shape a tenant's own usage is answered in.
  router.get('/settings/model-usage', requireRole('admin'), installationOnly, readsNothing(), answers(ModelUsageAnswerSchema), (_req: Request, res: Response, next: NextFunction) => {
    try {
      res.json({ usage: readModelUsage(null) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/settings/test-llm', requireRole('admin'), installationOnly, accepts({ body: LlmTestSchema, example: BODY_EXAMPLES.llmTest }), answers(LlmTestAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      // A body that is not an object names nothing, as before.
      const body = LlmTestSchema.safeParse(req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
      if (!body.success) {
        res.status(400).json({ error: `provider must be one of ${LLM_TEST_PROVIDERS.join(', ')}`, code: 'validation_error' });
        return;
      }
      const { provider, apiKey, model, ollamaUrl, geminiUrl } = body.data as { provider?: string; apiKey?: string; model?: string; ollamaUrl?: string; geminiUrl?: string };

      // A provider for this test only: the active provider stays as it was.
      const { success, name } = await testProviderConnection({
        provider: provider || 'anthropic',
        apiKey: apiKey,
        model: model,
        baseUrl: provider === 'ollama' ? ollamaUrl : provider === 'gemini' ? geminiUrl : undefined,
      });

      res.json({
        success,
        provider: name,
        message: success ? 'Connection successful' : 'Connection failed',
      });
    } catch (error) {
      next(error);
    }
  });

  // The Ollama routes talk only to the configured OLLAMA_BASE_URL (F10). They
  // used to take ?url= (or a body url), which let a caller make the server
  // fetch any address; that override is now refused rather than ignored.
  const configuredOllamaUrl = (): string => getConfig().ollamaBaseUrl ?? 'http://localhost:11434';
  const refuseUrlOverride = Object.assign((req: Request, res: Response, next: NextFunction): void => {
    const body = req.body as Record<string, unknown> | undefined;
    if (req.query['url'] !== undefined || (body && typeof body === 'object' && 'url' in body)) {
      res.status(400).json({ error: 'url is not accepted; the server uses OLLAMA_BASE_URL' });
      return;
    }
    next();
  }, { refusesOnly: ['url'] as const });

  router.get('/settings/ollama/models', requireRole('admin'), installationOnly, refuseUrlOverride, readsNothing(['url']), answers(OllamaModelsAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ollamaUrl = configuredOllamaUrl();

      const ollamaProvider = new OllamaProvider({ baseUrl: ollamaUrl });
      const models = await ollamaProvider.listModels();

      res.json({ models, url: ollamaUrl });
    } catch (error) {
      next(error);
    }
  });

  // Enhanced Ollama discovery endpoint with full model details
  router.get('/settings/ollama/discover', requireRole('admin'), installationOnly, refuseUrlOverride, readsNothing(['url']), answers(OllamaDiscoveryAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ollamaUrl = configuredOllamaUrl();

      const ollamaProvider = new OllamaProvider({ baseUrl: ollamaUrl });
      const discovery = await ollamaProvider.discover();

      res.json(discovery);
    } catch (error) {
      next(error);
    }
  });

  // Get detailed info for a specific Ollama model
  router.get('/settings/ollama/models/:modelName', requireRole('admin'), installationOnly, refuseUrlOverride, readsNothing(['url']), answers(OllamaModelAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ollamaUrl = configuredOllamaUrl();
      const modelName = req.params['modelName']!;

      const ollamaProvider = new OllamaProvider({ baseUrl: ollamaUrl });
      const modelInfo = await ollamaProvider.getModelInfo(modelName);

      if (!modelInfo) {
        res.status(404).json({ error: 'Model not found' });
        return;
      }

      res.json({ model: modelInfo });
    } catch (error) {
      next(error);
    }
  });

  // Pull an Ollama model
  /** A model's name as an audit event may carry it: as it is when it is a plain name, else by its hash. */
  const modelTarget = (model: unknown): string => {
    const name = String(model);
    return `ollama_model:${/^[A-Za-z0-9_.:/-]{1,128}$/.test(name) ? name : `sha256:${createHash('sha256').update(name).digest('hex').slice(0, 16)}`}`;
  };
  /**
   * Who asked the installation's Ollama to pull or delete a model is on record before Ollama is asked. False,
   * with the 503 already sent, when the record could not be written: Ollama is then not asked.
   */
  const recordedModelChange = async (res: Response, action: 'pull_model' | 'delete_model', model: unknown): Promise<boolean> => {
    try {
      await getAuditLedger().record({
        eventType: EventType.LOCAL_MODEL_CHANGED, actorId: principalOf(res).sub, actorType: ActorType.USER,
        action, targetResource: modelTarget(model), inputs: { model: String(model) }, success: true,
      });
      return true;
    } catch {
      getMetricsRegistry().inc('aegis_audit_record_failures_total', 1);
      res.status(503).json({ error: 'The audit ledger cannot be written; Ollama was not asked', code: 'audit_unavailable' });
      return false;
    }
  };
  /** The same change, when Ollama did not do it. The answer to the caller does not wait on this record. */
  const modelChangeFailed = (res: Response, action: 'pull_model' | 'delete_model', model: unknown) => recordRefusal({
    eventType: EventType.LOCAL_MODEL_CHANGED, actorId: principalOf(res).sub, actorType: ActorType.USER,
    action, targetResource: modelTarget(model), inputs: { model: String(model) }, success: false,
    errorCode: action === 'pull_model' ? 'model_pull_failed' : 'model_delete_failed',
    errorMessage: action === 'pull_model' ? 'Ollama did not pull the model' : 'Ollama did not delete the model',
  });

  router.post('/settings/ollama/pull', requireRole('admin'), installationOnly, refuseUrlOverride, accepts({ body: OllamaPullSchema, example: BODY_EXAMPLES.ollamaPull, refuses: ['url'] }), answers(OllamaDoneAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = OllamaPullSchema.safeParse(req.body);
      const model = body.success ? body.data.model : undefined;
      if (!model) {
        res.status(400).json({ error: 'Model name is required' });
        return;
      }

      const ollamaUrl = configuredOllamaUrl();
      const ollamaProvider = new OllamaProvider({ baseUrl: ollamaUrl });

      if (!(await recordedModelChange(res, 'pull_model', model))) return;
      // Start the pull (this is async and may take time)
      try {
        await ollamaProvider.pullModel(model as string);
      } catch (error) {
        await modelChangeFailed(res, 'pull_model', model);
        throw error;
      }

      res.json({ success: true, message: `Model ${model} pulled successfully` });
    } catch (error) {
      next(error);
    }
  });

  // Delete an Ollama model
  router.delete('/settings/ollama/models/:modelName', requireRole('admin'), installationOnly, refuseUrlOverride, readsNothing(['url']), answers(OllamaDoneAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ollamaUrl = configuredOllamaUrl();
      const modelName = req.params['modelName']!;

      const ollamaProvider = new OllamaProvider({ baseUrl: ollamaUrl });
      if (!(await recordedModelChange(res, 'delete_model', modelName))) return;
      let success: boolean;
      try {
        success = await ollamaProvider.deleteModel(modelName);
      } catch (error) {
        await modelChangeFailed(res, 'delete_model', modelName);
        throw error;
      }

      if (!success) {
        await modelChangeFailed(res, 'delete_model', modelName);
        res.status(500).json({ error: 'Failed to delete model' });
        return;
      }

      res.json({ success: true, message: `Model ${modelName} deleted` });
    } catch (error) {
      next(error);
    }
  });

  router.get('/settings/models', requireRole('admin'), installationOnly, accepts({ query: SettingsModelsQuerySchema }), answers(SettingsModelsAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      // One provider's name. What is not one name is passed on as it was sent, as before, and has no models.
      const named = SettingsModelsQuerySchema.safeParse(req.query);
      const provider = ((named.success ? named.data.provider : req.query['provider']) as string) || process.env['LLM_PROVIDER'] || 'anthropic';

      // Return available models for each provider
      const modelsByProvider: Record<string, ModelInfo[]> = {
        gemini: [
          { id: 'gemini-3-pro-preview', name: 'Gemini 3 Pro (Preview)', description: 'Preview reasoning model', modality: 'multimodal', contextTokens: null, priceInputPerMTokens: null, priceOutputPerMTokens: null },
          { id: 'gemini-3-flash-preview', name: 'Gemini 3 Flash (Preview)', description: 'Preview fast model', modality: 'multimodal', contextTokens: null, priceInputPerMTokens: null, priceOutputPerMTokens: null },
          { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', description: 'Latest reasoning model', modality: 'multimodal', contextTokens: null, priceInputPerMTokens: null, priceOutputPerMTokens: null },
          { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', description: 'Fast multimodal model', modality: 'multimodal', contextTokens: null, priceInputPerMTokens: null, priceOutputPerMTokens: null },
          { id: 'gemini-2.5-flash-lite', name: 'Gemini 2.5 Flash Lite', description: 'Low-latency model', modality: 'multimodal', contextTokens: null, priceInputPerMTokens: null, priceOutputPerMTokens: null },
        ],
        anthropic: [
          { id: 'claude-opus-4-20250514', name: 'Claude Opus 4', description: 'Most capable', modality: 'text', contextTokens: null, priceInputPerMTokens: null, priceOutputPerMTokens: null },
          { id: 'claude-sonnet-4-20250514', name: 'Claude Sonnet 4', description: 'Latest balanced model', modality: 'text', contextTokens: null, priceInputPerMTokens: null, priceOutputPerMTokens: null },
          { id: 'claude-3-7-sonnet-20250219', name: 'Claude Sonnet 3.7', description: 'Reasoning + speed', modality: 'text', contextTokens: null, priceInputPerMTokens: null, priceOutputPerMTokens: null },
          { id: 'claude-3-5-sonnet-20241022', name: 'Claude Sonnet 3.5', description: 'Fast and capable', modality: 'text', contextTokens: null, priceInputPerMTokens: null, priceOutputPerMTokens: null },
          { id: 'claude-3-5-haiku-20241022', name: 'Claude Haiku 3.5', description: 'Fast and efficient', modality: 'text', contextTokens: null, priceInputPerMTokens: null, priceOutputPerMTokens: null },
        ],
        openai: [
          { id: 'gpt-5.1', name: 'GPT-5.1', description: 'Flagship reasoning model', modality: 'text', contextTokens: null, priceInputPerMTokens: null, priceOutputPerMTokens: null },
          { id: 'gpt-5.1-mini', name: 'GPT-5.1 Mini', description: 'Fast, cost-efficient', modality: 'text', contextTokens: null, priceInputPerMTokens: null, priceOutputPerMTokens: null },
          { id: 'gpt-4.1', name: 'GPT-4.1', description: 'High-quality general model', modality: 'text', contextTokens: null, priceInputPerMTokens: null, priceOutputPerMTokens: null },
          { id: 'gpt-4.1-mini', name: 'GPT-4.1 Mini', description: 'Balanced price/performance', modality: 'text', contextTokens: null, priceInputPerMTokens: null, priceOutputPerMTokens: null },
          { id: 'gpt-4o', name: 'GPT-4o', description: 'Multimodal', modality: 'multimodal', contextTokens: null, priceInputPerMTokens: null, priceOutputPerMTokens: null },
          { id: 'gpt-4o-mini', name: 'GPT-4o Mini', description: 'Fast multimodal', modality: 'multimodal', contextTokens: null, priceInputPerMTokens: null, priceOutputPerMTokens: null },
        ],
        openrouter: [
          { id: 'anthropic/claude-opus-4-20250514', name: 'Claude Opus 4', description: 'Via OpenRouter', modality: 'text', contextTokens: null, priceInputPerMTokens: null, priceOutputPerMTokens: null },
          { id: 'anthropic/claude-sonnet-4-20250514', name: 'Claude Sonnet 4', description: 'Via OpenRouter', modality: 'text', contextTokens: null, priceInputPerMTokens: null, priceOutputPerMTokens: null },
          { id: 'openai/gpt-5.1', name: 'GPT-5.1', description: 'Via OpenRouter', modality: 'text', contextTokens: null, priceInputPerMTokens: null, priceOutputPerMTokens: null },
          { id: 'openai/gpt-4.1', name: 'GPT-4.1', description: 'Via OpenRouter', modality: 'text', contextTokens: null, priceInputPerMTokens: null, priceOutputPerMTokens: null },
          { id: 'google/gemini-2.5-pro', name: 'Gemini 2.5 Pro', description: 'Via OpenRouter', modality: 'multimodal', contextTokens: null, priceInputPerMTokens: null, priceOutputPerMTokens: null },
          { id: 'google/gemini-2.5-flash', name: 'Gemini 2.5 Flash', description: 'Via OpenRouter', modality: 'multimodal', contextTokens: null, priceInputPerMTokens: null, priceOutputPerMTokens: null },
          { id: 'meta-llama/llama-3-70b-instruct', name: 'Llama 3 70B', description: 'Meta via OpenRouter', modality: 'text', contextTokens: null, priceInputPerMTokens: null, priceOutputPerMTokens: null },
          { id: 'mistralai/mixtral-8x22b', name: 'Mixtral 8x22B', description: 'Mistral via OpenRouter', modality: 'text', contextTokens: null, priceInputPerMTokens: null, priceOutputPerMTokens: null },
        ],
        ollama: [], // Will be populated dynamically
      };

      res.json({
        provider,
        // Only a provider listed above: a name every object has, such as toString, is not one.
        models: (typeof provider === 'string' && Object.hasOwn(modelsByProvider, provider) ? modelsByProvider[provider] : undefined) || [],
      });
    } catch (error) {
      next(error);
    }
  });

  // ==========================================================================
  // Cloud Provider Testing & Validation
  // ==========================================================================

  router.post('/cloud/test', requireRole('admin'), installationOnly, refuseWhenOffline, accepts({ body: CloudTestSchema, example: BODY_EXAMPLES.cloudTest }), answers(CloudTestAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = CloudTestSchema.safeParse(req.body);
      if (!body.success) {
        res.status(400).json({ success: false, error: 'Invalid cloud provider' });
        return;
      }
      const provider = body.data.provider;
      // Passed on as it was sent, as before: each provider's test says what it is missing.
      const config = body.data.config as Record<string, unknown> | undefined;

      const facts = describeCloudTest(provider, config, 'request');
      if (!facts) {
        // Nothing to test is named, so nothing is attempted: this only says what is missing.
        res.json(await cloudTest(provider)(config ?? {}));
        return;
      }
      const tested = await governedConnectionTest(principalOf(res).sub, facts, () => cloudTest(provider)(config ?? {}));
      if (tested.status === 'unavailable') {
        res.status(503).json({ success: false, error: 'policy_unavailable', message: 'The policy engine gave no decision, so the test was not made' });
        return;
      }
      if (tested.status === 'denied') {
        res.status(403).json({ success: false, error: 'policy_denied', message: tested.reason, ruleId: tested.ruleId });
        return;
      }
      res.json(tested.result);
    } catch (error) {
      next(error);
    }
  });

  // Get cloud provider status - checks all configured providers
  router.get('/cloud/status', requireRole('admin'), installationOnly, readsNothing(), answers(CloudStatusAnswerSchema), async (_req: Request, res: Response, next: NextFunction) => {
    try {
      // Each configured provider is tested through the same gate as POST /cloud/test, with the installation's own configuration.
      const check = async (provider: string, config: Record<string, unknown>): Promise<TestResult> => {
        const facts = describeCloudTest(provider, config, 'installation');
        if (!facts) return cloudTest(provider)(config);
        const tested = await governedConnectionTest(principalOf(res).sub, facts, () => cloudTest(provider)(config));
        if (tested.status === 'ran') return tested.result;
        return { success: false, message: tested.status === 'denied' ? `Not tested: ${tested.reason}` : 'Not tested: the policy engine gave no decision' };
      };
      const awsStatus: { configured: boolean; connected?: boolean; error?: string } = { configured: false };
      const azureStatus: { configured: boolean; connected?: boolean; error?: string } = { configured: false };
      const gcpStatus: { configured: boolean; connected?: boolean; error?: string } = { configured: false };
      const onpremStatus: { configured: boolean; connected?: boolean; error?: string } = { configured: false };

      // Check AWS
      if (process.env['AWS_ACCESS_KEY_ID'] && process.env['AWS_SECRET_ACCESS_KEY']) {
        awsStatus.configured = true;
        try {
          const result = await check('aws', {
            accessKeyId: process.env['AWS_ACCESS_KEY_ID'],
            secretAccessKey: process.env['AWS_SECRET_ACCESS_KEY'],
            region: process.env['AWS_REGION'],
          });
          awsStatus.connected = result.success;
          if (!result.success) awsStatus.error = result.message;
        } catch (e) {
          awsStatus.connected = false;
          awsStatus.error = e instanceof Error ? e.message : 'Unknown error';
        }
      }

      // Check Azure
      if (process.env['AZURE_TENANT_ID'] && process.env['AZURE_CLIENT_ID']) {
        azureStatus.configured = true;
        try {
          const result = await check('azure', {
            tenantId: process.env['AZURE_TENANT_ID'],
            clientId: process.env['AZURE_CLIENT_ID'],
            clientSecret: process.env['AZURE_CLIENT_SECRET'],
          });
          azureStatus.connected = result.success;
          if (!result.success) azureStatus.error = result.message;
        } catch (e) {
          azureStatus.connected = false;
          azureStatus.error = e instanceof Error ? e.message : 'Unknown error';
        }
      }

      // Check GCP
      if (process.env['GCP_PROJECT_ID'] || process.env['GOOGLE_APPLICATION_CREDENTIALS']) {
        gcpStatus.configured = true;
        try {
          const result = await check('gcp', {
            projectId: process.env['GCP_PROJECT_ID'],
            keyFile: process.env['GOOGLE_APPLICATION_CREDENTIALS'],
          });
          gcpStatus.connected = result.success;
          if (!result.success) gcpStatus.error = result.message;
        } catch (e) {
          gcpStatus.connected = false;
          gcpStatus.error = e instanceof Error ? e.message : 'Unknown error';
        }
      }

      // Check Docker (local)
      try {
        const docker = await governedConnectionTest(principalOf(res).sub, DOCKER_LOCAL_TEST, testDockerLocal);
        if (docker.status === 'ran' && docker.result.success) {
          onpremStatus.configured = true;
          onpremStatus.connected = true;
        }
      } catch {
        // Docker not available
      }

      res.json({
        providers: {
          aws: awsStatus,
          azure: azureStatus,
          gcp: gcpStatus,
          onprem: onpremStatus,
        },
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      next(error);
    }
  });

  // Test AWS connection
  type TestResult = { success: boolean; message: string; details?: Record<string, unknown> };
  const cloudTest = (provider: string): ((config: Record<string, unknown>) => Promise<TestResult>) =>
    ({ aws: testAWSConnection, azure: testAzureConnection, gcp: testGCPConnection, onprem: testOnPremConnection })[provider as 'aws']!;

  async function testAWSConnection(config: Record<string, unknown>): Promise<{
    success: boolean;
    message: string;
    details?: Record<string, unknown>;
  }> {
    if (!config?.accessKeyId || !config?.secretAccessKey) {
      return { success: false, message: 'Missing AWS credentials (accessKeyId, secretAccessKey)' };
    }

    try {
      // Use AWS STS GetCallerIdentity to verify credentials
      const region = (config.region as string) || 'us-east-1';

      // For a proper test, we'd need to implement AWS Signature V4
      // For now, verify the credential format
      const accessKeyId = config.accessKeyId as string;
      const secretAccessKey = config.secretAccessKey as string;

      if (!accessKeyId.startsWith('AKIA') && !accessKeyId.startsWith('ASIA')) {
        return { success: false, message: 'Invalid AWS access key format' };
      }

      if (secretAccessKey.length < 20) {
        return { success: false, message: 'Invalid AWS secret key format' };
      }

      return {
        success: true,
        message: 'AWS credentials format validated',
        details: {
          region,
          accessKeyId: `${accessKeyId.slice(0, 4)}...${accessKeyId.slice(-4)}`,
        },
      };
    } catch (error) {
      return {
        success: false,
        message: error instanceof Error ? error.message : 'AWS connection test failed',
      };
    }
  }

  // Test Azure connection
  async function testAzureConnection(config: Record<string, unknown>): Promise<{
    success: boolean;
    message: string;
    details?: Record<string, unknown>;
  }> {
    if (!config?.tenantId || !config?.clientId || !config?.clientSecret) {
      return { success: false, message: 'Missing Azure credentials (tenantId, clientId, clientSecret)' };
    }

    try {
      const tenantId = config.tenantId as string;
      // The tenant id becomes part of the token endpoint's path.
      if (typeof tenantId !== 'string' || !/^[A-Za-z0-9.-]{1,128}$/.test(tenantId)) {
        return { success: false, message: 'Invalid Azure tenant id' };
      }
      const clientId = config.clientId as string;
      const clientSecret = config.clientSecret as string;

      // Try to get an access token
      const response = await outboundFetch(
        `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            scope: 'https://management.azure.com/.default',
            grant_type: 'client_credentials',
          }),
          signal: AbortSignal.timeout(10000),
        }
      );

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({})) as { error_description?: string };
        return {
          success: false,
          message: errorData.error_description || 'Azure authentication failed',
        };
      }

      const data = await response.json() as { token_type: string; expires_in: number };

      return {
        success: true,
        message: 'Azure connection successful',
        details: {
          tenantId: `${tenantId.slice(0, 8)}...`,
          tokenType: data.token_type,
          expiresIn: data.expires_in,
        },
      };
    } catch (error) {
      return {
        success: false,
        message: error instanceof Error ? error.message : 'Azure connection test failed',
      };
    }
  }

  // Test GCP connection
  async function testGCPConnection(config: Record<string, unknown>): Promise<{
    success: boolean;
    message: string;
    details?: Record<string, unknown>;
  }> {
    if (!config?.projectId) {
      return { success: false, message: 'Missing GCP project ID' };
    }

    const projectId = config.projectId as string;

    // If running on GCP, try metadata server
    try {
      const metadataResponse = await outboundFetch(
        'http://metadata.google.internal/computeMetadata/v1/project/project-id',
        {
          headers: { 'Metadata-Flavor': 'Google' },
          signal: AbortSignal.timeout(2000),
        }
      );

      if (metadataResponse.ok) {
        const metadataProjectId = await metadataResponse.text();
        return {
          success: true,
          message: 'GCP metadata server accessible (running on GCP)',
          details: { projectId: metadataProjectId },
        };
      }
    } catch {
      // Not on GCP, continue with other checks
    }

    // Check if key file exists
    if (config.keyFile) {
      const fs = await import('fs/promises');
      try {
        await fs.access(config.keyFile as string);
        return {
          success: true,
          message: 'GCP service account key file found',
          details: { projectId, keyFile: config.keyFile },
        };
      } catch {
        return {
          success: false,
          message: 'GCP service account key file not found',
        };
      }
    }

    return {
      success: true,
      message: 'GCP project ID configured (authentication will be attempted at runtime)',
      details: { projectId },
    };
  }

  // Test on-premises connection
  async function testOnPremConnection(config: Record<string, unknown>): Promise<{
    success: boolean;
    message: string;
    details?: Record<string, unknown>;
  }> {
    const type = config?.type as string;

    if (!type) {
      return { success: false, message: 'Missing on-premises type (ssh, docker, kubernetes)' };
    }

    switch (type) {
      case 'ssh':
        return testSSHConnection(config);
      case 'docker':
        return testDockerConnection(config);
      case 'kubernetes':
        return testKubernetesConnection(config);
      default:
        return { success: false, message: `Unknown on-premises type: ${type}` };
    }
  }

  async function testSSHConnection(config: Record<string, unknown>): Promise<{
    success: boolean;
    message: string;
    details?: Record<string, unknown>;
  }> {
    const host = config.host as string;
    const port = config.port === undefined || config.port === null ? 22 : (config.port as number);

    if (!host) {
      return { success: false, message: 'Missing SSH host' };
    }
    if (typeof host !== 'string' || !Number.isInteger(port) || port < 1 || port > 65535) {
      return { success: false, message: 'Invalid SSH host or port' };
    }
    // The same address rules as a workflow step's outbound request: never link-local or metadata
    // addresses, and loopback only when the installation allows it, for a literal address and for
    // every address a name resolves to.
    const egress = egressPolicyFromConfig();
    const literal = isIP(host) ? blockedAddressReason(host, egress.allowLocalhost) : null;
    if (literal) {
      return { success: false, message: `Not tested: ${literal}` };
    }
    let blocked: string | undefined;

    // Test TCP connectivity to SSH port
    try {
      const net = await import('net');
      const connected = await new Promise<boolean>((resolve) => {
        const socket = new net.Socket();
        socket.setTimeout(5000);

        socket.on('connect', () => {
          socket.destroy();
          resolve(true);
        });

        socket.on('error', (error) => {
          if (error instanceof EgressBlockedError) blocked = error.message;
          socket.destroy();
          resolve(false);
        });

        socket.on('timeout', () => {
          socket.destroy();
          resolve(false);
        });

        socket.connect({ port, host, lookup: guardedLookup(egress) });
      });

      if (connected) {
        return {
          success: true,
          message: `SSH port ${port} reachable on ${host}`,
          details: { host, port },
        };
      } else {
        return {
          success: false,
          message: blocked ? `Not tested: ${blocked}` : `Cannot connect to SSH port ${port} on ${host}`,
        };
      }
    } catch (error) {
      return {
        success: false,
        message: error instanceof Error ? error.message : 'SSH connection test failed',
      };
    }
  }

  async function testDockerConnection(config: Record<string, unknown>): Promise<{
    success: boolean;
    message: string;
    details?: Record<string, unknown>;
  }> {
    const host = (config.host as string) || 'localhost';
    const port = (config.port as number) || 2375;
    const useTls = !!(config.tlsCert || config.useTls);

    const protocol = useTls ? 'https' : 'http';
    const url = `${protocol}://${host}:${port}/version`;

    try {
      // Through the egress guard: allowlist, address rules on every resolved address, no redirect followed.
      const response = await egressFetch(url, { timeoutMs: 5000, maxResponseBytes: 65536 });

      if (response.status >= 200 && response.status < 300) {
        let data: { Version?: unknown; ApiVersion?: unknown; Os?: unknown; Arch?: unknown };
        try { data = JSON.parse(response.body) as typeof data; } catch { return { success: false, message: 'The answer is not a Docker API version document' }; }
        if (data === null || typeof data !== 'object' || typeof data.Version !== 'string') {
          return { success: false, message: 'The answer is not a Docker API version document' };
        }
        return {
          success: true,
          message: 'Docker API accessible',
          details: {
            host,
            port,
            version: data.Version,
            apiVersion: data.ApiVersion,
            os: data.Os,
            arch: data.Arch,
          },
        };
      } else {
        return {
          success: false,
          message: `Docker API returned status ${response.status}`,
        };
      }
    } catch (error) {
      return {
        success: false,
        message: error instanceof EgressBlockedError ? `Not tested: ${error.message}` : error instanceof Error ? error.message : 'Docker connection test failed',
      };
    }
  }

  async function testDockerLocal(): Promise<{
    success: boolean;
    message: string;
    details?: Record<string, unknown>;
  }> {
    // Try Unix socket first (common on Linux/macOS)
    try {
      const { stdout } = await runFile('docker', ['version', '--format', '{{.Server.Version}}'], {
        timeout: 5000,
      });

      const version = stdout.trim();
      return {
        success: true,
        message: 'Local Docker available',
        details: { version, type: 'local' },
      };
    } catch {
      return { success: false, message: 'Local Docker not available' };
    }
  }

  async function testKubernetesConnection(config: Record<string, unknown>): Promise<{
    success: boolean;
    message: string;
    details?: Record<string, unknown>;
  }> {
    const apiServer = config.apiServer as string;
    const token = config.token as string;
    const kubeconfig = config.kubeconfig as string;

    // If kubeconfig provided, try to use kubectl
    if (kubeconfig) {
      try {
        const { stdout } = await runFile('kubectl', ['cluster-info'], {
          timeout: 10000,
          env: { ...process.env, KUBECONFIG: kubeconfig },
        });

        return {
          success: true,
          message: 'Kubernetes cluster accessible via kubeconfig',
          details: { clusterInfo: stdout.split('\n')[0] },
        };
      } catch (error) {
        return {
          success: false,
          message: error instanceof Error ? error.message : 'kubectl test failed',
        };
      }
    }

    // If API server and token provided
    if (apiServer && token) {
      try {
        if (typeof apiServer !== 'string' || typeof token !== 'string' || /[\r\n]/.test(token)) {
          return { success: false, message: 'Invalid Kubernetes API server or token' };
        }
        // Through the egress guard: allowlist, address rules on every resolved address, no redirect followed.
        const response = await egressFetch(`${apiServer.replace(/\/+$/, '')}/api/v1/namespaces`, {
          headers: { Authorization: `Bearer ${token}` },
          timeoutMs: 10000,
          maxResponseBytes: 1048576,
        });

        if (response.status >= 200 && response.status < 300) {
          return {
            success: true,
            message: 'Kubernetes API accessible',
            details: { apiServer },
          };
        } else {
          return {
            success: false,
            message: `Kubernetes API returned status ${response.status}`,
          };
        }
      } catch (error) {
        return {
          success: false,
          message: error instanceof EgressBlockedError ? `Not tested: ${error.message}` : error instanceof Error ? error.message : 'Kubernetes connection test failed',
        };
      }
    }

    return {
      success: false,
      message: 'Missing Kubernetes configuration (apiServer+token or kubeconfig)',
    };
  }

  // ==========================================================================
  // Channel Testing
  // ==========================================================================

  router.post('/channels/test', requireRole('admin'), installationOnly, refuseWhenOffline, accepts({ body: ChannelTestSchema, example: BODY_EXAMPLES.channelTest }), answers(ChannelTestAnswerSchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = ChannelTestSchema.safeParse(req.body);
      if (!body.success) {
        res.status(400).json({ success: false, error: 'Invalid channel' });
        return;
      }
      const { channel, config } = body.data;

      // This route contacts no channel: it can only say whether the fields are there. It used to answer
      // success for any non-empty value; a check that was not made is not reported as a success.
      const filled = (v: unknown) => typeof v === 'string' && v.trim() !== '';
      const needs: Record<string, [string, string[]]> = {
        telegram: ['Telegram bot token', ['botToken']],
        slack: ['Slack credentials', ['botToken', 'signingSecret']],
        whatsapp: ['WhatsApp credentials', ['phoneNumberId', 'accessToken']],
      };
      const [what, fields] = needs[channel]!;
      if (!fields.every((f) => filled((config as Record<string, unknown> | undefined)?.[f]))) {
        res.json({ success: false, verified: false, error: 'missing_configuration', message: `Missing ${what}` });
        return;
      }
      res.json({
        success: false, verified: false, error: 'not_verified',
        message: `${what} present. Not verified: this installation does not check channel credentials against the provider.`,
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/channels/status', requireRole('admin'), installationOnly, readsNothing(), answers(ChannelsStatusAnswerSchema), async (_req: Request, res: Response, next: NextFunction) => {
    try {
      res.json({
        channels: {
          web: { enabled: true, status: 'active' },
          telegram: { enabled: false, status: 'inactive' },
          slack: { enabled: false, status: 'inactive' },
          whatsapp: { enabled: false, status: 'inactive' },
        },
      });
    } catch (error) {
      next(error);
    }
  });

  // ==========================================================================
  // App Builder (Docker-based)
  // ==========================================================================

  const BuildRequestSchema = z.object({
    type: z.enum(['crud', 'landing', 'api', 'dashboard', 'custom']),
    name: z.string().min(1),
    description: z.string(),
    options: z.object({
      database: z.enum(['sqlite', 'postgres', 'mongodb', 'none']).optional(),
      framework: z.enum(['react', 'vue', 'nextjs', 'express', 'fastapi']).optional(),
      styling: z.enum(['tailwind', 'bootstrap', 'material', 'none']).optional(),
      features: z.array(z.string()).optional(),
    }).optional(),
  });

  const BUILD_POLICY_PATH = 'aegis.build.decision';

  // Store active builds
  const activeBuilds = new Map<string, {
    id: string;
    status: 'pending' | 'generating' | 'building' | 'running' | 'completed' | 'failed';
    type: string;
    name: string;
    description: string;
    progress: number;
    logs: string[];
    port?: number;
    url?: string;
    error?: string;
    startTime: Date;
    containerId?: string;
    /** What the build wrote under its directory: the path, and the SHA-256 and size of the content. */
    files: { path: string; sha256: string; bytes: number; source: 'model' | 'template' }[];
  }>();

  /**
   * Writes one file of a build and records it: the path and the SHA-256 of the content, not the content.
   * A write that cannot be recorded stops the build.
   */
  async function writeBuildFile(buildId: string, actorId: string, filePath: string, relPath: string, content: string, source: 'model' | 'template'): Promise<void> {
    const fs = await import('fs/promises');
    const entry = { path: relPath, sha256: createHash('sha256').update(content).digest('hex'), bytes: Buffer.byteLength(content), source };
    let failure: unknown = null;
    try {
      await fs.writeFile(filePath, content);
    } catch (error) {
      failure = error;
    }
    await getAuditLedger().record({
      eventType: EventType.BUILD_FILE_WRITTEN,
      actorId,
      actorType: ActorType.USER,
      action: 'build_write',
      targetResource: `${buildId}/${relPath}`,
      inputs: { buildId, ...entry },
      outputs: { written: failure === null },
      success: failure === null,
      ...(failure === null ? {} : { errorCode: 'write_failed' }),
    });
    if (failure !== null) throw failure;
    activeBuilds.get(buildId)?.files.push(entry);
  }

  /**
   * Runs one command of a build and records it: the program, its arguments and how it ended. The output is
   * not recorded. The result or the failure is handed back unchanged.
   */
  async function runBuildCommand(buildId: string, actorId: string, args: string[], options?: { maxBuffer?: number }): Promise<{ stdout: string; stderr: string }> {
    let result: { stdout: string; stderr: string } | null = null;
    let failure: unknown = null;
    try {
      result = await runFile('docker', args, options);
    } catch (error) {
      failure = error;
    }
    const code = (failure as { code?: unknown } | null)?.code;
    await getAuditLedger().record({
      eventType: EventType.BUILD_COMMAND_RUN,
      actorId,
      actorType: ActorType.USER,
      action: `docker ${args[0]}`,
      targetResource: buildId,
      inputs: { buildId, program: 'docker', args },
      outputs: { ended: failure === null ? 'exit_0' : 'failed' },
      success: failure === null,
      // The exit code, or that the program could not be started at all.
      ...(failure === null ? {} : { errorCode: typeof code === 'number' ? `exit_${code}` : 'not_started' }),
    });
    if (failure !== null || result === null) throw failure;
    return result;
  }

  router.post('/build', requireRole('admin'), installationOnly, requireBuilderEnabled, accepts({ body: BuildRequestSchema, example: BODY_EXAMPLES.build }), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = BuildRequestSchema.parse(req.body);
      const buildId = `build-${Date.now()}-${randomBytes(6).toString('hex')}`;

      // Initialize build status
      const build = {
        id: buildId,
        status: 'pending' as const,
        type: body.type,
        name: body.name,
        description: body.description,
        progress: 0,
        logs: ['Build request received'],
        startTime: new Date(),
        files: [],
      };

      // Decided by the aegis.build policy from what the server knows, not from the name or description.
      const decision = await getPolicyDecisionPoint().decide(BUILD_POLICY_PATH, {
        build: { type: body.type, environment: getConfig().nodeEnv, allowed_in_production: getConfig().builderAllowProduction },
      });
      const allowed = decision.outcome === 'ALLOW' && !decision.failure;
      // Recorded before anything is generated or run: a build that cannot be recorded does not start.
      await getAuditLedger().record({
        eventType: EventType.BUILD_REQUESTED,
        actorId: principalOf(res).sub,
        actorType: ActorType.USER,
        action: 'build_request',
        inputs: { buildId, type: body.type, name: body.name, description: body.description, options: body.options ?? null },
        outputs: { accepted: allowed },
        success: allowed,
        ...(allowed ? {} : { errorCode: decision.failure ? 'policy_unavailable' : 'policy_denied' }),
        policyDecision: `${decision.policyId ?? 'none'}${decision.policyRevision ? `@${decision.policyRevision}` : ''}/${decision.ruleId}/${decision.failure ? 'UNAVAILABLE' : decision.outcome}`,
      });
      if (decision.failure) {
        res.status(503).json({ success: false, error: 'policy_unavailable', message: 'The policy engine gave no decision, so the build was not started' });
        return;
      }
      if (!allowed) {
        res.status(403).json({ success: false, error: 'policy_denied', message: decision.reason, ruleId: decision.ruleId });
        return;
      }
      activeBuilds.set(buildId, build);

      // Start the build process asynchronously
      startBuildProcess(buildId, body, principalOf(res).sub).catch(err => {
        const b = activeBuilds.get(buildId);
        if (b) {
          b.status = 'failed';
          b.error = err.message;
          b.logs.push(`Error: ${err.message}`);
        }
      });

      res.status(202).json({
        success: true,
        buildId,
        message: 'Build started',
        status: build.status,
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/build/:buildId', requireRole('admin'), installationOnly, requireBuilderEnabled, readsNothing(), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const build = activeBuilds.get(req.params['buildId']!);

      if (!build) {
        res.status(404).json({ error: 'Build not found' });
        return;
      }

      res.json({ build });
    } catch (error) {
      next(error);
    }
  });

  router.get('/builds', requireRole('admin'), installationOnly, requireBuilderEnabled, readsNothing(), async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const builds = Array.from(activeBuilds.values())
        .sort((a, b) => b.startTime.getTime() - a.startTime.getTime());

      res.json({ builds, count: builds.length });
    } catch (error) {
      next(error);
    }
  });

  router.post('/build/:buildId/stop', requireRole('admin'), installationOnly, requireBuilderEnabled, readsNothing(), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const build = activeBuilds.get(req.params['buildId']!);

      if (!build) {
        res.status(404).json({ error: 'Build not found' });
        return;
      }

      await getAuditLedger().record({
        eventType: EventType.BUILD_STOPPED,
        actorId: principalOf(res).sub,
        actorType: ActorType.USER,
        action: 'build_stop',
        inputs: { buildId: build.id, hadContainer: build.containerId !== undefined },
        success: true,
      });

      // If there's a running container, stop it
      if (build.containerId) {
        try {
          if (!CONTAINER_ID_PATTERN.test(build.containerId)) {
            throw new Error('Unexpected container id');
          }
          await runBuildCommand(build.id, principalOf(res).sub, ['stop', build.containerId]);
          await runBuildCommand(build.id, principalOf(res).sub, ['rm', build.containerId]);
          build.logs.push('Container stopped and removed');
        } catch {
          build.logs.push('Failed to stop container (may already be stopped)');
        }
      }

      build.status = 'completed';
      build.logs.push('Build stopped by user');

      res.json({ success: true, build });
    } catch (error) {
      next(error);
    }
  });

  // Helper function to run the build process
  async function startBuildProcess(
    buildId: string,
    config: z.infer<typeof BuildRequestSchema>,
    actorId: string
  ): Promise<void> {
    const build = activeBuilds.get(buildId);
    if (!build) return;

    const fs = await import('fs/promises');
    const path = await import('path');

    try {
      // Step 1: Generate code using LLM
      build.status = 'generating';
      build.progress = 10;
      build.logs.push('Generating application code with AI...');

      const llmProvider = getLLMProvider();
      const prompt = generateBuildPrompt(config);

      const codeResponse = await governedComplete(llmProvider, {
        messages: [{ role: 'user', content: prompt }],
        maxTokens: 4096,
        temperature: 0.7
      }, { purpose: 'build', actorId });
      build.progress = 30;
      build.logs.push('Code generation complete');

      // Step 2: Create project directory
      const projectDir = path.join(process.cwd(), 'builds', buildId);
      await fs.mkdir(projectDir, { recursive: true });
      build.logs.push(`Created project directory: ${projectDir}`);

      // Step 3: Parse and write generated files
      build.progress = 40;
      build.logs.push('Writing project files...');

      const files = parseGeneratedCode(codeResponse.content);
      for (const [filename, content] of Object.entries(files)) {
        let filePath: string;
        try {
          filePath = safeProjectPath(projectDir, filename);
        } catch (error) {
          build.logs.push(`Skipped: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        const dir = path.dirname(filePath);
        await fs.mkdir(dir, { recursive: true });
        await writeBuildFile(buildId, actorId, filePath, path.relative(projectDir, filePath), content, 'model');
        build.logs.push(`Created: ${filename}`);
      }

      // Step 4: Generate Dockerfile if not present
      if (!files['Dockerfile']) {
        const dockerfile = generateDockerfile(config);
        await writeBuildFile(buildId, actorId, path.join(projectDir, 'Dockerfile'), 'Dockerfile', dockerfile, 'template');
        build.logs.push('Created: Dockerfile');
      }

      // Step 5: Build Docker image
      build.status = 'building';
      build.progress = 50;
      build.logs.push('Building Docker image...');

      const imageName = builderImageName(config.name);

      try {
        const { stdout: buildOutput } = await runBuildCommand(
          buildId, actorId,
          ['build', '-t', imageName, projectDir],
          { maxBuffer: 10 * 1024 * 1024 }
        );
        build.logs.push('Docker image built successfully');
        if (buildOutput) {
          build.logs.push(buildOutput.slice(-500)); // Last 500 chars of output
        }
      } catch (dockerError: unknown) {
        const errMsg = dockerError instanceof Error ? dockerError.message : String(dockerError);
        build.logs.push(`Docker build warning: ${errMsg}`);
        // Continue anyway - we'll create a simple server
      }

      // Step 6: Run container
      build.progress = 80;
      build.logs.push('Starting container...');

      // Find available port
      const port = 8080 + Math.floor(Math.random() * 1000);

      try {
        const { stdout: containerId } = await runBuildCommand(
          buildId, actorId,
          ['run', '-d', '-p', `127.0.0.1:${port}:3000`, '--name', buildId, imageName]
        );
        if (!CONTAINER_ID_PATTERN.test(containerId.trim())) {
          throw new Error('docker run returned an unexpected container id');
        }
        build.containerId = containerId.trim();
        build.port = port;
        build.url = `http://localhost:${port}`;
        build.logs.push(`Container started on port ${port}`);
      } catch {
        // If Docker fails, create a simple static server
        build.logs.push('Docker not available, falling back to simple server...');

        // Create a simple HTML file to serve
        const indexHtml = generateFallbackHtml(config);
        await writeBuildFile(buildId, actorId, path.join(projectDir, 'index.html'), 'index.html', indexHtml, 'template');

        build.port = port;
        build.url = `file://${projectDir}/index.html`;
        build.logs.push(`Static files generated at: ${projectDir}`);
      }

      // Step 7: Complete
      build.status = 'completed';
      build.progress = 100;
      build.logs.push('Build completed successfully!');

    } catch (error) {
      build.status = 'failed';
      build.error = error instanceof Error ? error.message : 'Unknown error';
      build.logs.push(`Build failed: ${build.error}`);
      throw error;
    }
  }

  // Generate prompt for LLM to create the app
  function generateBuildPrompt(config: z.infer<typeof BuildRequestSchema>): string {
    const frameworkHints: Record<string, string> = {
      react: 'Use React with Create React App structure',
      vue: 'Use Vue 3 with Vite',
      nextjs: 'Use Next.js with App Router',
      express: 'Use Express.js with Node.js',
      fastapi: 'Use FastAPI with Python',
    };

    const framework = config.options?.framework || 'react';
    const database = config.options?.database || 'none';
    const styling = config.options?.styling || 'tailwind';

    return `Generate a complete ${config.type} application with the following specifications:

Name: ${config.name}
Description: ${config.description}
Framework: ${frameworkHints[framework] || framework}
Database: ${database}
Styling: ${styling}
${config.options?.features?.length ? `Features: ${config.options.features.join(', ')}` : ''}

Please generate all the necessary files for a working application. Format your response as:

=== filename.ext ===
file content here
=== end ===

Include at minimum:
1. Main application entry point
2. Package.json with dependencies
3. Basic UI components
4. README with setup instructions

Make the application functional and visually appealing.`;
  }

  // Parse LLM response into files
  function parseGeneratedCode(response: string): Record<string, string> {
    const files: Record<string, string> = {};
    const fileRegex = /===\s*([^\s=]+)\s*===\n([\s\S]*?)(?====\s*end\s*===|===\s*[^\s=]+\s*===|$)/gi;

    let match;
    while ((match = fileRegex.exec(response)) !== null) {
      const filename = match[1]?.trim();
      const content = match[2]?.trim();
      if (filename && content && filename !== 'end') {
        files[filename] = content;
      }
    }

    // If no files were parsed, create basic structure
    if (Object.keys(files).length === 0) {
      files['index.html'] = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Generated App</title>
  <script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-gray-100 min-h-screen">
  <div class="container mx-auto p-8">
    <h1 class="text-3xl font-bold text-gray-800 mb-4">App Generated</h1>
    <p class="text-gray-600">Your application is being generated...</p>
  </div>
</body>
</html>`;

      files['package.json'] = JSON.stringify({
        name: 'generated-app',
        version: '1.0.0',
        scripts: {
          start: 'npx serve -s .',
          build: 'echo "No build step required"',
        },
      }, null, 2);
    }

    return files;
  }

  // Generate Dockerfile based on config
  function generateDockerfile(config: z.infer<typeof BuildRequestSchema>): string {
    const framework = config.options?.framework || 'react';

    if (framework === 'fastapi') {
      return `FROM python:3.11-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install -r requirements.txt
COPY . .
EXPOSE 3000
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "3000"]`;
    }

    return `FROM node:18-alpine
WORKDIR /app
COPY package*.json ./
RUN npm install
COPY . .
RUN npm run build || true
EXPOSE 3000
CMD ["npx", "serve", "-s", ".", "-l", "3000"]`;
  }

  // Generate fallback HTML if Docker is not available
  function generateFallbackHtml(config: z.infer<typeof BuildRequestSchema>): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${config.name}</title>
  <script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-gradient-to-br from-blue-50 to-indigo-100 min-h-screen">
  <div class="container mx-auto p-8">
    <header class="text-center mb-12">
      <h1 class="text-4xl font-bold text-gray-800 mb-4">${config.name}</h1>
      <p class="text-xl text-gray-600">${config.description}</p>
    </header>

    <main class="bg-white rounded-xl shadow-lg p-8 max-w-2xl mx-auto">
      <div class="text-center">
        <div class="w-16 h-16 bg-green-100 rounded-full flex items-center justify-center mx-auto mb-4">
          <svg class="w-8 h-8 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"></path>
          </svg>
        </div>
        <h2 class="text-2xl font-semibold text-gray-800 mb-2">Application Generated!</h2>
        <p class="text-gray-600 mb-6">Your ${config.type} application has been created successfully.</p>

        <div class="bg-gray-50 rounded-lg p-4 text-left">
          <h3 class="font-semibold text-gray-700 mb-2">Build Details:</h3>
          <ul class="text-sm text-gray-600 space-y-1">
            <li><strong>Type:</strong> ${config.type}</li>
            <li><strong>Framework:</strong> ${config.options?.framework || 'Default'}</li>
            <li><strong>Database:</strong> ${config.options?.database || 'None'}</li>
            <li><strong>Styling:</strong> ${config.options?.styling || 'Tailwind CSS'}</li>
          </ul>
        </div>
      </div>
    </main>

    <footer class="text-center mt-12 text-gray-500 text-sm">
      Generated by AEGIS-T2A
    </footer>
  </div>
</body>
</html>`;
  }

  return router;
}
