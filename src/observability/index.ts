/**
 * OpenTelemetry setup and helpers.
 */

import { diag, DiagConsoleLogger, DiagLogLevel, trace, SpanStatusCode, type Span, type Attributes } from '@opentelemetry/api';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { getConfig } from '../core/config.js';
import { componentLogger } from '../core/logger.js';
import { redactText } from '../release/redact.js';

const logger = componentLogger('observability');

let sdk: NodeSDK | null = null;

const REDACTION_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  { name: 'api_key', pattern: /(?:api[_-]?key|apikey|token)[=:]\s*['"]?[\w-]{16,}['"]?/gi },
  { name: 'password', pattern: /(?:password|passwd|pwd)[=:]\s*['"]?[^\s'"]{8,}['"]?/gi },
  { name: 'private_key', pattern: /-----BEGIN (?:RSA |EC )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC )?PRIVATE KEY-----/g },
  { name: 'email', pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z|a-z]{2,}\b/g },
];

/**
 * Query parameters whose values are taken out of the URLs that automatic HTTP instrumentation puts on spans, for
 * requests this program makes and requests it receives. The instrumentation's own list covers a few signed-URL
 * names only.
 */
export const REDACTED_QUERY_PARAMS = [
  'token', 'access_token', 'refresh_token', 'id_token', 'api_key', 'apikey', 'api-key', 'key', 'password', 'passwd', 'pwd', 'secret', 'client_secret',
  'code', 'auth', 'authorization', 'credential', 'sig', 'signature', 'Signature', 'AWSAccessKeyId', 'X-Amz-Signature', 'X-Amz-Credential', 'X-Amz-Security-Token', 'X-Goog-Signature',
];

/** How automatic instrumentation is set up; exported so that a test starts tracing the way the program does. */
export function autoInstrumentationOptions(): Parameters<typeof getNodeAutoInstrumentations>[0] {
  return { '@opentelemetry/instrumentation-http': { redactedQueryParams: REDACTED_QUERY_PARAMS, redactedQueryParamsServer: REDACTED_QUERY_PARAMS } };
}

export function initializeObservability(): void {
  if (sdk) return;

  const config = getConfig();
  const enabled = config.otelEnabled || Boolean(config.otelEndpoint);

  if (!enabled) {
    logger.info('OpenTelemetry disabled');
    return;
  }

  diag.setLogger(new DiagConsoleLogger(), DiagLogLevel.ERROR);

  const resource = resourceFromAttributes({
    [ATTR_SERVICE_NAME]: config.otelServiceName,
    [ATTR_SERVICE_VERSION]: '0.1.0',
  });

  const traceExporter = config.otelEndpoint
    ? new OTLPTraceExporter({ url: config.otelEndpoint })
    : undefined;

  sdk = new NodeSDK({
    resource,
    traceExporter,
    instrumentations: [getNodeAutoInstrumentations(autoInstrumentationOptions())],
  });

  sdk.start();
  logger.info({ otelEndpoint: config.otelEndpoint }, 'OpenTelemetry initialized');
}

export async function shutdownObservability(): Promise<void> {
  if (!sdk) return;
  await sdk.shutdown();
  sdk = null;
  logger.info('OpenTelemetry shutdown complete');
}

export function getTracer(name: string = 'aegis-t2a') {
  return trace.getTracer(name);
}

export async function withSpan<T>(
  name: string,
  attributes: Record<string, unknown>,
  fn: (span: Span) => Promise<T>
): Promise<T> {
  const tracer = getTracer();
  return tracer.startActiveSpan(name, { attributes: sanitizeAttributes(attributes) }, async (span: Span): Promise<T> => {
    try {
      const result = await fn(span);
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (error) {
      // An error's text can carry what a tool or a remote service said. A span leaves the process, so the text
      // is redacted first; the stack repeats the message and is redacted with it.
      const thrown = error instanceof Error ? error : new Error(String(error));
      const message = redact(thrown.message);
      span.recordException({ name: thrown.name, message, ...(thrown.stack ? { stack: redact(thrown.stack) } : {}) });
      span.setStatus({ code: SpanStatusCode.ERROR, message });
      throw error;
    } finally {
      span.end();
    }
  });
}

export function setSpanAttributes(span: Span, attributes: Record<string, unknown>): void {
  span.setAttributes(sanitizeAttributes(attributes));
}

/**
 * Keep only values OpenTelemetry accepts as attributes (string, number,
 * boolean, or homogeneous arrays of those), redacting strings. Anything else
 * (undefined, null, objects) is dropped rather than passed through.
 */
function sanitizeAttributes(attributes: Record<string, unknown>): Attributes {
  const sanitized: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (typeof value === 'string') {
      sanitized[key] = redact(value);
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      sanitized[key] = value;
    } else if (Array.isArray(value) && value.every((v) => typeof v === 'string')) {
      sanitized[key] = value.map((v: string) => redact(v));
    } else if (
      Array.isArray(value) &&
      (value.every((v) => typeof v === 'number') || value.every((v) => typeof v === 'boolean'))
    ) {
      sanitized[key] = value as number[] | boolean[];
    }
  }
  return sanitized;
}

function redact(value: string): string {
  let redacted = value;
  for (const pattern of REDACTION_PATTERNS) {
    redacted = redacted.replace(pattern.pattern, `[REDACTED:${pattern.name}]`);
  }
  // And what those patterns leave: bearer tokens, short values after a secret-looking word, access key ids, JWTs.
  return redactText(redacted);
}
