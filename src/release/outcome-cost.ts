/**
 * Cost per verified outcome for one tenant over a period (Enterprise M7).
 *
 * "Cost per verified outcome = all attributable workflow costs / verified
 * outcomes. Show unavailable when denominator is zero. Separate simulated,
 * recovered and failed cases." What can be attributed today is the tenant's
 * model token cost under the recorded rate cards, per tenant and day. It is
 * not tied to one release, so this is the tenant's whole priced model cost
 * in the period over its verified live releases in the period, and says so.
 *
 * A figure is given only when every cost in the period is known, in one
 * currency, and at least one live release was verified. Otherwise it is
 * unavailable, with the reason. A simulated release never counts as verified.
 */
import { z } from 'zod';
import { formatAmount, parseAmount, priceUsage, UsageCostAnswerSchema, type PricedUsage } from '../providers/llm/rate-card.js';
import { readModelUsage } from '../providers/llm/usage.js';
import { TERMINAL_STATES } from './types.js';
import { operationCountsBetween } from './store.js';

export const MAX_PERIOD_DAYS = 366;
export const DEFAULT_PERIOD_DAYS = 30;

export class PeriodError extends Error {}

export type Unavailable = 'no_verified_outcomes' | 'cost_unknown_for_some_usage' | 'no_cost_recorded_in_period' | 'several_currencies';

export interface OutcomeCostReport {
  schema: 'aegis.outcome-cost/v1';
  tenantId: string;
  /** UTC days, both included. */
  period: { from: string; to: string; days: number };
  outcomes: {
    /** Live releases that ended verified in the period: the only ones in the denominator. */
    verifiedLive: number;
    recoveredLive: number;
    failedLive: number;
    /** Live releases that ended denied, canceled or with a person to decide. */
    otherEndedLive: number;
    /** Live releases whose record changed in the period and that have not ended. */
    notEndedLive: number;
    /** Simulation-only runs, whatever their state. Never counted as verified. */
    simulated: number;
  };
  cost: Pick<PricedUsage, 'totals' | 'unknown' | 'callsWithUnreportedTokens' | 'complete' | 'cards'>;
  costPerVerifiedOutcome:
    | { available: true; currency: string; amount: string; exact: boolean; verifiedOutcomes: number; totalCost: string }
    | { available: false; reasons: Unavailable[] };
  included: string[];
  notIncluded: string[];
  note: string;
}

/**
 * What `GET /operations/outcomes/cost` answers, for the API reference. The cost per verified outcome is either
 * available with its amount, or not available with every reason why; it is never a number when a reason stands.
 * A test parses the server's real answer with it for the case that is not available; the available case is
 * described from the type alone.
 */
export const OutcomeCostAnswerSchema = z.object({
  schema: z.literal('aegis.outcome-cost/v1'),
  tenantId: z.string(),
  period: z.object({ from: z.string(), to: z.string(), days: z.number() }).strict(),
  outcomes: z.object({
    verifiedLive: z.number(), recoveredLive: z.number(), failedLive: z.number(), otherEndedLive: z.number(), notEndedLive: z.number(), simulated: z.number(),
  }).strict(),
  cost: UsageCostAnswerSchema.pick({ totals: true, unknown: true, callsWithUnreportedTokens: true, complete: true, cards: true }).strict(),
  costPerVerifiedOutcome: z.union([
    z.object({ available: z.literal(true), currency: z.string(), amount: z.string(), exact: z.boolean(), verifiedOutcomes: z.number(), totalCost: z.string() }).strict(),
    z.object({ available: z.literal(false), reasons: z.array(z.enum(['no_verified_outcomes', 'cost_unknown_for_some_usage', 'no_cost_recorded_in_period', 'several_currencies'])).min(1) }).strict(),
  ]),
  included: z.array(z.string()),
  notIncluded: z.array(z.string()),
  note: z.string(),
}).strict();

export const OUTCOME_COST_NOTE =
  'Model usage is recorded per tenant and day, not per release. The figure is the tenant\'s whole priced model cost in the period divided by its '
  + 'verified live releases in the period; it is not the cost of any one release. A release is placed in the period by when its record last changed. '
  + 'The amount is cut to twelve decimals, not rounded, when the division does not come out even.';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isDay = (d: string): boolean => DAY.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;

/** The period asked for, or the thirty UTC days ending today. Refused when it is not two real days in order within a year. */
export function periodOf(from: string | undefined, to: string | undefined, now: Date = new Date()): { from: string; to: string; days: number } {
  const end = to ?? now.toISOString().slice(0, 10);
  if (!isDay(end)) throw new PeriodError('to must be a day written as YYYY-MM-DD');
  const start = from ?? new Date(Date.parse(`${end}T00:00:00Z`) - (DEFAULT_PERIOD_DAYS - 1) * 86_400_000).toISOString().slice(0, 10);
  if (!isDay(start)) throw new PeriodError('from must be a day written as YYYY-MM-DD');
  const days = Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000) + 1;
  if (days < 1) throw new PeriodError('from must not be after to');
  if (days > MAX_PERIOD_DAYS) throw new PeriodError(`The period must be at most ${MAX_PERIOD_DAYS} days`);
  return { from: start, to: end, days };
}

/** `tenantId` must come from the caller's authenticated identity, never from a request. */
export function outcomeCost(tenantId: string, period: { from: string; to: string; days: number }): OutcomeCostReport {
  const nextDay = new Date(Date.parse(`${period.to}T00:00:00Z`) + 86_400_000).toISOString();
  const counts = operationCountsBetween(tenantId, `${period.from}T00:00:00.000Z`, nextDay);
  const live = counts.filter((c) => c.mode === 'live');
  const of = (state: string): number => live.find((c) => c.state === state)?.count ?? 0;
  const ended = live.filter((c) => TERMINAL_STATES.includes(c.state)).reduce((n, c) => n + c.count, 0);
  const outcomes = {
    verifiedLive: of('verified'), recoveredLive: of('recovered'), failedLive: of('failed'),
    otherEndedLive: ended - of('verified') - of('recovered') - of('failed'),
    notEndedLive: live.reduce((n, c) => n + c.count, 0) - ended,
    simulated: counts.filter((c) => c.mode === 'simulated').reduce((n, c) => n + c.count, 0),
  };

  const priced = priceUsage(readModelUsage(tenantId).filter((r) => r.day >= period.from && r.day <= period.to));
  const reasons: Unavailable[] = [];
  if (outcomes.verifiedLive === 0) reasons.push('no_verified_outcomes');
  if (!priced.complete) reasons.push('cost_unknown_for_some_usage');
  else if (priced.totals.length === 0) reasons.push('no_cost_recorded_in_period');
  if (priced.totals.length > 1) reasons.push('several_currencies');

  let costPerVerifiedOutcome: OutcomeCostReport['costPerVerifiedOutcome'];
  if (reasons.length > 0) costPerVerifiedOutcome = { available: false, reasons };
  else {
    const total = priced.totals[0]!;
    const pico = parseAmount(total.amount);
    const n = BigInt(outcomes.verifiedLive);
    costPerVerifiedOutcome = { available: true, currency: total.currency, amount: formatAmount(pico / n), exact: pico % n === 0n, verifiedOutcomes: outcomes.verifiedLive, totalCost: total.amount };
  }
  return {
    schema: 'aegis.outcome-cost/v1', tenantId, period, outcomes,
    cost: { totals: priced.totals, unknown: priced.unknown, callsWithUnreportedTokens: priced.callsWithUnreportedTokens, complete: priced.complete, cards: priced.cards },
    costPerVerifiedOutcome,
    included: ['Model tokens the tenant\'s calls used, as providers reported them, at the recorded rate card'],
    notIncluded: ['Connector and provider charges that are not per token', 'Infrastructure', 'People\'s review time', 'Any saving or baseline: none is recorded'],
    note: OUTCOME_COST_NOTE,
  };
}
