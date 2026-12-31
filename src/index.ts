/**
 * AEGIS-T2A - Text-to-Action Anywhere Platform
 *
 * A governed multi-agent system for safe, auditable automation.
 */

import { createServer } from './api/server.js';
import { resolveAuthSettings, type AuthSettings } from './api/auth.js';
import { getConfig } from './core/config.js';
import { enforceCryptoProfile } from './core/fips.js';
import { runMigrations, closeDatabase } from './core/database.js';
import { setKeystore } from './core/crypto.js';
import { bootstrapKeystore } from './core/keystore.js';
import { logger } from './core/logger.js';

// Component initialization
import { initializeGateway } from './gateway/index.js';
import { initializePlanner } from './planner/index.js';
import { initializeSimulator } from './simulation/index.js';
import { initializeWorkflowEngine } from './workflow/index.js';
import { initializeExecutor } from './executor/index.js';
import { initializeRegistry } from './registry/index.js';
import { initializeAuditLedger } from './audit/index.js';
import { initializeSecretsVault } from './secrets/index.js';
import { initializeIntegrations } from './integrations/index.js';
import { initializeObservability, shutdownObservability } from './observability/index.js';
import { initializeFeatureFlags } from './deployment/feature-flags.js';

// Identity & Zero-Trust initialization
import { initializeIdentitySystem, shutdownIdentitySystem } from './identity/initialization.js';
import { assertNetworkConfig } from './core/offline.js';

// =============================================================================
// Application Startup
// =============================================================================

async function initialize(): Promise<AuthSettings> {
  logger.info('Initializing AEGIS-T2A...');

  // Apply the crypto profile first: in FIPS mode nothing else may run
  // cryptography until the FIPS provider has passed its self-tests.
  const config = getConfig();
  const cryptoProfile = enforceCryptoProfile({
    fipsMode: config.fipsMode,
    signingProfile: config.signingAlgorithm,
  });
  logger.info(
    { fipsMode: cryptoProfile.fipsMode, signingProfile: cryptoProfile.signingProfile },
    'Crypto profile verified'
  );

  // Offline mode / host allowlist (F12): refuse URLs outside AEGIS_ALLOWED_HOSTS
  // and SaaS LLM providers before anything connects anywhere.
  assertNetworkConfig(config);
  if (config.offline || config.allowedHosts.length > 0) {
    logger.info({ offline: config.offline, allowedHosts: config.allowedHosts }, 'Network allowlist enforced');
  }

  // API token verification; production refuses HS256 and the default secret
  const authSettings = resolveAuthSettings(config);
  logger.info(
    { algorithm: authSettings.algorithm, issuer: authSettings.issuer, audience: authSettings.audience },
    'API authentication configured'
  );
  // Load the identity provider's keys now, so a wrong issuer shows at once. Until they load, every token is refused.
  authSettings.oidc?.warm().then(
    (keys) => logger.info({ issuer: authSettings.issuer, keys }, 'Identity provider keys loaded'),
    (error: unknown) => logger.error({ issuer: authSettings.issuer, reason: error instanceof Error ? error.message : String(error) }, 'Identity provider keys could not be loaded; sign-in is refused until they can'),
  );

  // Load signing and data keys; production refuses to start without them
  const { keystore, source } = bootstrapKeystore({
    nodeEnv: config.nodeEnv,
    dir: config.keystoreDir,
    kekHex: config.kek,
    kekFile: config.kekFile,
    profile: config.signingAlgorithm,
  });
  setKeystore(keystore);
  const keystoreLog = {
    source,
    signingKeyId: keystore.activeSigningKeyId,
    algorithm: keystore.activeAlgorithm,
  };
  if (source === 'ephemeral') {
    logger.warn(
      keystoreLog,
      'Using an in-memory keystore: signatures and encrypted secrets will not survive a restart. Set AEGIS_KEK to persist keys.'
    );
  } else {
    logger.info(keystoreLog, 'Keystore loaded');
  }

  // Initialize observability early for startup spans/logs
  initializeObservability();
  initializeFeatureFlags();

  // Run database migrations
  logger.info('Running database migrations...');
  runMigrations();

  // Initialize components in order
  logger.info('Initializing components...');

  // Initialize identity & zero-trust first (foundational security layer)
  await initializeIdentitySystem();

  await initializeRegistry();
  initializeIntegrations();
  await initializeSecretsVault();
  await initializeAuditLedger();
  await initializeGateway();
  await initializePlanner();
  await initializeSimulator();
  await initializeExecutor();
  await initializeWorkflowEngine();

  // Wire measured LLM token usage into per-agent accounting
  const { setUsageReporter } = await import('./providers/llm/index.js');
  const { getTokenUsageTracker } = await import('./governance/budget/token-usage.js');
  const tokenUsageTracker = getTokenUsageTracker();
  setUsageReporter(async (report) => {
    await tokenUsageTracker.record(
      report.agentId,
      report.tenantId,
      report.model,
      report.inputTokens,
      report.outputTokens
    );
  });

  logger.info('All components initialized');
  return authSettings;
}

async function main(): Promise<void> {
  try {
    // Initialize all components
    const authSettings = await initialize();

    // Create and start server
    const config = getConfig();
    const server = createServer(authSettings);

    const started = (): void => {
      logger.info({ port: config.port, listenHost: config.listenHost ?? 'every interface' }, `AEGIS-T2A server started on port ${config.port}`);
      logger.info(`  Health check: http://${config.listenHost?.includes(':') ? `[${config.listenHost}]` : config.listenHost ?? 'localhost'}:${config.port}/api/v1/health`);
      logger.info(`  Environment: ${config.nodeEnv}`);
    };
    // With no address set the server listens on every interface, as it always has.
    const httpServer = config.listenHost ? server.listen(config.port, config.listenHost, started) : server.listen(config.port, started);

    // Counts workflow status changes made by any process onto the metrics page. Nothing leaves the process.
    const { startOutboxMetricsConsumer } = await import('./workflow/outbox-metrics.js');
    const outboxConsumer = startOutboxMetricsConsumer();

    // Signed checkpoints of the audit ledger, kept in a directory on a timer when one is configured.
    const checkpointKeeper = config.auditCheckpointDir
      ? (await import('./audit/checkpoint-keeper.js')).startAuditCheckpointKeeper(config.auditCheckpointDir, config.auditCheckpointIntervalMinutes)
      : null;

    // Graceful shutdown
    const shutdown = async (signal: string) => {
      logger.info({ signal }, 'Received shutdown signal');
      await outboxConsumer.stop();
      checkpointKeeper?.stop();

      httpServer.close(() => {
        logger.info('HTTP server closed');
      });

      // Shutdown identity system
      await shutdownIdentitySystem();
      await shutdownObservability();

      closeDatabase();
      logger.info('Database connection closed');

      process.exit(0);
    };

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));

  } catch (error) {
    logger.error({ error }, 'Failed to start AEGIS-T2A');
    process.exit(1);
  }
}

// Run if this is the main module
main();

// =============================================================================
// Exports for library usage
// =============================================================================

// Core exports (primary module)
export * from './core/index.js';

// Individual module exports - import directly from modules to avoid conflicts
export { initializeGateway, getGateway, IntentGateway } from './gateway/index.js';
export { initializePlanner, getPlanner, PlannerAgent } from './planner/index.js';
export { initializeSimulator, getSimulator, SimulationEngine } from './simulation/index.js';
export { initializeWorkflowEngine, getWorkflowEngine, WorkflowEngine } from './workflow/index.js';
export { initializeExecutor, getExecutor, Executor, DLPFilter, getDLPFilter } from './executor/index.js';
export { initializeRegistry, getRegistry, AgentRegistry } from './registry/index.js';
export { initializeAuditLedger, getAuditLedger, AuditLedger } from './audit/index.js';
export { initializeSecretsVault, getSecretsVault, SecretsVault } from './secrets/index.js';
export { initializeIntegrations, getIntegrationCatalog, IntegrationCatalog } from './integrations/index.js';
export { initializeObservability, shutdownObservability } from './observability/index.js';
export { initializeFeatureFlags, getFeatureFlags, FeatureFlagService } from './deployment/feature-flags.js';
export { createRouter, createServer, ApiError } from './api/index.js';

// Identity & Zero-Trust exports
export {
  initializeIdentitySystem,
  shutdownIdentitySystem,
  getIdentitySystemHealth,
  getSPIREClient,
  getWorkloadIAM,
  getScopeManager,
  getDelegationManager,
  getNHILifecycleManager,
} from './identity/index.js';

// Control Plane Integration exports
export {
  getApprovalClient,
  getAutonomyClient,
  ApprovalStatus,
  RiskLevel,
  AutonomyLevel,
} from './controlplane/index.js';

// Security exports
export {
  getPromptInjectionDetector,
  getLLMGuardrails,
  ThreatLevel,
  SafetyViolationType,
} from './security/index.js';

// Compliance exports
export {
  getSOC2Reporter,
  SOC2Report,
  CriteriaReport,
} from './compliance/index.js';
export {
  getCatalog,
  loadCatalog,
  CatalogValidationError,
  computeGaps,
  formatGapReport,
  controlsView,
  gapsView,
  UnknownFrameworkError,
  createRopaRecord,
  listRopaRecords,
  getRopaRecord,
  ensureDefaultTemplate,
  listDpiaTemplates,
  getDpiaTemplate,
} from './compliance/index.js';
