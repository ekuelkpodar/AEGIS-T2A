/**
 * The gate in front of model calls (Enterprise M3, M7).
 *
 * Intent parsing, planning and the app builder each send a prompt to the configured model. Before the
 * request is built, the call is described by the server, put to the `aegis.model` policy, and made only
 * on an ALLOW; no answer from the policy engine means no call. A completion from the prompt cache is
 * decided the same way, and every completion handed back has passed the output guardrails. Every attempt,
 * made, refused or answered from the cache, is
 * recorded as one signed audit event that names the provider, the model, the purpose, the caller and the
 * decision. The ledger keeps hashes of an event's inputs and outputs, not their text; what is hashed
 * here is the description, the size of the prompt and the token counts the provider reported, never the
 * prompt or the completion.
 */

import { getAuditLedger } from '../../audit/index.js';
import { getConfig } from '../../core/config.js';
import { getPolicyDecisionPoint, type PolicyDecisionPoint } from '../../core/pdp.js';
import { ActorType, EventType } from '../../core/types.js';
import { LLMSafetyError, applyOutputGuardrails, reportUsage, type LLMCompletionOptions, type LLMCompletionResult, type LLMProvider, type OutputGuardrailVerdict } from './index.js';
import { getCachedCompletion } from './prompt-cache.js';
import { queryOne } from '../../core/database.js';
import { logger } from '../../core/logger.js';
import { recordModelUsage, tokensUsedOn } from './usage.js';
import { recordModelCall } from './calls.js';
import { getPrincipal } from '../../release/store.js';
import { getTenantPolicy } from '../../release/tenant-policy.js';

export const MODEL_POLICY_PATH = 'aegis.model.decision';

export type ModelCallPurpose = 'intent' | 'plan' | 'build';

/** Who the call is made for. Taken from the stored intent or the verified caller, never from model text. */
export interface ModelCallContext {
  purpose: ModelCallPurpose;
  actorId: string;
  intentId?: string;
  /** The prompt cache name to look under. Left out: the cache is not used. */
  cacheModel?: string;
}

export class ModelCallRefusedError extends Error {
  constructor(public readonly code: 'policy_denied' | 'policy_unavailable', message: string, public readonly ruleId?: string) {
    super(message);
    this.name = 'ModelCallRefusedError';
  }
}

/**
 * The tenant the call is made for: the tenant of the stored intent, or else of the caller as a registered
 * principal. None when there is neither, as in a single-tenant installation, and for
 * an installation operator. Read from stored state; nothing in the prompt or the request can name a tenant.
 */
function tenantOfCall(context: ModelCallContext): string | null {
  const ofIntent = context.intentId
    ? queryOne<{ tenant_id: string | null }>('SELECT tenant_id FROM intents WHERE intent_id = ?', [context.intentId])?.tenant_id ?? null
    : null;
  return ofIntent ?? getPrincipal(context.actorId)?.tenantId ?? null;
}

export type GovernedCompletion = LLMCompletionResult & { fromCache: boolean };

/**
 * Hand back a completion for `options` if the policy allows the call, and record the attempt either way.
 * The completion comes from the prompt cache when `context.cacheModel` is given and holds one, otherwise
 * from `provider`; in both cases it has passed the output guardrails before it is returned.
 */
export async function governedComplete(
  provider: LLMProvider,
  options: LLMCompletionOptions,
  context: ModelCallContext,
  pdp: PolicyDecisionPoint = getPolicyDecisionPoint(),
): Promise<GovernedCompletion> {
  const tenantId = tenantOfCall(context);
  const tenantPolicy = tenantId ? getTenantPolicy(tenantId) : null;
  const call = {
    provider: provider.name,
    model: options.model ?? 'provider-default',
    purpose: context.purpose,
    approved_models: getConfig().approvedModels,
    tenant_approved_models: tenantPolicy?.approvedModels ?? [],
    // The day's measured total and the tenant's own limit. Left out for a call made for no tenant.
    ...(tenantId && tenantPolicy ? { tenant_usage: { tokens_today: tokensUsedOn(tenantId), daily_limit: tenantPolicy.dailyTokenLimit } } : {}),
  };
  const decision = await pdp.decide(MODEL_POLICY_PATH, { call });
  const allowed = decision.outcome === 'ALLOW' && !decision.failure;

  let result: LLMCompletionResult | undefined;
  let threw: unknown;
  let fromCache = false;
  let guardrails: OutputGuardrailVerdict | 'not_reached' = 'not_reached';
  let blocked = false;
  let usage: LLMCompletionResult['usage'] | null = null;
  let sent = false; // a request went to the provider, whether or not an answer came
  let answeredModel: string | null = null;
  if (allowed) {
    try {
      const cached = context.cacheModel ? getCachedCompletion(context.cacheModel, options) : null;
      fromCache = cached !== null;
      if (!cached) sent = true;
      const raw: LLMCompletionResult = cached ? { content: cached.content, model: cached.model } : await provider.complete(options);
      if (!cached) answeredModel = raw.model;
      usage = raw.usage ?? null;
      if (!cached) {
        await reportUsage(options, raw);
        // The measured totals for the call's tenant. A failure to count does not take the completion away.
        try { recordModelUsage({ tenantId, provider: call.provider, model: raw.model, purpose: call.purpose, usage: raw.usage ?? null }); } catch (error) { logger.error({ error }, 'Model usage was not recorded'); }
      }
      const checked = await applyOutputGuardrails(raw).catch((error) => { blocked = error instanceof LLMSafetyError; throw error; });
      guardrails = checked.verdict;
      result = checked.result;
    } catch (error) { threw = error; }
  }
  const policyDecision = `${decision.policyId ?? 'none'}${decision.policyRevision ? `@${decision.policyRevision}` : ''}/${decision.ruleId}/${decision.failure ? 'UNAVAILABLE' : decision.outcome}`;
  if (sent) {
    // One row for the request that was sent. A failure to write it does not take the completion away.
    try {
      recordModelCall({
        tenantId, provider: call.provider, model: answeredModel ?? call.model, purpose: call.purpose, actorId: context.actorId, intentId: context.intentId,
        outcome: result !== undefined ? 'answered' : blocked ? 'blocked' : 'no_answer', usage: usage ?? null, messages: options.messages, policyDecision,
      });
    } catch (error) { logger.error({ error }, 'The model call was not added to the call ledger'); }
  }
  const errorCode = decision.failure ? 'policy_unavailable' : !allowed ? 'policy_denied' : blocked ? 'output_blocked' : 'model_error';
  await getAuditLedger().record({
    eventType: EventType.MODEL_CALLED,
    intentId: context.intentId,
    actorId: context.actorId,
    actorType: ActorType.USER,
    action: `model_call:${call.purpose}`,
    targetResource: `${call.provider}:${call.model}`,
    inputs: {
      call: { provider: call.provider, model: call.model, purpose: call.purpose },
      messages: options.messages.length,
      promptCharacters: options.messages.reduce((n, m) => n + m.content.length, 0),
    },
    outputs: { made: allowed && !fromCache, fromCache, answered: result !== undefined, model: result?.model ?? null, usage, guardrails: blocked ? 'blocked' : guardrails },
    success: result !== undefined,
    ...(result === undefined ? { errorCode } : {}),
    policyDecision,
  });

  if (threw !== undefined) throw threw;
  if (decision.failure) throw new ModelCallRefusedError('policy_unavailable', 'The policy engine gave no decision, so no request was sent to the model');
  if (!allowed) throw new ModelCallRefusedError('policy_denied', decision.reason, decision.ruleId);
  return { ...result!, fromCache };
}
