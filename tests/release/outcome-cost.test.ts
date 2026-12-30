/**
 * Enterprise M7: cost per verified outcome for one tenant over a period.
 * A figure only when every cost is known, in one currency, with a verified
 * live release to divide by; otherwise unavailable with the reason. A
 * simulated release never counts. States here are set on stored rows: how
 * a release reaches them is tested in tests/release and tests/e2e.
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execute, queryAll } from '../../src/core/database.js';
import { recordRateCard, type RateCardInput } from '../../src/providers/llm/rate-card.js';
import { recordModelUsage } from '../../src/providers/llm/usage.js';
import { outcomeCost, periodOf, PeriodError } from '../../src/release/outcome-cost.js';
import { MALLORY, startHarness, type Harness } from '../helpers/release-harness.js';

let h: Harness;
beforeEach(async () => { h = await startHarness(); });
afterEach(async () => { await h.close(); });

const card = (): RateCardInput => JSON.parse(readFileSync('tests/fixtures/rates/rate-card-synthetic.json', 'utf8')) as RateCardInput;
const PERIOD = { from: '2026-12-01', to: '2026-12-31', days: 31 };
const at = (day: string) => new Date(`${day}T12:00:00.000Z`);
/** A stored release of tenant-a (or of the caller's tenant), put in a state on a day. */
async function release(state: string, day: string, options: { mode?: 'live' | 'simulated'; caller?: typeof MALLORY } = {}): Promise<string> {
  const op = (await h.request(options.caller ? { agentId: 'release-agent-b' } : {}, options.caller)).operation;
  execute('UPDATE governed_operations SET state = ?, mode = ?, updated_at = ? WHERE operation_id = ?', [state, options.mode ?? 'live', at(day).toISOString(), op.operationId]);
  return op.operationId;
}
const use = (tenantId: string, day: string, model: string, inputTokens: number, usage: 'reported' | 'unreported' = 'reported') =>
  recordModelUsage({ tenantId, provider: 'synthetic', model, purpose: 'plan', usage: usage === 'reported' ? { inputTokens, outputTokens: 0 } : null, at: at(day) });

describe('what ties a model call to a release today', () => {
  it('nothing in the usage totals does: they are kept per tenant, day, provider, model and purpose', () => {
    // Pinned so that the report below cannot quietly start claiming a per-release cost.
    expect(queryAll<{ name: string }>("SELECT name FROM pragma_table_info('model_usage') ORDER BY cid").map((c) => c.name)).toEqual([
      'tenant_id', 'day', 'provider', 'model', 'purpose', 'calls', 'unreported_calls', 'input_tokens', 'output_tokens',
    ]);
  });
});

describe('the period', () => {
  it('is two real UTC days in order within a year; left out, the thirty days ending today', () => {
    expect(periodOf(undefined, undefined, new Date('2026-12-30T03:00:00Z'))).toEqual({ from: '2026-12-01', to: '2026-12-30', days: 30 });
    expect(periodOf('2026-12-30', '2026-12-30')).toEqual({ from: '2026-12-30', to: '2026-12-30', days: 1 });
    expect(periodOf('2026-01-01', '2027-01-01').days).toBe(366);
    for (const [from, to] of [['2026-12-31', '2026-12-01'], ['2026-02-30', '2026-03-01'], ['2026-12-01', 'tomorrow'], ['2025-12-31', '2027-01-01'], ['2026-12-1', '2026-12-31'], ['', '2026-12-31']]) {
      expect(() => periodOf(from, to), `${from}..${to}`).toThrow(PeriodError);
    }
  });
});

describe('cost per verified outcome', () => {
  it('with nothing recorded there is no figure, and it says why', () => {
    const r = outcomeCost('tenant-a', PERIOD);
    expect(r).toMatchObject({
      schema: 'aegis.outcome-cost/v1', tenantId: 'tenant-a', period: PERIOD,
      outcomes: { verifiedLive: 0, recoveredLive: 0, failedLive: 0, otherEndedLive: 0, notEndedLive: 0, simulated: 0 },
      cost: { totals: [], complete: true },
      costPerVerifiedOutcome: { available: false, reasons: ['no_verified_outcomes', 'no_cost_recorded_in_period'] },
    });
    expect(r.notIncluded).toContain('People\'s review time');
    expect(r.note).toContain('it is not the cost of any one release');
  });

  it('divides the known cost by the verified live releases, and keeps simulated, recovered and failed ones apart', async () => {
    await recordRateCard(card(), 'local:test');
    await release('verified', '2026-12-10');
    await release('verified', '2026-12-11');
    await release('verified', '2026-12-12', { mode: 'simulated' }); // never a verified outcome
    await release('simulated', '2026-12-12', { mode: 'simulated' });
    await release('recovered', '2026-12-13');
    await release('failed', '2026-12-14');
    await release('denied', '2026-12-14');
    await release('manual_review', '2026-12-15');
    await release('pending_review', '2026-12-15');
    await release('verified', '2026-11-30'); // before the period
    await release('verified', '2027-01-01'); // after it
    use('tenant-a', '2026-12-10', 'synthetic-large', 1_000_000); // 3 XTS
    use('tenant-a', '2026-12-31', 'synthetic-small', 2_000_000); // 0.15 XTS
    use('tenant-a', '2026-11-30', 'synthetic-large', 9_000_000); // before the period
    use('tenant-a', '2027-01-01', 'not-on-the-card', 5); // after it: its unknown price is not this period's

    const r = outcomeCost('tenant-a', PERIOD);
    expect(r.outcomes).toEqual({ verifiedLive: 2, recoveredLive: 1, failedLive: 1, otherEndedLive: 2, notEndedLive: 1, simulated: 2 });
    expect(r.cost.totals).toEqual([{ currency: 'XTS', amount: '3.15', rows: 2 }]);
    expect(r.costPerVerifiedOutcome).toEqual({ available: true, currency: 'XTS', amount: '1.575', exact: true, verifiedOutcomes: 2, totalCost: '3.15' });
    expect(outcomeCost('tenant-a', PERIOD)).toEqual(r);

    // A division that does not come out even is cut, and said not to be exact.
    await release('verified', '2026-12-20');
    expect(outcomeCost('tenant-a', PERIOD).costPerVerifiedOutcome).toEqual({ available: true, currency: 'XTS', amount: '1.05', exact: true, verifiedOutcomes: 3, totalCost: '3.15' });
    use('tenant-a', '2026-12-21', 'synthetic-small', 1); // 0.000000075
    expect(outcomeCost('tenant-a', PERIOD).costPerVerifiedOutcome).toEqual({ available: true, currency: 'XTS', amount: '1.050000025', exact: true, verifiedOutcomes: 3, totalCost: '3.150000075' });
    use('tenant-a', '2026-12-21', 'synthetic-small', 1);
    expect(outcomeCost('tenant-a', PERIOD).costPerVerifiedOutcome).toEqual({ available: true, currency: 'XTS', amount: '1.05000005', exact: true, verifiedOutcomes: 3, totalCost: '3.15000015' });
    await release('verified', '2026-12-22');
    await release('verified', '2026-12-22');
    await release('verified', '2026-12-22');
    await release('verified', '2026-12-22'); // seven
    expect(outcomeCost('tenant-a', PERIOD).costPerVerifiedOutcome).toEqual({ available: true, currency: 'XTS', amount: '0.450000021428', exact: false, verifiedOutcomes: 7, totalCost: '3.15000015' });
  });

  it('gives no figure when any cost in the period is unknown, when calls reported no tokens, or with only simulated releases', async () => {
    await release('verified', '2026-12-10');
    use('tenant-a', '2026-12-10', 'synthetic-large', 1_000_000);
    // No card yet.
    expect(outcomeCost('tenant-a', PERIOD).costPerVerifiedOutcome).toEqual({ available: false, reasons: ['cost_unknown_for_some_usage'] });
    await recordRateCard(card(), 'local:test');
    expect(outcomeCost('tenant-a', PERIOD).costPerVerifiedOutcome).toMatchObject({ available: true, amount: '3.00' });
    use('tenant-a', '2026-12-11', 'not-on-the-card', 10);
    const unknown = outcomeCost('tenant-a', PERIOD);
    expect(unknown.costPerVerifiedOutcome).toEqual({ available: false, reasons: ['cost_unknown_for_some_usage'] });
    expect(unknown.cost).toMatchObject({ totals: [{ currency: 'XTS', amount: '3.00', rows: 1 }], unknown: { rows: 1, inputTokens: 10 }, complete: false });
    execute("DELETE FROM model_usage WHERE model = 'not-on-the-card'");
    use('tenant-a', '2026-12-12', 'synthetic-large', 0, 'unreported');
    expect(outcomeCost('tenant-a', PERIOD)).toMatchObject({ cost: { callsWithUnreportedTokens: 1 }, costPerVerifiedOutcome: { available: false, reasons: ['cost_unknown_for_some_usage'] } });

    execute('DELETE FROM model_usage');
    execute("UPDATE governed_operations SET mode = 'simulated'");
    use('tenant-a', '2026-12-10', 'synthetic-large', 1_000_000);
    expect(outcomeCost('tenant-a', PERIOD)).toMatchObject({ outcomes: { verifiedLive: 0, simulated: 1 }, costPerVerifiedOutcome: { available: false, reasons: ['no_verified_outcomes'] } });
  });

  it('gives no figure across two currencies, and never mixes tenants', async () => {
    await recordRateCard(card(), 'local:test');
    await recordRateCard({ ...card(), version: '2', currency: 'XXX', effectiveFrom: '2026-12-15' }, 'local:test');
    await release('verified', '2026-12-10');
    use('tenant-a', '2026-12-10', 'synthetic-large', 1_000_000);
    use('tenant-a', '2026-12-20', 'synthetic-large', 1_000_000);
    expect(outcomeCost('tenant-a', PERIOD).costPerVerifiedOutcome).toEqual({ available: false, reasons: ['several_currencies'] });
    expect(outcomeCost('tenant-a', { from: '2026-12-01', to: '2026-12-14', days: 14 }).costPerVerifiedOutcome).toMatchObject({ available: true, currency: 'XTS', amount: '3.00' });

    const theirs = await release('verified', '2026-12-10', { caller: MALLORY });
    use('tenant-b', '2026-12-10', 'synthetic-small', 4_000_000);
    const b = outcomeCost('tenant-b', { from: '2026-12-01', to: '2026-12-14', days: 14 });
    expect(b).toMatchObject({ tenantId: 'tenant-b', outcomes: { verifiedLive: 1 }, costPerVerifiedOutcome: { available: true, amount: '0.30', verifiedOutcomes: 1 } });
    expect(JSON.stringify(b)).not.toContain('tenant-a');
    expect(outcomeCost('tenant-a', { from: '2026-12-01', to: '2026-12-14', days: 14 }).outcomes.verifiedLive).toBe(1);
    expect(theirs).toBeTruthy();
  });
});
