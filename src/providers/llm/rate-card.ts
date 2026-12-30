/**
 * Versioned rate cards and the cost of measured model usage (Enterprise M7).
 *
 * A rate card is the installation's own record of what a model's tokens are
 * charged at: who recorded it, from what source, in which currency, from
 * which day. AEGIS ships none and guesses none. Cost is worked out from the
 * token counts providers reported (`model_usage`) and the card in force on
 * the day of use, in whole-number arithmetic, and is a computed charge, not
 * an invoice. Where there is no card for the day, or the card has no price
 * for the model, the cost is unknown: never zero and never a default price.
 *
 * Decided in docs/enterprise/adr/0007-rate-cards.md.
 */
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { z } from 'zod';
import { getAuditLedger } from '../../audit/index.js';
import { execute, queryAll, queryOne } from '../../core/database.js';
import { ActorType, EventType } from '../../core/types.js';
import type { ModelUsageRow } from './usage.js';

export const RATE_CARD_SCHEMA = 'aegis.rate-card/v1';
export const MAX_RATE_CARD_FILE_BYTES = 1024 * 1024;

/** A price as text, so that no binary fraction is ever involved: up to nine whole digits and six decimals. */
const price = z.string().regex(/^(0|[1-9]\d{0,8})(\.\d{1,6})?$/, 'must be a decimal written as text, with at most six decimals');
const name = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/);

export const RateCardSchema = z.object({
  schema: z.literal(RATE_CARD_SCHEMA),
  cardId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/),
  currency: z.string().regex(/^[A-Z]{3}$/, 'must be a three-letter currency code'),
  /** The first UTC day the card applies to. */
  effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d, 'must be a real date'),
  /** Where the prices were taken from, in the recorder's words: a contract, a price list and its date. */
  source: z.string().trim().min(3).max(300),
  prices: z.array(z.object({
    provider: name,
    model: name,
    inputPerMillionTokens: price,
    outputPerMillionTokens: price,
  }).strict()).min(1).max(500),
}).strict();
export type RateCardInput = z.infer<typeof RateCardSchema>;

export interface RateCard extends RateCardInput {
  digest: string;
  recordedBy: string;
  recordedAt: string;
}

export class RateCardError extends Error {
  constructor(public readonly code: 'invalid' | 'duplicate_price' | 'version_exists' | 'day_taken' | 'unreadable_file', message: string) { super(message); }
}

const MICRO = 1_000_000n;
/** A price text as millionths of one unit of currency. */
function micros(text: string): bigint {
  const [whole, fraction = ''] = text.split('.');
  return BigInt(whole!) * MICRO + BigInt(fraction.padEnd(6, '0'));
}
/**
 * tokens x price-per-million, as an exact whole number of 10^-12 units of currency:
 * (tokens / 10^6) x (micros / 10^6). Nothing is divided, so nothing is rounded.
 */
function picoCost(tokens: number, pricePerMillion: string): bigint {
  return BigInt(tokens) * micros(pricePerMillion);
}
const PICO = 1_000_000_000_000n;
/** An exact decimal text of an amount held in 10^-12 units: trailing zeros dropped, at least two decimals kept. */
export function formatAmount(pico: bigint): string {
  const whole = pico / PICO;
  let fraction = (pico % PICO).toString().padStart(12, '0').replace(/0+$/, '');
  if (fraction.length < 2) fraction = fraction.padEnd(2, '0');
  return `${whole}.${fraction}`;
}

/** The whole number of 10^-12 units an amount text from `formatAmount` stands for. */
export function parseAmount(text: string): bigint {
  const [whole, fraction = ''] = text.split('.');
  return BigInt(whole!) * PICO + BigInt(fraction.padEnd(12, '0') || '0');
}

function digestOf(card: RateCardInput): string {
  const prices = [...card.prices].sort((a, b) => `${a.provider}\u0000${a.model}`.localeCompare(`${b.provider}\u0000${b.model}`))
    .map((p) => [p.provider, p.model, p.inputPerMillionTokens, p.outputPerMillionTokens]);
  return `sha256:${createHash('sha256').update(JSON.stringify([card.schema, card.cardId, card.version, card.currency, card.effectiveFrom, card.source, prices])).digest('hex')}`;
}

function fromRow(row: Record<string, unknown>): RateCard {
  return {
    schema: RATE_CARD_SCHEMA, cardId: row['card_id'] as string, version: row['version'] as string, currency: row['currency'] as string,
    effectiveFrom: row['effective_from'] as string, source: row['source'] as string, prices: JSON.parse(row['prices'] as string) as RateCardInput['prices'],
    digest: row['digest'] as string, recordedBy: row['recorded_by'] as string, recordedAt: row['recorded_at'] as string,
  };
}

/**
 * Record one version of a rate card. A version is never changed: the same content again is left as it is, and
 * different content under a recorded version is refused, as is a second card starting on a day another starts on.
 * `by` comes from the caller's own identity (the host operator today), never from the document.
 */
export async function recordRateCard(document: unknown, by: string, now: Date = new Date()): Promise<{ card: RateCard; outcome: 'recorded' | 'unchanged' }> {
  const parsed = RateCardSchema.safeParse(document);
  if (!parsed.success) {
    throw new RateCardError('invalid', `The rate card does not fit ${RATE_CARD_SCHEMA}: ${parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.') || 'document'}: ${i.message}`).join('; ')}`);
  }
  const card = parsed.data;
  const seen = new Set<string>();
  for (const p of card.prices) {
    const key = `${p.provider}\u0000${p.model}`;
    if (seen.has(key)) throw new RateCardError('duplicate_price', `The card prices ${p.provider} ${p.model} more than once`);
    seen.add(key);
  }
  const digest = digestOf(card);
  const held = queryOne<Record<string, unknown>>('SELECT * FROM rate_cards WHERE card_id = ? AND version = ?', [card.cardId, card.version]);
  if (held) {
    if (held['digest'] === digest) return { card: fromRow(held), outcome: 'unchanged' };
    throw new RateCardError('version_exists', `Version ${card.version} of ${card.cardId} is recorded with other content; a changed card needs a new version`);
  }
  const sameDay = queryOne<{ card_id: string; version: string }>('SELECT card_id, version FROM rate_cards WHERE effective_from = ?', [card.effectiveFrom]);
  if (sameDay) throw new RateCardError('day_taken', `${sameDay.card_id} version ${sameDay.version} already starts on ${card.effectiveFrom}; two cards cannot start on one day`);
  const recordedAt = now.toISOString();
  execute(
    'INSERT INTO rate_cards (card_id, version, currency, effective_from, source, prices, digest, recorded_by, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [card.cardId, card.version, card.currency, card.effectiveFrom, card.source, JSON.stringify(card.prices), digest, by, recordedAt],
  );
  await getAuditLedger().record({
    eventType: EventType.RATE_CARD_RECORDED, actorId: by, actorType: ActorType.USER, action: 'rate_card:record', targetResource: `${card.cardId}@${card.version}`,
    inputs: { cardId: card.cardId, version: card.version, currency: card.currency, effectiveFrom: card.effectiveFrom, prices: card.prices.length, digest },
    success: true,
  });
  return { card: { ...card, digest, recordedBy: by, recordedAt }, outcome: 'recorded' };
}

export async function recordRateCardFile(file: string, by: string, now: Date = new Date()): Promise<{ card: RateCard; outcome: 'recorded' | 'unchanged' }> {
  let document: unknown;
  try {
    if (statSync(file).size > MAX_RATE_CARD_FILE_BYTES) throw new Error('too large');
    document = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new RateCardError('unreadable_file', `The file could not be read as JSON of at most ${MAX_RATE_CARD_FILE_BYTES} bytes`);
  }
  return recordRateCard(document, by, now);
}

/** Every recorded card version, by the day it starts. */
export function listRateCards(): RateCard[] {
  return queryAll<Record<string, unknown>>('SELECT * FROM rate_cards ORDER BY effective_from, card_id, version').map(fromRow);
}

export type RowCost =
  | { status: 'priced'; currency: string; amount: string; cardId: string; cardVersion: string }
  | { status: 'unknown'; reason: 'no_rate_card_for_day' | 'model_not_on_rate_card' };

export interface PricedUsage {
  schema: 'aegis.model-usage-cost/v1';
  rows: (ModelUsageRow & { cost: RowCost })[];
  /** One total per currency, of the rows that could be priced. Currencies are never added together or converted. */
  totals: { currency: string; amount: string; rows: number }[];
  /** What no price could be found for. Its cost is not in any total and is not zero. */
  unknown: { rows: number; calls: number; inputTokens: number; outputTokens: number };
  /** Calls whose provider reported no token counts. Their tokens, and so their cost, are in no total. */
  callsWithUnreportedTokens: number;
  /** False when anything above is left out of the totals. */
  complete: boolean;
  cards: { cardId: string; version: string; currency: string; effectiveFrom: string; digest: string }[];
  note: string;
}
const rowCost = z.union([
  z.object({ status: z.literal('priced'), currency: z.string(), amount: z.string(), cardId: z.string(), cardVersion: z.string() }).strict(),
  z.object({ status: z.literal('unknown'), reason: z.enum(['no_rate_card_for_day', 'model_not_on_rate_card']) }).strict(),
]);

/**
 * What `GET /tenant/model-usage/cost` answers, for the API reference. An amount is text, exact to the digit,
 * and one total is given per currency: there is no field that adds currencies together. A test parses the
 * server's real answer with it, for usage that a recorded rate card prices and usage that none does.
 */
export const UsageCostAnswerSchema = z.object({
  schema: z.literal('aegis.model-usage-cost/v1'),
  rows: z.array(z.object({
    day: z.string(), provider: z.string(), model: z.string(), purpose: z.string(), calls: z.number(), unreportedCalls: z.number(),
    inputTokens: z.number(), outputTokens: z.number(), cost: rowCost,
  }).strict()),
  totals: z.array(z.object({ currency: z.string(), amount: z.string(), rows: z.number() }).strict()),
  /** What no price could be found for. Its cost is in no total and is not zero. */
  unknown: z.object({ rows: z.number(), calls: z.number(), inputTokens: z.number(), outputTokens: z.number() }).strict(),
  callsWithUnreportedTokens: z.number(),
  /** False when anything above is left out of the totals. */
  complete: z.boolean(),
  cards: z.array(z.object({ cardId: z.string(), version: z.string(), currency: z.string(), effectiveFrom: z.string(), digest: z.string() }).strict()),
  note: z.string(),
}).strict();

export const COST_NOTE =
  'Worked out from the token counts providers reported and the rate card recorded for the day of use. It is a computed charge, not an invoice: '
  + 'discounts, minimums, taxes and charges that are not per token are not in it. A cost shown as unknown is not zero.';

/** The cost of measured usage rows under the recorded cards. Reads only; the rows are the caller's to scope to a tenant. */
export function priceUsage(rows: readonly ModelUsageRow[], cards: readonly RateCard[] = listRateCards()): PricedUsage {
  const byStart = [...cards].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
  const inForce = (day: string): RateCard | undefined => { let found: RateCard | undefined; for (const c of byStart) { if (c.effectiveFrom <= day) found = c; else break; } return found; };
  const totals = new Map<string, { pico: bigint; rows: number }>();
  const used = new Map<string, RateCard>();
  const unknown = { rows: 0, calls: 0, inputTokens: 0, outputTokens: 0 };
  let unreported = 0;
  const priced = rows.map((row) => {
    unreported += row.unreportedCalls;
    const card = inForce(row.day);
    // The exact provider and model the card names; a near name is not taken for it.
    const entry = card?.prices.find((p) => p.provider === row.provider && p.model === row.model);
    if (!card || !entry) {
      unknown.rows += 1; unknown.calls += row.calls; unknown.inputTokens += row.inputTokens; unknown.outputTokens += row.outputTokens;
      return { ...row, cost: { status: 'unknown' as const, reason: card ? 'model_not_on_rate_card' as const : 'no_rate_card_for_day' as const } };
    }
    const pico = picoCost(row.inputTokens, entry.inputPerMillionTokens) + picoCost(row.outputTokens, entry.outputPerMillionTokens);
    const total = totals.get(card.currency) ?? { pico: 0n, rows: 0 };
    total.pico += pico; total.rows += 1; totals.set(card.currency, total);
    used.set(`${card.cardId}\u0000${card.version}`, card);
    return { ...row, cost: { status: 'priced' as const, currency: card.currency, amount: formatAmount(pico), cardId: card.cardId, cardVersion: card.version } };
  });
  return {
    schema: 'aegis.model-usage-cost/v1',
    rows: priced,
    totals: [...totals.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, t]) => ({ currency, amount: formatAmount(t.pico), rows: t.rows })),
    unknown,
    callsWithUnreportedTokens: unreported,
    complete: unknown.rows === 0 && unreported === 0,
    cards: [...used.values()].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom)).map((c) => ({ cardId: c.cardId, version: c.version, currency: c.currency, effectiveFrom: c.effectiveFrom, digest: c.digest })),
    note: COST_NOTE,
  };
}
