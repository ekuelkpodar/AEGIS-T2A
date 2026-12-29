/**
 * Connector manifests for the executor's live handlers (Enterprise M3).
 *
 * A manifest says what an adapter's operations are, what parameters each
 * takes, and whether it reads or writes. Two things use it:
 *
 *  - the executor validates a step's actual parameters against the
 *    operation's schema just before the handler is called, and refuses
 *    parameters the handler would silently ignore;
 *  - the step gate takes the effect from here, so a step that calls a
 *    writing operation is put to the policy as a write even when the plan
 *    labels it a read.
 *
 * The shape is the release adapter's (`ConnectorManifest`), with a
 * parameter schema per operation. `zapier` is listed at `planned` maturity:
 * it is not verified against any endpoint and its actions are not
 * enumerable here, so its one operation is a write to anywhere, which is
 * what the policy needs to know about it.
 */
import { z } from 'zod';
import type { ConnectorManifest, ConnectorOperation } from '../release/adapter.js';
import type { PlanStep } from '../core/types.js';
import { isNamedOperationAdapter, namedManifest } from './named-operations.js';

export interface StepOperation extends ConnectorOperation {
  parameters: z.ZodType<Record<string, unknown>>;
}
export interface StepConnectorManifest extends Omit<ConnectorManifest, 'operations'> {
  operations: StepOperation[];
  /** True when the adapter can reach any allowed destination, as opposed to named operations with a fixed one. */
  generic: boolean;
  /** For a named operation that authenticates: the secret's name and the header it is sent in. Never a value. */
  credential?: { secret: string; header: string };
  /** Which operation a step's parameters select. */
  select(parameters: Record<string, unknown>): string;
}

const READ_METHODS = ['GET', 'HEAD'] as const;
const WRITE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;
const url = z.string().refine((value) => /^https?:\/\//i.test(value), 'must be an http or https URL');
const headers = z.record(z.string(), z.string()).optional();
const upper = (value: unknown) => (typeof value === 'string' ? value.toUpperCase() : value);

const DESTINATIONS = 'Hosts on the installation\'s egress allowlist (SANDBOX_ALLOWED_DOMAINS); loopback and private ranges only when explicitly allowed; never cloud metadata addresses';
const SHARED = {
  version: '1.0.0', owner: 'platform-engineering', maturity: 'local_integration_tested' as const, executionModes: ['live' as const],
  allowedDestinations: DESTINATIONS, dataClasses: ['unclassified'], requiredScopes: [],
  reconciliation: 'None: the adapter cannot tell whether a request that timed out was applied',
  verification: 'The answer must be 2xx; the body is not checked',
  compensation: 'Only what the plan gives as the step\'s compensation action',
  contractTests: ['tests/security/egress.test.ts'],
};

export const HTTP_MANIFEST: StepConnectorManifest = {
  id: 'http', generic: true, ...SHARED,
  operations: [
    {
      operationId: 'http.read', effect: 'read', providerIdempotency: true, timeoutMs: 30_000, description: 'GET or HEAD a URL',
      parameters: z.object({ url, method: z.preprocess(upper, z.enum(READ_METHODS)).optional(), headers }).strict(),
    },
    {
      operationId: 'http.write', effect: 'write', providerIdempotency: false, timeoutMs: 30_000, description: 'POST, PUT, PATCH or DELETE to a URL',
      parameters: z.object({ url, method: z.preprocess(upper, z.enum(WRITE_METHODS)), headers, body: z.unknown().optional() }).strict(),
    },
  ],
  select: (parameters) => ((WRITE_METHODS as readonly unknown[]).includes(upper(parameters['method'])) ? 'http.write' : 'http.read'),
};

export const WEBHOOK_MANIFEST: StepConnectorManifest = {
  id: 'webhook', generic: true, ...SHARED,
  operations: [
    {
      operationId: 'webhook.invoke', effect: 'write', providerIdempotency: false, timeoutMs: 30_000, description: 'POST (or another writing method) to a webhook URL',
      parameters: z.object({ url, method: z.preprocess(upper, z.enum(WRITE_METHODS)).optional(), headers, body: z.unknown().optional() }).strict(),
    },
  ],
  select: () => 'webhook.invoke',
};

const actionName = (parameters: Record<string, unknown>) => parameters['actionId'] ?? parameters['action'] ?? parameters['capability'];

export const ZAPIER_MANIFEST: StepConnectorManifest = {
  id: 'zapier', generic: true, ...SHARED, maturity: 'planned',
  allowedDestinations: 'Whatever the configured Zapier MCP endpoint can reach; not constrained here',
  verification: 'An answer that says success: false fails the step; nothing else is checked',
  contractTests: [],
  operations: [
    {
      operationId: 'zapier.execute', effect: 'write', providerIdempotency: false, timeoutMs: 30_000,
      description: 'Run a Zapier action by name. What it does is not known here, so it is treated as a write.',
      parameters: z.object({}).passthrough().refine((p) => typeof actionName(p) === 'string' && actionName(p) !== '', 'actionId (or action, or capability) must name the Zapier action'),
    },
  ],
  select: () => 'zapier.execute',
};

const MANIFESTS: readonly StepConnectorManifest[] = [HTTP_MANIFEST, WEBHOOK_MANIFEST, ZAPIER_MANIFEST];

/** The manifest for an adapter name, by the executor's exact-then-prefix rule. */
export function manifestFor(toolAdapter: string): StepConnectorManifest | undefined {
  // A named operation is matched by its whole name; `op:` has no manifest of its own to fall back to.
  if (isNamedOperationAdapter(toolAdapter)) return namedManifest(toolAdapter);
  return MANIFESTS.find((m) => m.id === toolAdapter) ?? MANIFESTS.find((m) => m.id === toolAdapter.split(':')[0]);
}

/** The operation a step's parameters select, or undefined when the adapter has no manifest. */
export function operationFor(toolAdapter: string, parameters: Record<string, unknown>): StepOperation | undefined {
  const manifest = manifestFor(toolAdapter);
  if (!manifest) return undefined;
  const id = manifest.select(parameters);
  return manifest.operations.find((o) => o.operationId === id);
}

/** Whether a step writes through a generic adapter: one that can reach any allowed destination. */
export function isGenericWrite(toolAdapter: string, parameters: Record<string, unknown>): boolean {
  return manifestFor(toolAdapter)?.generic === true && operationFor(toolAdapter, parameters)?.effect === 'write';
}

/** Why these parameters are not what the operation takes, or null. Never echoes a value. */
/**
 * Whether a step writes: the plan says so, or the operation it calls is a write by its own manifest. A plan
 * (which a model may have written) that labels a writing operation as a read does not make it one.
 */
export function stepWrites(step: Pick<PlanStep, 'sideEffect' | 'toolAdapter' | 'parameters'>): boolean {
  if (step.sideEffect === true) return true;
  try { return operationFor(step.toolAdapter, step.parameters ?? {})?.effect === 'write'; } catch { return false; }
}

export function parameterProblem(toolAdapter: string, parameters: Record<string, unknown>): string | null {
  const operation = operationFor(toolAdapter, parameters);
  if (!operation) return null;
  const parsed = operation.parameters.safeParse(parameters);
  if (parsed.success) return null;
  const issues = parsed.error.issues.map((i) => {
    const keys = (i as { keys?: string[] }).keys;
    return keys?.length ? `unrecognized parameter(s): ${keys.join(', ')}` : `${i.path.join('.') || '(parameters)'}: ${i.message}`;
  });
  return `${operation.operationId}: ${issues.join('; ')}`;
}
