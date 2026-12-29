/**
 * AEGIS-T2A Executor
 *
 * Executes plan steps using tool adapters with sandboxing and DLP.
 */

import {
  PlanStep,
  StepExecutionResult,
  StepUnavailableCode,
  StepDlpFinding,
} from '../core/types.js';
import { getConfig } from '../core/config.js';
import { componentLogger, logStep } from '../core/logger.js';
import type { ExecutionContext } from '../workflow/index.js';
import { parameterProblem, stepWrites } from './manifests.js';
import { NAMED_OPERATION_PREFIX, checkConnectorSecrets, listNamedOperations, loadNamedOperationsFile, runNamedOperation, setNamedOperations } from './named-operations.js';
import { enforceSandboxGuardrails } from './sandbox-guard.js';
import { AnswerLostError, egressFetch } from './egress.js';
import { applyInputDlp } from './input-dlp.js';
import { getIntegrationCatalog, ZapierMcpClient } from '../integrations/index.js';
import { withSpan, setSpanAttributes } from '../observability/index.js';
import { getFeatureFlags } from '../deployment/feature-flags.js';
import { getMetricsRegistry } from '../observability/metrics.js';

// Re-export DLP Filter
export {
  DLPFilter,
  getDLPFilter,
  initializeDLPFilter,
  defaultDLPConfig,
  luhnCheck,
} from './dlp-filter.js';
export type {
  DLPConfig,
  RedactionMethod,
  DataSchema,
  SensitivePath,
  DataType,
  DataClassification,
  DLPPattern,
  DLPScanResult,
  DLPFinding,
  FilteredOutput,
  FilterContext,
} from './dlp-filter.js';

const logger = componentLogger('executor');

// =============================================================================
// Types
// =============================================================================

export interface ExecutorOptions {
  sandbox?: boolean;
  dlpEnabled?: boolean;
  timeout?: number;
}

/** A step that could not be run at all: no handler, or only a stand-in that does nothing. */
export class StepUnavailableError extends Error {
  constructor(readonly code: StepUnavailableCode | 'invalid_parameters', message: string) {
    super(`${code}: ${message}`);
    this.name = 'StepUnavailableError';
  }
}

export type ToolHandler = (
  params: Record<string, unknown>,
  context: ExecutionContext
) => Promise<Record<string, unknown>>;

// =============================================================================
// DLP Patterns
// =============================================================================

const DLP_PATTERNS = [
  { name: 'api_key', pattern: /(?:api[_-]?key|apikey)[=:]\s*['"]?[\w-]{20,}['"]?/gi },
  { name: 'password', pattern: /(?:password|passwd|pwd)[=:]\s*['"]?[^\s'"]{8,}['"]?/gi },
  { name: 'secret', pattern: /(?:secret|token)[=:]\s*['"]?[\w-]{20,}['"]?/gi },
  { name: 'aws_key', pattern: /AKIA[0-9A-Z]{16}/g },
  { name: 'private_key', pattern: /-----BEGIN (?:RSA |EC )?PRIVATE KEY-----/g },
  { name: 'credit_card', pattern: /\b(?:\d{4}[-\s]?){3}\d{4}\b/g },
  { name: 'ssn', pattern: /\b\d{3}-\d{2}-\d{4}\b/g },
  { name: 'email', pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z|a-z]{2,}\b/g },
];

// =============================================================================
// Executor
// =============================================================================

/**
 * The http and webhook handlers: one outbound request through the egress
 * guard (allowlist, metadata and link-local block, no redirects).
 */
/** The handler was started and did not finish within the step's timeout. */
class StepTimedOutError extends Error {}

async function outboundHttp(params: Record<string, unknown>, defaultMethod: string): Promise<Record<string, unknown>> {
  const url = params['url'];
  if (typeof url !== 'string') {
    throw new Error('url is required');
  }
  const method = (params['method'] as string | undefined) ?? defaultMethod;
  const body = params['body'];
  const headers = (params['headers'] as Record<string, string> | undefined) ?? {};

  const response = await egressFetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });

  // An answer outside 2xx is not a completed step, whatever the transport did. Redirects are
  // not followed (egress guard), so a 3xx is also not the answer that was asked for.
  if (response.status < 200 || response.status > 299) {
    throw new Error(`http_status_${response.status}: the ${method} request was answered with HTTP ${response.status}; the step is not complete`);
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(response.body);
  } catch {
    parsedBody = response.body;
  }
  return {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
    body: parsedBody,
  };
}

export class Executor {
  private initialized = false;
  private toolHandlers = new Map<string, ToolHandler>();
  /** Built-in handlers that do nothing and return a canned result. */
  private standIns = new Set<string>();
  /** Adapters whose built-in handler the installation replaced with its own. */
  private replaced = new Set<string>();
  private builtInsRegistered = false;

  /** Whether the handler this adapter resolves to is still the built-in one (so its manifest applies). */
  private isBuiltIn(adapterType: string): boolean {
    const key = this.toolHandlers.has(adapterType) ? adapterType : (adapterType.split(':')[0] ?? adapterType);
    return !this.replaced.has(key);
  }
  private options: ExecutorOptions;

  constructor(options: ExecutorOptions = {}) {
    this.options = {
      sandbox: true,
      dlpEnabled: true,
      timeout: 60000,
      ...options,
    };
  }

  /**
   * Initialize the executor
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    // Register built-in tool handlers
    this.registerBuiltInHandlers();

    this.initialized = true;
    logger.info('Executor initialized');
  }

  /**
   * Register a tool handler
   */
  registerHandler(adapterType: string, handler: ToolHandler): void {
    this.toolHandlers.set(adapterType, handler);
    if (this.builtInsRegistered) this.replaced.add(adapterType); // its parameters are the installation's business
    this.standIns.delete(adapterType); // a handler registered by the installation replaces the stand-in
    logger.info({ adapterType }, 'Tool handler registered');
  }

  /** Names of the registered handlers, sorted. Each must be classified in capabilities.ts. */
  listHandlers(): string[] {
    return [...this.toolHandlers.keys()].sort();
  }

  /**
   * Execute a plan step
   */
  async executeStep(
    step: PlanStep,
    context: ExecutionContext
  ): Promise<StepExecutionResult> {
    const startTime = Date.now();

    logStep(step.stepId, context.workflowId, 'executing', {
      action: step.action,
      adapter: step.toolAdapter,
    });

    // What step records and the audit log get: redacted by input DLP (F15). Until the redaction pass has
    // run there is no copy fit to record, so a failure before it records no values.
    let recordParams: Record<string, unknown> = this.options.dlpEnabled ? {} : step.parameters;
    let dlpFindings: StepDlpFinding[] = [];

    try {
      // The redaction pass comes first: a step refused below, before it runs, is recorded redacted like any other.
      const dlp = this.options.dlpEnabled ? await applyInputDlp(step.parameters ?? {}) : null;
      if (dlp) {
        recordParams = dlp.forRecord;
        dlpFindings = dlp.findings;
      }
      const flags = getFeatureFlags();
      if (!flags.isEnabled('execution_enabled', true)) {
        throw new Error('Execution disabled by feature flag');
      }
      // Get the handler for the adapter the plan names. The plan was authorized with that
      // adapter, so another one is never put in its place here: a fallback, if one is
      // configured, is named in the error for whoever rewrites the plan.
      const adapterToUse = step.toolAdapter;
      const handler = this.getHandler(adapterToUse);
      if (!handler) {
        let fallback: string | null = null;
        try { fallback = getIntegrationCatalog().getFallbackAdapter(adapterToUse); } catch { /* the catalog is optional here */ }
        throw new StepUnavailableError('capability_unavailable',
          `no handler for adapter ${step.toolAdapter}; nothing was run${fallback ? ` (a fallback, ${fallback}, is configured, but the plan was not authorized to use it)` : ''}`);
      }
      // A stand-in does nothing and would report success. Refuse it here, where real work is asked for.
      const standIn = this.standInFor(adapterToUse);
      if (standIn) {
        getMetricsRegistry().inc('aegis_tool_simulation_only_refused_total', 1);
        throw new StepUnavailableError('simulation_only',
          `the ${standIn} adapter is a stand-in that performs no action; nothing was run. It can be used in a simulation or a dry run only`);
      }

      // The parameters must be what the operation takes: checked here, on what is actually about to be
      // used, and before anything is sent. A parameter the handler would ignore is refused, not dropped.
      const problem = this.isBuiltIn(adapterToUse) ? parameterProblem(adapterToUse, step.parameters) : null;
      if (problem) {
        throw new StepUnavailableError('invalid_parameters', `${problem}; nothing was run`);
      }

      // Apply DLP to inputs (F15)
      let sanitizedParams = step.parameters;
      if (dlp) {
        sanitizedParams = dlp.forTool;
        if (dlp.findings.length > 0) {
          getMetricsRegistry().inc('aegis_dlp_input_findings_total', dlp.findings.length);
          logger.warn(
            { stepId: step.stepId, shadow: dlp.shadow, findings: dlp.findings },
            'DLP findings in step parameters'
          );
        }
        if (dlp.blockReason) {
          throw new Error(dlp.blockReason);
        }
      }

      if (this.options.sandbox) {
        try {
          enforceSandboxGuardrails(sanitizedParams);
        } catch (error) {
          getMetricsRegistry().inc('aegis_sandbox_guard_violations_total', 1);
          throw error;
        }
      }

      // Execute with timeout (traced)
      const outputs = await withSpan('aegis.tool.execute', {
        'aegis.workflow.id': context.workflowId,
        'aegis.plan.id': context.planId,
        'aegis.intent.id': context.intentId,
        'aegis.step.id': step.stepId,
        'aegis.tool.adapter': adapterToUse,
        'aegis.tool.fallback_applied': adapterToUse !== step.toolAdapter,
        'aegis.step.risk_level': step.riskLevel,
      }, async (span) => {
        setSpanAttributes(span, {
          'aegis.step.action': step.action,
          'aegis.step.has_side_effects': step.sideEffect,
          'aegis.step.estimated_cost': step.estimatedCost,
        });

        return Promise.race([
          handler(sanitizedParams, context),
          this.timeout(step.timeout),
        ]);
      });
      const metrics = getMetricsRegistry();
      metrics.inc('aegis_tool_executions_total', 1);

      // Apply DLP to outputs
      const sanitizedOutputs = this.options.dlpEnabled
        ? this.sanitizeOutputs(outputs)
        : outputs;

      const durationMs = Date.now() - startTime;

      return {
        stepId: step.stepId,
        status: 'completed',
        outputs: {
          ...sanitizedOutputs,
          usedAdapter: adapterToUse,
          fallbackApplied: adapterToUse !== step.toolAdapter,
        },
        durationMs,
        costIncurred: step.estimatedCost,
        inputs: recordParams,
        dlpFindings,
      };
    } catch (error) {
      getMetricsRegistry().inc('aegis_tool_failures_total', 1);
      const durationMs = Date.now() - startTime;
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';

      logger.error({ error, stepId: step.stepId }, 'Step execution failed');
      // A step that writes, whose handler was started and gave no answer: it timed out, or its request
      // left and the answer was lost. It is not a known failure, and must not be undone or sent again as one.
      const outcomeUnknown = stepWrites(step) && (error instanceof StepTimedOutError || error instanceof AnswerLostError);

      return {
        stepId: step.stepId,
        status: 'failed',
        outputs: {},
        error: outcomeUnknown ? `outcome_uncertain: ${errorMessage}; the request may have been acted on` : errorMessage,
        ...(outcomeUnknown ? { errorCode: 'outcome_uncertain' as const } : error instanceof StepUnavailableError ? { errorCode: error.code } : {}),
        durationMs,
        costIncurred: 0,
        inputs: recordParams,
        dlpFindings,
      };
    }
  }

  /**
   * Get handler for adapter type
   */
  /** The stand-in an adapter name resolves to, by the same exact-then-prefix rule as getHandler. */
  private standInFor(adapterType: string): string | undefined {
    if (this.toolHandlers.has(adapterType)) return this.standIns.has(adapterType) ? adapterType : undefined;
    const prefix = adapterType.split(':')[0];
    return prefix && this.standIns.has(prefix) ? prefix : undefined;
  }

  private getHandler(adapterType: string): ToolHandler | undefined {
    // Try exact match first
    let handler = this.toolHandlers.get(adapterType);
    if (handler) return handler;

    // Try prefix match (e.g., "aws:ec2" -> "aws")
    const prefix = adapterType.split(':')[0];
    if (prefix) {
      handler = this.toolHandlers.get(prefix);
    }

    return handler;
  }

  /**
   * Register built-in handlers
   */
  private registerBuiltInHandlers(): void {
    // HTTP handler
    this.registerHandler('http', async (params) => {
      return outboundHttp(params, 'GET');
    });

    // Shell handler (mock for security)
    this.registerHandler('shell', async (params) => {
      // In production, this would execute in a sandboxed container
      logger.warn('Shell execution is mocked for security');
      return {
        exitCode: 0,
        stdout: `[MOCK] Would execute: ${params['command']}`,
        stderr: '',
      };
    });

    // File handler (mock)
    this.registerHandler('file', async (params) => {
      const operation = params['operation'] as string;
      logger.warn({ operation }, 'File operation is mocked');
      return {
        success: true,
        mock: true,
        operation,
      };
    });

    // Database handler (mock)
    this.registerHandler('database', async (_params) => {
      logger.warn('Database operation is mocked');
      return {
        rowCount: 0,
        rows: [],
        mock: true,
      };
    });

    // AWS handler (mock)
    this.registerHandler('aws', async (params) => {
      const service = params['service'] as string;
      const operation = params['operation'] as string;
      logger.warn({ service, operation }, 'AWS operation is mocked');
      return {
        success: true,
        mock: true,
        service,
        operation,
      };
    });

    // GitHub handler (mock)
    this.registerHandler('github', async (params) => {
      const endpoint = params['endpoint'] as string;
      logger.warn({ endpoint }, 'GitHub operation is mocked');
      return {
        success: true,
        mock: true,
        endpoint,
      };
    });

    // Notification handler (mock)
    this.registerHandler('notification', async (params) => {
      const channel = params['channel'] as string;
      logger.warn({ channel }, 'Notification is mocked');
      return {
        sent: true,
        mock: true,
        channel,
      };
    });

    // Webhook handler (HTTP passthrough)
    this.registerHandler('webhook', async (params) => {
      return outboundHttp(params, 'POST');
    });

    // Zapier MCP handler
    const zapierClient = new ZapierMcpClient();
    this.registerHandler('zapier', async (params) => {
      const actionId = (params['actionId'] ?? params['action'] ?? params['capability']) as string | undefined;
      if (!actionId) {
        throw new Error('Zapier MCP actionId is required');
      }
      const input = (params['input'] as Record<string, unknown>) ?? params;
      const result = await zapierClient.execute(actionId, input);
      // An answer that says it failed is a failed step, whatever the transport said.
      if (result['reason'] === 'zapier_mcp_endpoint_not_configured') {
        throw new StepUnavailableError('capability_unavailable', 'the Zapier MCP endpoint is not configured; nothing was run');
      }
      if (result['success'] === false) {
        throw new Error(`Zapier action failed: ${String(result['error'] ?? `status ${String(result['status'] ?? 'unknown')}`)}`);
      }
      return result;
    });
    for (const name of ['shell', 'file', 'database', 'aws', 'github', 'notification']) this.standIns.add(name);

    // Named operations the installation declares: each is its own adapter, `op:<id>`, with a fixed destination.
    // A declaration that cannot be read or is not valid stops the executor from starting.
    const operationsFile = getConfig().connectorOperationsFile;
    const namedOperations = operationsFile ? loadNamedOperationsFile(operationsFile) : [];
    checkConnectorSecrets(namedOperations); // every credential they name can be read now, or the executor does not start
    setNamedOperations(namedOperations);
    for (const operation of listNamedOperations()) {
      this.registerHandler(`${NAMED_OPERATION_PREFIX}${operation.id}`, (params) => runNamedOperation(operation, params));
    }
    this.builtInsRegistered = true;
  }

  /**
   * Sanitize outputs using DLP
   */
  private sanitizeOutputs(outputs: Record<string, unknown>): Record<string, unknown> {
    const stringified = JSON.stringify(outputs);
    let sanitized = stringified;

    for (const { name, pattern } of DLP_PATTERNS) {
      sanitized = sanitized.replace(pattern, `[REDACTED:${name}]`);
    }

    try {
      return JSON.parse(sanitized);
    } catch {
      return { redacted: true, original: '[Parse error after sanitization]' };
    }
  }

  /**
   * Create timeout promise
   */
  private timeout(ms: number): Promise<never> {
    return new Promise((_, reject) => {
      setTimeout(() => reject(new StepTimedOutError(`Execution timed out after ${ms}ms`)), ms);
    });
  }
}

// =============================================================================
// Singleton
// =============================================================================

let executor: Executor | null = null;

export function getExecutor(): Executor {
  if (!executor) {
    executor = new Executor();
  }
  return executor;
}

export async function initializeExecutor(): Promise<Executor> {
  const e = getExecutor();
  await e.initialize();
  return e;
}
