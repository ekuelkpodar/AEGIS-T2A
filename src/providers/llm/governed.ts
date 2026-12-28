/**
 * The gate in front of model calls (Enterprise M3, M7).
 *
 * Intent parsing, planning and the app builder each send a prompt to the configured model. Before the
 * request is built, the call is described by the server, put to the `aegis.model` policy, and made only
 * on an ALLOW; no answer from the policy engine means no call. Every attempt, made or refused, is
 * recorded as one signed audit event that names the provider, the model, the purpose, the caller and the
 * decision. The ledger keeps hashes of an event's inputs and outputs, not their text; what is hashed
 * here is the description, the size of the prompt and the token counts the provider reported, never the
 * prompt or the completion.
 */

import { getAuditLedger } from '../../audit/index.js';
import { getConfig } from '../../core/config.js';
import { getPolicyDecisionPoint, type PolicyDecisionPoint } from '../../core/pdp.js';
import { ActorType, EventType } from '../../core/types.js';
import type { LLMCompletionOptions, LLMCompletionResult, LLMProvider } from './index.js';

export const MODEL_POLICY_PATH = 'aegis.model.decision';

export type ModelCallPurpose = 'intent' | 'plan' | 'build';

/** Who the call is made for. Taken from the stored intent or the verified caller, never from model text. */
export interface ModelCallContext {
  purpose: ModelCallPurpose;
  actorId: string;
  intentId?: string;
}

export class ModelCallRefusedError extends Error {
  constructor(public readonly code: 'policy_denied' | 'policy_unavailable', message: string, public readonly ruleId?: string) {
    super(message);
    this.name = 'ModelCallRefusedError';
  }
}

/** Send `options` to `provider` if the policy allows it, and record the attempt either way. */
export async function governedComplete(
  provider: LLMProvider,
  options: LLMCompletionOptions,
  context: ModelCallContext,
  pdp: PolicyDecisionPoint = getPolicyDecisionPoint(),
): Promise<LLMCompletionResult> {
  const call = {
    provider: provider.name,
    model: options.model ?? 'provider-default',
    purpose: context.purpose,
    approved_models: getConfig().approvedModels,
  };
  const decision = await pdp.decide(MODEL_POLICY_PATH, { call });
  const allowed = decision.outcome === 'ALLOW' && !decision.failure;

  let result: LLMCompletionResult | undefined;
  let threw: unknown;
  if (allowed) {
    try { result = await provider.complete(options); } catch (error) { threw = error; }
  }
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
    outputs: { made: allowed, answered: result !== undefined, model: result?.model ?? null, usage: result?.usage ?? null },
    success: result !== undefined,
    ...(result === undefined ? { errorCode: decision.failure ? 'policy_unavailable' : !allowed ? 'policy_denied' : 'model_error' } : {}),
    policyDecision: `${decision.policyId ?? 'none'}${decision.policyRevision ? `@${decision.policyRevision}` : ''}/${decision.ruleId}/${decision.failure ? 'UNAVAILABLE' : decision.outcome}`,
  });

  if (threw !== undefined) throw threw;
  if (decision.failure) throw new ModelCallRefusedError('policy_unavailable', 'The policy engine gave no decision, so no request was sent to the model');
  if (!allowed) throw new ModelCallRefusedError('policy_denied', decision.reason, decision.ruleId);
  return result!;
}
