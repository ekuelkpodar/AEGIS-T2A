/**
 * AEGIS-T2A Policy Decision Point (F7)
 *
 * The single path by which the application asks OPA for a decision.
 * Fail closed: if OPA is unreachable, times out, answers with an HTTP error,
 * returns something that is not JSON, returns no result, or returns a result
 * that does not match the decision contract, the decision is DENY with rule
 * id `pdp-failure` and the failure recorded. There is no local fallback.
 *
 * Decision contract (what every AEGIS Rego `decision` rule returns):
 *   decision: "ALLOW" | "AWAIT_APPROVAL" | "DENY"
 *   reason:    string
 *   policy_id: string
 *   rule_id:   string
 *   rule_ids?: string[]
 * Other fields (approval_config, require_approval, ...) are passed through.
 */

import { z } from 'zod';
import { componentLogger } from './logger.js';
import { getConfig } from './config.js';

const logger = componentLogger('pdp');

export type PdpOutcome = 'ALLOW' | 'AWAIT_APPROVAL' | 'DENY';

export type PdpFailureKind =
  | 'invalid_path'
  | 'unreachable'
  | 'timeout'
  | 'http_error'
  | 'invalid_json'
  | 'undefined_result'
  | 'malformed_result';

/** Rule id reported for every decision the PDP makes because OPA failed. */
export const PDP_FAILURE_RULE_ID = 'pdp-failure';

export interface PdpDecision {
  outcome: PdpOutcome;
  reason: string;
  /** Policy package that decided; null when the PDP failed. */
  policyId: string | null;
  /** The revision of that policy, when it names one. */
  policyRevision?: string;
  ruleId: string;
  ruleIds: string[];
  /** Present when OPA could not give a valid decision. */
  failure?: { kind: PdpFailureKind; detail: string };
  /** The full validated result, including pass-through fields. */
  result?: Record<string, unknown>;
  evaluationMs: number;
}

export interface PolicyDecisionPoint {
  /**
   * Evaluate `policyPath` (a dotted package path ending in the rule, e.g.
   * "aegis.gateway.decision") against `input`. Never throws; failures are DENY.
   */
  decide(policyPath: string, input: unknown): Promise<PdpDecision>;
  /** Whether OPA answers its health endpoint. */
  checkHealth(): Promise<{ ok: boolean; detail: string }>;
  /**
   * Read a document that is not a decision (e.g. a rule catalog).
   * Throws PdpError when OPA fails or the document is undefined.
   */
  readData(path: string): Promise<unknown>;
  /**
   * Replace the base document at `segments` (e.g. ['aegis_registry', 'tenants', 'acme'])
   * with `value`. This is facts for policies to look up, never policy.
   * Throws PdpError when OPA does not confirm the write.
   */
  writeData(segments: readonly string[], value: unknown): Promise<void>;
}

export class PdpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PdpError';
  }
}

const DecisionResultSchema = z
  .object({
    // REQUIRE_APPROVAL is accepted as another spelling of AWAIT_APPROVAL and reported as AWAIT_APPROVAL.
    decision: z.enum(['ALLOW', 'AWAIT_APPROVAL', 'REQUIRE_APPROVAL', 'DENY']),
    reason: z.string(),
    policy_id: z.string().min(1),
    rule_id: z.string().min(1),
    rule_ids: z.array(z.string()).optional(),
  })
  .passthrough();

const POLICY_PATH = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)+$/;
const DATA_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface OpaPdpOptions {
  /** OPA base URL, e.g. http://localhost:8181 */
  url: string;
  /** Per-request timeout. */
  timeoutMs: number;
}

export class OpaPdp implements PolicyDecisionPoint {
  private readonly baseUrl: string;

  constructor(private readonly options: OpaPdpOptions) {
    this.baseUrl = options.url.replace(/\/+$/, '');
  }

  async decide(policyPath: string, input: unknown): Promise<PdpDecision> {
    const started = Date.now();
    const fail = (kind: PdpFailureKind, detail: string): PdpDecision => {
      logger.error({ policyPath, kind, detail }, 'Policy decision failed; denying');
      return {
        outcome: 'DENY',
        reason: `Policy decision unavailable (${kind}): ${detail}`,
        policyId: null,
        ruleId: PDP_FAILURE_RULE_ID,
        ruleIds: [PDP_FAILURE_RULE_ID],
        failure: { kind, detail },
        evaluationMs: Date.now() - started,
      };
    };

    if (!POLICY_PATH.test(policyPath)) {
      return fail('invalid_path', `"${policyPath}" is not a dotted policy path`);
    }

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/v1/data/${policyPath.replace(/\./g, '/')}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input }),
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        return fail('timeout', `no answer within ${this.options.timeoutMs} ms`);
      }
      const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : '';
      return fail('unreachable', `${error instanceof Error ? error.message : String(error)}${cause}`);
    }

    let body: unknown;
    try {
      const text = await response.text();
      if (!response.ok) {
        return fail('http_error', `HTTP ${response.status}: ${text.slice(0, 200)}`);
      }
      body = JSON.parse(text);
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        return fail('timeout', `no answer within ${this.options.timeoutMs} ms`);
      }
      return fail('invalid_json', error instanceof Error ? error.message : String(error));
    }

    if (typeof body !== 'object' || body === null || !('result' in body)) {
      return fail('undefined_result', `${policyPath} is undefined for this input`);
    }

    const parsed = DecisionResultSchema.safeParse((body as { result: unknown }).result);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
      return fail('malformed_result', issues.join('; '));
    }

    const result = parsed.data;
    return {
      outcome: result.decision === 'REQUIRE_APPROVAL' ? 'AWAIT_APPROVAL' : result.decision,
      reason: result.reason,
      policyId: result.policy_id,
      ...(typeof (result as Record<string, unknown>)['policy_revision'] === 'string'
        ? { policyRevision: (result as Record<string, unknown>)['policy_revision'] as string }
        : {}),
      ruleId: result.rule_id,
      ruleIds: result.rule_ids ?? [result.rule_id],
      result,
      evaluationMs: Date.now() - started,
    };
  }

  async readData(path: string): Promise<unknown> {
    if (!POLICY_PATH.test(path)) {
      throw new PdpError(`"${path}" is not a dotted policy path`);
    }
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/v1/data/${path.replace(/\./g, '/')}`, {
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
    } catch (error) {
      throw new PdpError(`OPA unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) {
      throw new PdpError(`OPA answered HTTP ${response.status}`);
    }
    const body = (await response.json().catch(() => null)) as { result?: unknown } | null;
    if (!body || !('result' in body)) {
      throw new PdpError(`${path} is undefined`);
    }
    return body.result;
  }

  async writeData(segments: readonly string[], value: unknown): Promise<void> {
    if (segments.length === 0 || segments.some((s) => !DATA_SEGMENT.test(s))) {
      throw new PdpError('A data path segment must be letters, digits, ".", "_" or "-"');
    }
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/v1/data/${segments.map(encodeURIComponent).join('/')}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(value),
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
    } catch (error) {
      throw new PdpError(`OPA unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) {
      throw new PdpError(`OPA answered HTTP ${response.status} to a data write`);
    }
  }

  async checkHealth(): Promise<{ ok: boolean; detail: string }> {
    try {
      const response = await fetch(`${this.baseUrl}/health`, {
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
      return { ok: response.ok, detail: `HTTP ${response.status}` };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }
}

// =============================================================================
// Singleton
// =============================================================================

let pdp: PolicyDecisionPoint | null = null;

/** Use `instance` as the application's decision point. */
export function setPolicyDecisionPoint(instance: PolicyDecisionPoint): void {
  pdp = instance;
}

/** The application's decision point; created from OPA_URL/OPA_TIMEOUT_MS on first use. */
export function getPolicyDecisionPoint(): PolicyDecisionPoint {
  if (!pdp) {
    const config = getConfig();
    pdp = new OpaPdp({ url: config.opaUrl, timeoutMs: config.opaTimeoutMs });
  }
  return pdp;
}

/** Forget the decision point (tests). */
export function resetPolicyDecisionPoint(): void {
  pdp = null;
}
