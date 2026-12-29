/**
 * AEGIS-T2A Logger
 *
 * Structured logging with context propagation for observability.
 */

import pino from 'pino';
import { isSecretKey, REDACTED, redactText } from '../release/redact.js';

// =============================================================================
// Logger Configuration
// =============================================================================

const isDevelopment = process.env['NODE_ENV'] !== 'production';

/**
 * What is logged, with secrets taken out: values under secret-looking names, and secret-looking text anywhere
 * (an error's message and stack included). Applied by the logger itself to every line, so that it does not
 * depend on each caller remembering. Only plain objects and arrays are walked, to a fixed depth; anything
 * else (a socket, a request) is left to the serializers, as before.
 */
export function redactForLog(value: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === 'string') return redactText(value);
  if (value === null || typeof value !== 'object' || depth > 8) return value;
  if (seen.has(value)) return value;
  seen.add(value);
  // The serializer's result is not a plain object; its own fields (type, message, stack, and any others) are copied into one.
  if (value instanceof Error) return redactForLog(Object.assign({}, pino.stdSerializers.err(value)), depth + 1, seen);
  if (Array.isArray(value)) return value.map((v) => redactForLog(v, depth + 1, seen));
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    // A number under such a name is a count (tokens used), not a secret; it stays.
    out[key] = isSecretKey(key) && (typeof v === 'string' || (typeof v === 'object' && v !== null)) ? REDACTED : redactForLog(v, depth + 1, seen);
  }
  return out;
}

/** The logger options that do the redaction; exported so that a test can show they are what the logger uses. */
export const logRedaction = {
  formatLog: (object: Record<string, unknown>): Record<string, unknown> => redactForLog(object) as Record<string, unknown>,
  logMethod(this: pino.Logger, args: Parameters<pino.LogFn>, method: pino.LogFn): void {
    method.apply(this, args.map((arg) => (typeof arg === 'string' ? redactText(arg) : arg)) as Parameters<pino.LogFn>);
  },
};

export const logger = pino({
  level: process.env['LOG_LEVEL'] ?? (isDevelopment ? 'debug' : 'info'),
  transport: isDevelopment
    ? {
        target: 'pino-pretty',
        options: {
          colorize: true,
          translateTime: 'SYS:standard',
          ignore: 'pid,hostname',
        },
      }
    : undefined,
  base: {
    service: 'aegis-t2a',
    version: process.env['npm_package_version'] ?? '0.1.0',
  },
  formatters: {
    level: (label) => ({ level: label }),
    log: logRedaction.formatLog,
  },
  hooks: { logMethod: logRedaction.logMethod },
  // Call sites log `{ error }`; without this, an Error under that key is
  // written as {} plus its name, losing the message and stack.
  serializers: {
    // The redaction above has already turned an Error into its plain form (type, message, stack) before this
    // runs; serializing that form again would lose its type.
    error: (value: unknown) => (value instanceof Error ? pino.stdSerializers.err(value) : value),
    err: (value: unknown) => (value instanceof Error ? pino.stdSerializers.err(value) : value),
  },
  timestamp: () => `,"timestamp":"${new Date().toISOString()}"`,
});

// =============================================================================
// Child Loggers
// =============================================================================

export type LogContext = {
  intentId?: string;
  planId?: string;
  workflowId?: string;
  stepId?: string;
  userId?: string;
  component?: string;
  traceId?: string;
  spanId?: string;
};

/**
 * Create a child logger with context
 */
export function createLogger(context: LogContext): pino.Logger {
  return logger.child(context);
}

/**
 * Create a component-specific logger
 */
export function componentLogger(component: string): pino.Logger {
  return createLogger({ component });
}

// =============================================================================
// Convenience Functions
// =============================================================================

/**
 * Log an intent processing event
 */
export function logIntent(
  intentId: string,
  action: string,
  data?: Record<string, unknown>
): void {
  logger.info({ intentId, action, ...data }, `Intent: ${action}`);
}

/**
 * Log a plan event
 */
export function logPlan(
  planId: string,
  action: string,
  data?: Record<string, unknown>
): void {
  logger.info({ planId, action, ...data }, `Plan: ${action}`);
}

/**
 * Log a workflow event
 */
export function logWorkflow(
  workflowId: string,
  action: string,
  data?: Record<string, unknown>
): void {
  logger.info({ workflowId, action, ...data }, `Workflow: ${action}`);
}

/**
 * Log a step execution event
 */
export function logStep(
  stepId: string,
  workflowId: string,
  action: string,
  data?: Record<string, unknown>
): void {
  logger.info({ stepId, workflowId, action, ...data }, `Step: ${action}`);
}

/**
 * Log a security event
 */
export function logSecurity(
  event: string,
  data: Record<string, unknown>
): void {
  logger.warn({ event, security: true, ...data }, `Security: ${event}`);
}

/**
 * Log an error with context
 */
export function logError(
  error: Error,
  context: Record<string, unknown>
): void {
  logger.error(
    {
      err: {
        message: error.message,
        name: error.name,
        stack: error.stack,
      },
      ...context,
    },
    `Error: ${error.message}`
  );
}

/**
 * Log a policy violation
 */
export function logPolicyViolation(
  ruleId: string,
  context: Record<string, unknown>
): void {
  logger.warn(
    { ruleId, policyViolation: true, ...context },
    `Policy violation: ${ruleId}`
  );
}

/**
 * Log an anomaly detection
 */
export function logAnomaly(
  anomalyType: string,
  severity: 'low' | 'medium' | 'high',
  data: Record<string, unknown>
): void {
  const logData = { anomalyType, severity, anomaly: true, ...data };
  const message = `Anomaly: ${anomalyType}`;
  if (severity === 'high') {
    logger.error(logData, message);
  } else if (severity === 'medium') {
    logger.warn(logData, message);
  } else {
    logger.info(logData, message);
  }
}

// =============================================================================
// Request Logging
// =============================================================================

/**
 * Create a request logger middleware context
 */
export function requestLogger(requestId: string, method: string, path: string): pino.Logger {
  return logger.child({ requestId, method, path });
}

export default logger;
