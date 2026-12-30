/**
 * A ledger of model calls, one row per request sent to a provider (Enterprise M7).
 *
 * The audit event for a model call keeps hashes; the per-day totals keep no
 * call apart from another. This keeps each sent request as a row that can be
 * read back: who it was for, which stored intent, the provider and model, the
 * token counts the provider reported (or that it reported none), a digest of
 * the prompt's system messages and the stored intent's classification. No
 * prompt text and no reply is kept. A call the policy refused or the prompt
 * cache answered sent nothing and has no row.
 *
 * Decided in docs/enterprise/adr/0008-model-call-ledger.md.
 */
import { z } from 'zod';
import { createHash, randomUUID } from 'node:crypto';
import { execute, queryAll, queryOne } from '../../core/database.js';
import type { LLMMessage } from './index.js';
import type { ModelUsageRow } from './usage.js';
import { priceUsage, type RowCost } from './rate-card.js';

export type ModelCallOutcome = 'answered' | 'blocked' | 'no_answer';

export interface ModelCall {
  callId: string;
  at: string;
  provider: string;
  /** The model the provider said answered, or the one asked for when no answer came. */
  model: string;
  purpose: string;
  actorId: string;
  intentId: string | null;
  /** answered: a completion came back and passed the output checks. blocked: one came back and was withheld. no_answer: the request was sent and failed. */
  outcome: ModelCallOutcome;
  /** Null: the provider reported no counts for this call. Never a guess. */
  inputTokens: number | null;
  outputTokens: number | null;
  /** sha256 of the system messages as sent, or null when there were none. */
  promptTemplateDigest: string | null;
  /** The stored intent's sensitivity, or null when the call was for no stored intent. */
  dataClassification: string | null;
  policyDecision: string;
}

const key = (tenantId: string | null): string => tenantId ?? '';

/** A digest of the system messages, in order. The user's and the model's messages are not part of it. */
export function promptTemplateDigest(messages: readonly LLMMessage[]): string | null {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content);
  if (system.length === 0) return null;
  return `sha256:${createHash('sha256').update(JSON.stringify(system)).digest('hex')}`;
}

/** `tenantId` and `intentId` come from stored state as the gate resolved them, never from the prompt. */
export function recordModelCall(entry: {
  tenantId: string | null; provider: string; model: string; purpose: string; actorId: string; intentId?: string | undefined;
  outcome: ModelCallOutcome; usage: { inputTokens: number; outputTokens: number } | null; messages: readonly LLMMessage[]; policyDecision: string; at?: Date;
}): string {
  const callId = `mcall_${randomUUID()}`;
  const at = (entry.at ?? new Date()).toISOString();
  const counted = entry.usage !== null && Number.isSafeInteger(entry.usage.inputTokens) && Number.isSafeInteger(entry.usage.outputTokens)
    && entry.usage.inputTokens >= 0 && entry.usage.outputTokens >= 0;
  const classification = entry.intentId
    ? queryOne<{ sensitivity: string | null }>('SELECT sensitivity FROM intents WHERE intent_id = ?', [entry.intentId])?.sensitivity ?? null
    : null;
  execute(
    `INSERT INTO model_calls (call_id, tenant_id, at, day, provider, model, purpose, actor_id, intent_id, outcome, input_tokens, output_tokens,
                              prompt_template_digest, data_classification, policy_decision)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [callId, key(entry.tenantId), at, at.slice(0, 10), entry.provider, entry.model, entry.purpose, entry.actorId, entry.intentId ?? null, entry.outcome,
      counted ? entry.usage!.inputTokens : null, counted ? entry.usage!.outputTokens : null, promptTemplateDigest(entry.messages), classification, entry.policyDecision],
  );
  return callId;
}

export const DEFAULT_CALLS = 100;
export const MAX_CALLS = 500;
export class ModelCallQueryError extends Error {}

function fromRow(r: Record<string, unknown>): ModelCall {
  return {
    callId: r['call_id'] as string, at: r['at'] as string, provider: r['provider'] as string, model: r['model'] as string, purpose: r['purpose'] as string,
    actorId: r['actor_id'] as string, intentId: (r['intent_id'] as string | null) ?? null, outcome: r['outcome'] as ModelCallOutcome,
    inputTokens: (r['input_tokens'] as number | null) ?? null, outputTokens: (r['output_tokens'] as number | null) ?? null,
    promptTemplateDigest: (r['prompt_template_digest'] as string | null) ?? null, dataClassification: (r['data_classification'] as string | null) ?? null,
    policyDecision: r['policy_decision'] as string,
  };
}

export interface ModelCallsPage {
  schema: 'aegis.model-calls/v1';
  period: { from: string; to: string };
  calls: (ModelCall & { cost: RowCost | { status: 'unknown'; reason: 'tokens_not_reported' } })[];
  limits: { maxCalls: number; callsRead: number; stoppedAtLimit: boolean };
  /** What this list does not hold, so that an absence is not read as "no call". */
  notHere: string[];
}

/**
 * What `GET /tenant/model-calls` answers, for the API reference. A call has no prompt and no completion in it,
 * and the row is strict, so there is no field for either. A test parses the server's real answer with it for a
 * call that a rate card prices, one that none prices and one that reported no tokens.
 */
export const ModelCallsAnswerSchema = z.object({
  schema: z.literal('aegis.model-calls/v1'),
  period: z.object({ from: z.string(), to: z.string() }).strict(),
  calls: z.array(z.object({
    callId: z.string(),
    at: z.string(),
    provider: z.string(),
    model: z.string(),
    purpose: z.string(),
    actorId: z.string(),
    intentId: z.string().nullable(),
    outcome: z.enum(['answered', 'blocked', 'no_answer']),
    /** Null: the provider reported no counts for this call. Never a guess. */
    inputTokens: z.number().nullable(),
    outputTokens: z.number().nullable(),
    promptTemplateDigest: z.string().nullable(),
    dataClassification: z.string().nullable(),
    policyDecision: z.string(),
    cost: z.union([
      z.object({ status: z.literal('priced'), currency: z.string(), amount: z.string(), cardId: z.string(), cardVersion: z.string() }).strict(),
      z.object({ status: z.literal('unknown'), reason: z.enum(['no_rate_card_for_day', 'model_not_on_rate_card', 'tokens_not_reported']) }).strict(),
    ]),
  }).strict()),
  limits: z.object({ maxCalls: z.number(), callsRead: z.number(), stoppedAtLimit: z.boolean() }).strict(),
  notHere: z.array(z.string()),
}).strict();

/**
 * One tenant's calls (or, for null, those made for no tenant) in a period of UTC days, newest first, each with its
 * cost under the recorded rate cards. Never another tenant's. A call whose tokens were not reported has no cost.
 */
export function readModelCalls(tenantId: string | null, period: { from: string; to: string }, options: { intentId?: string | undefined; maxCalls?: number | undefined } = {}): ModelCallsPage {
  const maxCalls = options.maxCalls ?? DEFAULT_CALLS;
  if (!Number.isInteger(maxCalls) || maxCalls < 1 || maxCalls > MAX_CALLS) throw new ModelCallQueryError(`maxCalls must be a whole number from 1 to ${MAX_CALLS}`);
  const rows = queryAll<Record<string, unknown>>(
    `SELECT * FROM model_calls WHERE tenant_id = ? AND day >= ? AND day <= ? ${options.intentId === undefined ? '' : 'AND intent_id = ?'}
      ORDER BY at DESC, call_id DESC LIMIT ?`,
    options.intentId === undefined ? [key(tenantId), period.from, period.to, maxCalls] : [key(tenantId), period.from, period.to, options.intentId, maxCalls],
  ).map(fromRow);
  const calls = rows.map((c) => {
    if (c.inputTokens === null || c.outputTokens === null) return { ...c, cost: { status: 'unknown' as const, reason: 'tokens_not_reported' as const } };
    const asRow: ModelUsageRow = { day: c.at.slice(0, 10), provider: c.provider, model: c.model, purpose: c.purpose, calls: 1, unreportedCalls: 0, inputTokens: c.inputTokens, outputTokens: c.outputTokens };
    return { ...c, cost: priceUsage([asRow]).rows[0]!.cost };
  });
  return {
    schema: 'aegis.model-calls/v1', period, calls,
    limits: { maxCalls, callsRead: rows.length, stoppedAtLimit: rows.length === maxCalls },
    notHere: [
      'Calls from before this ledger was added: they are in the per-day totals only',
      'Calls the policy refused and completions the prompt cache served: nothing was sent, so there is no row',
      'The prompt and the reply: neither is kept',
    ],
  };
}

export interface IntentModelCost {
  schema: 'aegis.intent-model-cost/v1';
  intentId: string;
  /** False: no row of the ledger names this intent. That is not a cost of zero. */
  tied: boolean;
  calls: { sent: number; answered: number; blocked: number; noAnswer: number; tokensNotReported: number };
  /** Of the calls that reported counts. */
  tokens: { input: number; output: number };
  cost: { totals: { currency: string; amount: string; rows: number }[]; unknownCalls: number; complete: boolean; cards: { cardId: string; version: string; currency: string; effectiveFrom: string; digest: string }[] };
  note: string;
}
/**
 * What `GET /intents/:intentId/model-cost` answers, for the API reference: what the model calls recorded for
 * one intent add up to. `tied` false means no recorded call names the intent, which is not a cost of zero.
 * A test parses the server's real answer with it for an intent with one priced call.
 */
export const IntentModelCostAnswerSchema = z.object({
  schema: z.literal('aegis.intent-model-cost/v1'),
  intentId: z.string(),
  tied: z.boolean(),
  calls: z.object({ sent: z.number(), answered: z.number(), blocked: z.number(), noAnswer: z.number(), tokensNotReported: z.number() }).strict(),
  tokens: z.object({ input: z.number(), output: z.number() }).strict(),
  cost: z.object({
    totals: z.array(z.object({ currency: z.string(), amount: z.string(), rows: z.number() }).strict()),
    unknownCalls: z.number(),
    complete: z.boolean(),
    cards: z.array(z.object({ cardId: z.string(), version: z.string(), currency: z.string(), effectiveFrom: z.string(), digest: z.string() }).strict()),
  }).strict(),
  note: z.string(),
}).strict();
/** What `GET /workflows/:workflowId/model-cost` answers: the same, for the workflow's intent, with the workflow named. */
export const WorkflowModelCostAnswerSchema = IntentModelCostAnswerSchema.extend({ workflowId: z.string() }).strict();

export const INTENT_COST_NOTE =
  'Added up from the ledger rows that name this intent: requests sent to a model provider for it, at the rate card recorded for each day. '
  + 'Calls from before the ledger was added, calls made for no stored intent, and anything that is not a model token charge are not in it. '
  + 'A computed charge, not an invoice.';

/**
 * The model calls tied to one stored intent, added up. The rows read are those of the intent's own tenant as
 * the intent's stored row gives it; the caller must already have been found allowed to see the intent.
 * Null when there is no such intent.
 */
export function modelCostOfIntent(intentId: string): IntentModelCost | null {
  const intent = queryOne<{ tenant_id: string | null }>('SELECT tenant_id FROM intents WHERE intent_id = ?', [intentId]);
  if (!intent) return null;
  const tenant = key(intent.tenant_id);
  const outcomes = queryAll<{ outcome: ModelCallOutcome; n: number; unreported: number }>(
    `SELECT outcome, COUNT(*) AS n, SUM(CASE WHEN input_tokens IS NULL OR output_tokens IS NULL THEN 1 ELSE 0 END) AS unreported
       FROM model_calls WHERE tenant_id = ? AND intent_id = ? GROUP BY outcome`, [tenant, intentId]);
  const count = (o: ModelCallOutcome): number => outcomes.find((r) => r.outcome === o)?.n ?? 0;
  const sent = outcomes.reduce((n, r) => n + r.n, 0);
  const tokensNotReported = outcomes.reduce((n, r) => n + r.unreported, 0);
  const rows = queryAll<{ day: string; provider: string; model: string; purpose: string; calls: number; input: number; output: number }>(
    `SELECT day, provider, model, purpose, COUNT(*) AS calls, SUM(input_tokens) AS input, SUM(output_tokens) AS output
       FROM model_calls WHERE tenant_id = ? AND intent_id = ? AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL
      GROUP BY day, provider, model, purpose ORDER BY day, provider, model, purpose`, [tenant, intentId]);
  const priced = priceUsage(rows.map((r): ModelUsageRow => ({ day: r.day, provider: r.provider, model: r.model, purpose: r.purpose, calls: r.calls, unreportedCalls: 0, inputTokens: r.input, outputTokens: r.output })));
  return {
    schema: 'aegis.intent-model-cost/v1', intentId, tied: sent > 0,
    calls: { sent, answered: count('answered'), blocked: count('blocked'), noAnswer: count('no_answer'), tokensNotReported },
    tokens: { input: rows.reduce((n, r) => n + r.input, 0), output: rows.reduce((n, r) => n + r.output, 0) },
    cost: { totals: priced.totals, unknownCalls: priced.unknown.calls + tokensNotReported, complete: sent > 0 && priced.complete && tokensNotReported === 0, cards: priced.cards },
    note: sent > 0 ? INTENT_COST_NOTE : `No model call in the ledger is tied to this intent. That is not a cost of zero. ${INTENT_COST_NOTE}`,
  };
}
