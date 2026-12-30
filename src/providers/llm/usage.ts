/**
 * Measured model usage, kept per tenant and day (Enterprise M7).
 *
 * The model call gate adds one row's worth for every request a model answered: the token counts the
 * provider reported, as reported. Nothing here is estimated: a call whose provider reported no counts
 * is counted as a call with unreported usage, and adds no tokens. Completions served from the prompt
 * cache are not model calls and are not counted.
 */

import { z } from 'zod';
import { execute, queryAll } from '../../core/database.js';

export interface ModelUsageRow {
  day: string;
  provider: string;
  model: string;
  purpose: string;
  calls: number;
  /** Calls whose provider reported no token counts. Their tokens are not in the totals. */
  unreportedCalls: number;
  inputTokens: number;
  outputTokens: number;
}

/** What `GET /tenant/model-usage` answers, for the API reference. A test parses the server's real answer with it. */
export const ModelUsageAnswerSchema = z.object({
  usage: z.array(z.object({
    day: z.string(), provider: z.string(), model: z.string(), purpose: z.string(), calls: z.number(),
    /** Calls whose provider reported no token counts. Their tokens are not in the totals. */
    unreportedCalls: z.number(), inputTokens: z.number(), outputTokens: z.number(),
  }).strict()),
}).strict();

/** '' stands for "no tenant": a single-tenant installation, or a call made by an installation operator. */
const key = (tenantId: string | null) => tenantId ?? '';

export function recordModelUsage(entry: {
  tenantId: string | null; provider: string; model: string; purpose: string;
  usage: { inputTokens: number; outputTokens: number } | null; at?: Date;
}): void {
  const day = (entry.at ?? new Date()).toISOString().slice(0, 10);
  const counted = entry.usage !== null && Number.isSafeInteger(entry.usage.inputTokens) && Number.isSafeInteger(entry.usage.outputTokens)
    && entry.usage.inputTokens >= 0 && entry.usage.outputTokens >= 0;
  execute(
    `INSERT INTO model_usage (tenant_id, day, provider, model, purpose, calls, unreported_calls, input_tokens, output_tokens)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)
     ON CONFLICT(tenant_id, day, provider, model, purpose) DO UPDATE SET
       calls = calls + 1, unreported_calls = unreported_calls + excluded.unreported_calls,
       input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens`,
    [key(entry.tenantId), day, entry.provider, entry.model, entry.purpose, counted ? 0 : 1, counted ? entry.usage!.inputTokens : 0, counted ? entry.usage!.outputTokens : 0],
  );
}

/** The tokens providers have reported for one tenant's calls on the UTC day of `at`, input and output together. */
export function tokensUsedOn(tenantId: string, at: Date = new Date()): number {
  const row = queryAll<{ total: number | null }>(
    'SELECT SUM(input_tokens + output_tokens) AS total FROM model_usage WHERE tenant_id = ? AND day = ?', [tenantId, at.toISOString().slice(0, 10)],
  )[0];
  return row?.total ?? 0;
}

/** One tenant's rows (or, for null, the rows that belong to no tenant), oldest day first. Never another tenant's. */
export function readModelUsage(tenantId: string | null): ModelUsageRow[] {
  return queryAll<Record<string, unknown>>(
    'SELECT day, provider, model, purpose, calls, unreported_calls, input_tokens, output_tokens FROM model_usage WHERE tenant_id = ? ORDER BY day, provider, model, purpose',
    [key(tenantId)],
  ).map((r) => ({
    day: r['day'] as string, provider: r['provider'] as string, model: r['model'] as string, purpose: r['purpose'] as string,
    calls: r['calls'] as number, unreportedCalls: r['unreported_calls'] as number, inputTokens: r['input_tokens'] as number, outputTokens: r['output_tokens'] as number,
  }));
}
