/**
 * AEGIS-T2A Configuration
 *
 * Centralized configuration management with validation.
 */

import { z } from 'zod';
import dotenv from 'dotenv';
import { isIP } from 'node:net';

// Load environment variables
dotenv.config();

// =============================================================================
// Environment Parsing Helpers
// =============================================================================

const TRUE_VALUES = new Set(['true', '1', 'yes', 'on']);
const FALSE_VALUES = new Set(['false', '0', 'no', 'off']);

/**
 * Boolean schema for environment variables.
 *
 * `z.coerce.boolean()` uses JavaScript truthiness, so the string "false"
 * becomes `true`. This accepts true/false, 1/0, yes/no, on/off
 * (case-insensitive, surrounding whitespace ignored), treats unset or empty
 * values as the default, and rejects anything else.
 */
export function envBool(defaultValue: boolean) {
  return z.preprocess((value) => {
    if (value === undefined || value === null) return defaultValue;
    if (typeof value === 'boolean') return value;
    if (typeof value !== 'string') return value;
    const normalized = value.trim().toLowerCase();
    if (normalized === '') return defaultValue;
    if (TRUE_VALUES.has(normalized)) return true;
    if (FALSE_VALUES.has(normalized)) return false;
    return value;
  }, z.boolean({ error: 'Expected true/false, 1/0, yes/no or on/off' }));
}

// =============================================================================
// Configuration Schema
// =============================================================================

const ConfigSchema = z.object({
  // Server
  port: z.coerce.number().int().positive().default(3000),
  // The address the server listens on, AEGIS_LISTEN_HOST. Unset: every interface of the machine, as before the
  // setting existed. An IP address only: a name would be looked up, and what it resolves to can change.
  listenHost: z.string().refine((v) => isIP(v) !== 0, 'AEGIS_LISTEN_HOST must be an IP address, such as 127.0.0.1 or ::1').optional(),
  nodeEnv: z.enum(['development', 'production', 'test']).default('development'),
  logLevel: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),

  // Database
  databasePath: z.string().default('./data/aegis.db'),

  // Authentication
  jwtSecret: z.string().min(32),
  jwtExpiresIn: z.string().default('1h'),
  // API auth (F9): production verifies RS256/ES256 tokens from an IdP
  jwtAlgorithm: z.enum(['HS256', 'RS256', 'ES256']).default('HS256'),
  jwtPublicKeyFile: z.string().optional(),
  jwtIssuer: z.string().min(1).optional(),
  jwtAudience: z.string().min(1).optional(),
  // Sign-in through an OpenID Connect provider (Enterprise M2). Setting the issuer switches it on.
  oidcIssuerUrl: z.string().min(1).optional(),
  oidcJwksFile: z.string().min(1).optional(),
  oidcRolesClaim: z.string().regex(/^[A-Za-z0-9_:/-]+(\.[A-Za-z0-9_:/-]+)*$/).default('roles'),
  oidcSubjectClaim: z.string().regex(/^[A-Za-z0-9_:/-]+$/).default('sub'),
  // Comma-separated allowed browser origins; empty means same-origin only
  corsOrigins: z
    .string()
    .default('')
    .transform((v) => v.split(',').map((o) => o.trim()).filter(Boolean)),

  // LLM
  llmProvider: z.enum(['anthropic', 'openai', 'openrouter', 'ollama', 'gemini']).default('anthropic'),
  anthropicApiKey: z.string().optional(),
  openaiApiKey: z.string().optional(),
  openrouterApiKey: z.string().optional(),
  ollamaBaseUrl: z.string().url().optional(),
  // OpenAI-compatible endpoint (vLLM, an internal gateway); offline mode accepts it
  openaiBaseUrl: z.string().url().optional(),
  geminiApiKey: z.string().optional(),
  geminiBaseUrl: z.string().url().optional(),
  llmModel: z.string().optional(),
  llmTemperature: z.coerce.number().min(0).max(2).default(0.7),
  llmFastModel: z.string().optional(),
  llmStandardModel: z.string().optional(),
  llmComplexModel: z.string().optional(),
  promptCacheEnabled: envBool(false),
  promptCacheTtlSeconds: z.coerce.number().int().positive().default(86400),
  llmGuardrailsEnabled: envBool(true),
  /** Whether the app builder may build and run model-generated code when NODE_ENV is production. */
  builderAllowProduction: envBool(false),
  featureFlagsJson: z.string().optional(),

  // Governed release (Enterprise M1). Off by default. The only adapter is the
  // local release-service fixture, which accepts http on loopback only.
  governedReleaseEnabled: envBool(false),
  releaseServiceUrl: z.string().url().optional(),
  releaseServiceToken: z.string().min(1).optional(),
  releaseApprovalTtlSeconds: z.coerce.number().int().positive().max(86400).default(900),
  releaseWriteTimeoutMs: z.coerce.number().int().positive().max(60000).default(5000),
  releaseVerifyWindowMs: z.coerce.number().int().positive().max(600000).default(5000),

  // Observability
  otelEnabled: envBool(false),
  otelEndpoint: z.string().url().optional(),
  otelServiceName: z.string().default('aegis-t2a'),

  // Rate Limiting
  rateLimitWindowMs: z.coerce.number().int().positive().default(60000),
  rateLimitMaxRequests: z.coerce.number().int().positive().default(100),

  // Workflow
  workflowCheckpointIntervalMs: z.coerce.number().int().positive().default(5000),
  workflowMaxRetries: z.coerce.number().int().min(0).default(3),
  workflowRetryBackoffMs: z.coerce.number().int().positive().default(1000),
  temporalEnabled: envBool(false),
  temporalAddress: z.string().default('localhost:7233'),
  temporalNamespace: z.string().default('default'),
  temporalTaskQueue: z.string().default('aegis-t2a'),
  temporalPayloadThresholdBytes: z.coerce.number().int().positive().default(65536),
  temporalApprovalTimeoutHours: z.coerce.number().int().positive().default(12),

  // Secrets
  secretsTtlSeconds: z.coerce.number().int().positive().default(300),

  // Simulation
  simulationTimeoutMs: z.coerce.number().int().positive().default(30000),
  simulationMaxIterations: z.coerce.number().int().positive().default(100),

  // Approval
  approvalMediumRiskTtlHours: z.coerce.number().positive().default(24),
  approvalHighRiskTtlHours: z.coerce.number().positive().default(1),

  // RAG
  ragChunkSizeWords: z.coerce.number().int().positive().default(200),
  ragChunkOverlapWords: z.coerce.number().int().min(0).default(40),
  ragVectorDims: z.coerce.number().int().positive().default(256),
  ragHybridWeight: z.coerce.number().min(0).max(1).default(0.6),
  ragMinScore: z.coerce.number().min(0).default(0.0),

  // Integrations
  integrationVectorDims: z.coerce.number().int().positive().default(192),
  integrationHybridWeight: z.coerce.number().min(0).max(1).default(0.5),
  integrationMinScore: z.coerce.number().min(0).default(0.0),
  zapierMcpEndpoint: z.string().url().optional(),
  zapierMcpApiKey: z.string().optional(),
  zapierMcpTimeoutMs: z.coerce.number().int().positive().default(15000),

  // Crypto profile (F14): FIPS mode and the evidence signing algorithm.
  fipsMode: envBool(false),
  signingAlgorithm: z.enum(['ed25519', 'ecdsa-p256']).default('ed25519'),
  // Policy decision point (F7): OPA, fail closed
  opaUrl: z.string().url().default('http://localhost:8181'),
  opaTimeoutMs: z.coerce.number().int().positive().default(2000),
  // Keystore (F6): signing keys and the data key, wrapped under the KEK
  keystoreDir: z.string().default('./data/keys'),
  kek: z.string().optional(),
  kekFile: z.string().optional(),

  // Sandbox
  // On by default (F10): with no SANDBOX_ALLOWED_DOMAINS, tool handlers reach nothing.
  sandboxEnforceEgressAllowlist: envBool(true),
  sandboxAllowLocalhost: envBool(false),
  sandboxAllowedDomains: z.array(z.string()).default([]),
  // A JSON file declaring named operations with fixed destinations (docs/enterprise/connector-operations.md).
  connectorOperationsFile: z.string().optional(),
  // The directory whose files are the secrets named operations authenticate with, one file per secret name (ADR 0002).
  connectorSecretsDir: z.string().optional(),
  // Where signed checkpoints of the audit ledger are kept on a timer. Unset: none are kept automatically.
  auditCheckpointDir: z.string().optional(),
  auditCheckpointIntervalMinutes: z.coerce.number().int().min(1).max(1440).default(60),
  sandboxBlockedPaths: z.array(z.string()).default([]),
  sandboxReadOnlyPaths: z.array(z.string()).default([]),
  sandboxMaxPayloadBytes: z.coerce.number().int().positive().default(64 * 1024),

  // Input DLP on step parameters (F15)
  dlpShadowMode: envBool(false),
  dlpToolOriginalFields: z.array(z.string()).default([]),

  // On LLM failure, parse intents with keywords (forcing approval) instead of
  // answering 503. Off by default (F16).
  intentHeuristicFallback: envBool(false),

  // Offline mode (F12 / WS5 G1): no SaaS LLMs, cloud metadata probes,
  // channels or CDN calls; every configured URL must be loopback or listed in
  // AEGIS_ALLOWED_HOSTS (exact host or *.suffix). The list is also enforced
  // when set without offline mode.
  offline: envBool(false),
  allowedHosts: z.array(z.string()).default([]),
  // Principals who run this installation (Enterprise M2). Once the tenant registry is in use, only they
  // reach installation-wide settings; a tenant's administrator does not.
  hostOperators: z.array(z.string()).default([]),
  /** Models the installation approves, as `<provider>:<model>` or `<provider>:*`. Empty: the configured provider is used as it is. */
  approvedModels: z.array(z.string().regex(/^[a-z0-9_-]+:(\*|[A-Za-z0-9._:/-]+)$/, 'must be <provider>:<model> or <provider>:*')).default([]),
});

export type Config = z.infer<typeof ConfigSchema>;

// =============================================================================
// Load Configuration
// =============================================================================

function loadConfig(): Config {
  const rawConfig = {
    port: process.env['PORT'],
    listenHost: process.env['AEGIS_LISTEN_HOST']?.trim() || undefined,
    nodeEnv: process.env['NODE_ENV'],
    logLevel: process.env['LOG_LEVEL'],
    databasePath: process.env['DATABASE_PATH'],
    jwtSecret: process.env['JWT_SECRET'] ?? 'development-secret-change-in-production-minimum-32-chars',
    jwtExpiresIn: process.env['JWT_EXPIRES_IN'],
    jwtAlgorithm: process.env['JWT_ALGORITHM'],
    jwtPublicKeyFile: process.env['JWT_PUBLIC_KEY_FILE'],
    jwtIssuer: process.env['JWT_ISSUER'],
    jwtAudience: process.env['JWT_AUDIENCE'],
    oidcIssuerUrl: process.env['OIDC_ISSUER_URL'],
    oidcJwksFile: process.env['OIDC_JWKS_FILE'],
    oidcRolesClaim: process.env['OIDC_ROLES_CLAIM'],
    oidcSubjectClaim: process.env['OIDC_SUBJECT_CLAIM'],
    corsOrigins: process.env['CORS_ORIGINS'],
    llmProvider: process.env['LLM_PROVIDER'],
    anthropicApiKey: process.env['ANTHROPIC_API_KEY'],
    openaiApiKey: process.env['OPENAI_API_KEY'],
    openrouterApiKey: process.env['OPENROUTER_API_KEY'],
    ollamaBaseUrl: process.env['OLLAMA_BASE_URL'],
    openaiBaseUrl: process.env['OPENAI_BASE_URL'],
    geminiApiKey: process.env['GEMINI_API_KEY'],
    geminiBaseUrl: process.env['GEMINI_BASE_URL'],
    llmModel: process.env['LLM_MODEL'],
    llmTemperature: process.env['LLM_TEMPERATURE'],
    llmFastModel: process.env['LLM_FAST_MODEL'],
    llmStandardModel: process.env['LLM_STANDARD_MODEL'],
    llmComplexModel: process.env['LLM_COMPLEX_MODEL'],
    promptCacheEnabled: process.env['PROMPT_CACHE_ENABLED'],
    promptCacheTtlSeconds: process.env['PROMPT_CACHE_TTL_SECONDS'],
    llmGuardrailsEnabled: process.env['LLM_GUARDRAILS_ENABLED'],
    builderAllowProduction: process.env['AEGIS_BUILDER_ALLOW_PRODUCTION'],
    featureFlagsJson: process.env['FEATURE_FLAGS_JSON'],
    governedReleaseEnabled: process.env['GOVERNED_RELEASE_ENABLED'],
    releaseServiceUrl: process.env['RELEASE_SERVICE_URL'],
    releaseServiceToken: process.env['RELEASE_SERVICE_TOKEN'],
    releaseApprovalTtlSeconds: process.env['RELEASE_APPROVAL_TTL_SECONDS'],
    releaseWriteTimeoutMs: process.env['RELEASE_WRITE_TIMEOUT_MS'],
    releaseVerifyWindowMs: process.env['RELEASE_VERIFY_WINDOW_MS'],
    otelEndpoint: process.env['OTEL_EXPORTER_OTLP_ENDPOINT'],
    otelServiceName: process.env['OTEL_SERVICE_NAME'],
    otelEnabled: process.env['OTEL_ENABLED'],
    rateLimitWindowMs: process.env['RATE_LIMIT_WINDOW_MS'],
    rateLimitMaxRequests: process.env['RATE_LIMIT_MAX_REQUESTS'],
    workflowCheckpointIntervalMs: process.env['WORKFLOW_CHECKPOINT_INTERVAL_MS'],
    workflowMaxRetries: process.env['WORKFLOW_MAX_RETRIES'],
    workflowRetryBackoffMs: process.env['WORKFLOW_RETRY_BACKOFF_MS'],
    temporalEnabled: process.env['TEMPORAL_ENABLED'],
    temporalAddress: process.env['TEMPORAL_ADDRESS'],
    temporalNamespace: process.env['TEMPORAL_NAMESPACE'],
    temporalTaskQueue: process.env['TEMPORAL_TASK_QUEUE'],
    temporalPayloadThresholdBytes: process.env['TEMPORAL_PAYLOAD_THRESHOLD_BYTES'],
    temporalApprovalTimeoutHours: process.env['TEMPORAL_APPROVAL_TIMEOUT_HOURS'],
    secretsTtlSeconds: process.env['SECRETS_TTL_SECONDS'],
    simulationTimeoutMs: process.env['SIMULATION_TIMEOUT_MS'],
    simulationMaxIterations: process.env['SIMULATION_MAX_ITERATIONS'],
    approvalMediumRiskTtlHours: process.env['APPROVAL_MEDIUM_RISK_TTL_HOURS'],
    approvalHighRiskTtlHours: process.env['APPROVAL_HIGH_RISK_TTL_HOURS'],
    ragChunkSizeWords: process.env['RAG_CHUNK_SIZE_WORDS'],
    ragChunkOverlapWords: process.env['RAG_CHUNK_OVERLAP_WORDS'],
    ragVectorDims: process.env['RAG_VECTOR_DIMS'],
    ragHybridWeight: process.env['RAG_HYBRID_WEIGHT'],
    ragMinScore: process.env['RAG_MIN_SCORE'],
    integrationVectorDims: process.env['INTEGRATION_VECTOR_DIMS'],
    integrationHybridWeight: process.env['INTEGRATION_HYBRID_WEIGHT'],
    integrationMinScore: process.env['INTEGRATION_MIN_SCORE'],
    zapierMcpEndpoint: process.env['ZAPIER_MCP_ENDPOINT'],
    zapierMcpApiKey: process.env['ZAPIER_MCP_API_KEY'],
    zapierMcpTimeoutMs: process.env['ZAPIER_MCP_TIMEOUT_MS'],
    fipsMode: process.env['AEGIS_FIPS_MODE'],
    signingAlgorithm: process.env['AEGIS_SIGNING_ALGORITHM'],
    opaUrl: process.env['OPA_URL'],
    opaTimeoutMs: process.env['OPA_TIMEOUT_MS'],
    keystoreDir: process.env['AEGIS_KEYSTORE_DIR'],
    kek: process.env['AEGIS_KEK'],
    kekFile: process.env['AEGIS_KEK_FILE'],
    sandboxEnforceEgressAllowlist: process.env['SANDBOX_ENFORCE_EGRESS_ALLOWLIST'],
    sandboxAllowLocalhost: process.env['SANDBOX_ALLOW_LOCALHOST'],
    sandboxAllowedDomains: parseCsv(process.env['SANDBOX_ALLOWED_DOMAINS']),
    connectorOperationsFile: process.env['AEGIS_CONNECTOR_OPERATIONS_FILE'] || undefined,
    connectorSecretsDir: process.env['AEGIS_CONNECTOR_SECRETS_DIR'] || undefined,
    auditCheckpointDir: process.env['AEGIS_AUDIT_CHECKPOINT_DIR'] || undefined,
    auditCheckpointIntervalMinutes: process.env['AEGIS_AUDIT_CHECKPOINT_INTERVAL_MINUTES'] || undefined,
    sandboxBlockedPaths: parseCsv(process.env['SANDBOX_BLOCKED_PATHS']),
    sandboxReadOnlyPaths: parseCsv(process.env['SANDBOX_READONLY_PATHS']),
    sandboxMaxPayloadBytes: process.env['SANDBOX_MAX_PAYLOAD_BYTES'],
    dlpShadowMode: process.env['DLP_SHADOW_MODE'],
    dlpToolOriginalFields: parseCsv(process.env['DLP_TOOL_ORIGINAL_FIELDS']),
    intentHeuristicFallback: process.env['INTENT_HEURISTIC_FALLBACK'],
    offline: process.env['AEGIS_OFFLINE'],
    allowedHosts: parseCsv(process.env['AEGIS_ALLOWED_HOSTS']),
    hostOperators: parseCsv(process.env['AEGIS_HOST_OPERATORS']),
    approvedModels: parseCsv(process.env['AEGIS_APPROVED_MODELS']),
  };

  const result = ConfigSchema.safeParse(rawConfig);

  if (!result.success) {
    console.error('Configuration validation failed:');
    for (const error of result.error.issues) {
      console.error(`  ${error.path.join('.')}: ${error.message}`);
    }
    throw new Error('Invalid configuration');
  }

  return result.data;
}

// =============================================================================
// Singleton Configuration
// =============================================================================

let config: Config | null = null;

export function getConfig(): Config {
  if (!config) {
    config = loadConfig();
  }
  return config;
}

export function resetConfig(): void {
  config = null;
}

function parseCsv(value?: string): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

// =============================================================================
// Environment Helpers
// =============================================================================

export function isDevelopment(): boolean {
  return getConfig().nodeEnv === 'development';
}

export function isProduction(): boolean {
  return getConfig().nodeEnv === 'production';
}

export function isTest(): boolean {
  return getConfig().nodeEnv === 'test';
}

export default getConfig;
