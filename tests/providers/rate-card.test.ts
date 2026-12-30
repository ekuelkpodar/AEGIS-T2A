/**
 * Enterprise M7: versioned rate cards and the cost of measured usage.
 * First what the older in-memory tracker does today (it guesses a price),
 * then the recorded cards: exact arithmetic, a version never changed, and
 * a missing price unknown, never zero.
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getAuditLedger } from '../../src/audit/index.js';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, execute, queryAll, runMigrations } from '../../src/core/database.js';
import { estimateTokenCost } from '../../src/governance/budget/token-usage.js';
import { COST_NOTE, formatAmount, listRateCards, priceUsage, recordRateCard, recordRateCardFile, type RateCardInput } from '../../src/providers/llm/rate-card.js';
import type { ModelUsageRow } from '../../src/providers/llm/usage.js';

const dbPath = join(tmpdir(), `aegis-rate-card-${randomUUID()}.db`);
const dir = mkdtempSync(join(tmpdir(), 'aegis-rate-card-'));
beforeAll(async () => { process.env['DATABASE_PATH'] = dbPath; process.env['AEGIS_KEYSTORE_DIR'] = join(dir, 'keys'); resetConfig(); runMigrations(); await getAuditLedger().initialize(); });
afterAll(() => { closeDatabase(); if (existsSync(dbPath)) unlinkSync(dbPath); rmSync(dir, { recursive: true, force: true }); delete process.env['DATABASE_PATH']; delete process.env['AEGIS_KEYSTORE_DIR']; resetConfig(); });
beforeEach(() => { execute('DELETE FROM rate_cards'); });

const FILE = 'tests/fixtures/rates/rate-card-synthetic.json';
const fixture = (): RateCardInput => JSON.parse(readFileSync(FILE, 'utf8')) as RateCardInput;
const NOW = new Date('2026-12-22T10:00:00.000Z');
const row = (over: Partial<ModelUsageRow>): ModelUsageRow => ({ day: '2026-12-10', provider: 'synthetic', model: 'synthetic-small', purpose: 'planning', calls: 1, unreportedCalls: 0, inputTokens: 0, outputTokens: 0, ...over });
const codeOf = async (p: Promise<unknown>): Promise<string> => p.then(() => 'no error', (e: { code?: string }) => e.code ?? `other: ${String(e)}`);

describe('as it is today: the in-memory tracker', () => {
  it('prices a model it has never heard of at a default, and works in binary fractions', () => {
    // Pinned so that a change to it is seen. The recorded cards below do neither.
    expect(estimateTokenCost('a-model-nobody-priced', 1_000_000, 1_000_000)).toBe(18);
    // One token and five tokens, added, are not what six tokens cost.
    expect(estimateTokenCost('gemini-1.5-flash', 1, 0) + estimateTokenCost('gemini-1.5-flash', 5, 0)).not.toBe(estimateTokenCost('gemini-1.5-flash', 6, 0));
  });
});

describe('recording a rate card', () => {
  it('records a version once, leaves the same content as it is, and says who recorded it', async () => {
    const first = await recordRateCard(fixture(), 'local:test', NOW);
    expect(first.outcome).toBe('recorded');
    expect(first.card).toMatchObject({ cardId: 'synthetic-card', version: '1', currency: 'XTS', recordedBy: 'local:test', recordedAt: NOW.toISOString() });
    expect(first.card.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    // The same content with its prices in another order is the same card.
    const again = await recordRateCard({ ...fixture(), prices: [...fixture().prices].reverse() }, 'local:someone-else', new Date());
    expect(again).toMatchObject({ outcome: 'unchanged', card: { recordedBy: 'local:test', digest: first.card.digest } });
    expect(listRateCards()).toHaveLength(1);
    const events = queryAll<{ actor_id: string; action: string; target_resource: string }>("SELECT actor_id, action, target_resource FROM audit_events WHERE event_type = 'rate_card_recorded'");
    expect(events).toEqual([{ actor_id: 'local:test', action: 'rate_card:record', target_resource: 'synthetic-card@1' }]);
  });

  it('never changes a recorded version, and lets no two cards start on one day', async () => {
    await recordRateCard(fixture(), 'local:test', NOW);
    const changed = { ...fixture(), prices: [{ ...fixture().prices[0]!, inputPerMillionTokens: '0.08' }] };
    expect(await codeOf(recordRateCard(changed, 'local:test', NOW))).toBe('version_exists');
    expect(await codeOf(recordRateCard({ ...fixture(), source: 'another source' }, 'local:test', NOW))).toBe('version_exists');
    expect(await codeOf(recordRateCard({ ...changed, version: '2' }, 'local:test', NOW))).toBe('day_taken');
    expect((await recordRateCard({ ...changed, version: '2', effectiveFrom: '2026-12-15' }, 'local:test', NOW)).outcome).toBe('recorded');
    expect(listRateCards().map((c) => [c.version, c.effectiveFrom])).toEqual([['1', '2026-12-01'], ['2', '2026-12-15']]);
  });

  it('refuses what does not fit: a number for a price, too many decimals, a field it does not name, a price twice', async () => {
    const f = fixture();
    const bad: Array<[string, unknown]> = [
      ['a number', { ...f, prices: [{ ...f.prices[0], inputPerMillionTokens: 0.075 }] }],
      ['seven decimals', { ...f, prices: [{ ...f.prices[0], inputPerMillionTokens: '0.0750001' }] }],
      ['negative', { ...f, prices: [{ ...f.prices[0], outputPerMillionTokens: '-1' }] }],
      ['exponent', { ...f, prices: [{ ...f.prices[0], outputPerMillionTokens: '1e3' }] }],
      ['no prices', { ...f, prices: [] }],
      ['lower-case currency', { ...f, currency: 'usd' }],
      ['not a date', { ...f, effectiveFrom: '2026-02-30' }],
      ['another schema', { ...f, schema: 'aegis.rate-card/v2' }],
      ['a tenant', { ...f, tenantId: 'tenant-a' }],
      ['who recorded it', { ...f, recordedBy: 'the-cfo' }],
      ['null', null],
    ];
    for (const [what, document] of bad) expect(await codeOf(recordRateCard(document, 'local:test', NOW)), what).toBe('invalid');
    expect(await codeOf(recordRateCard({ ...f, prices: [f.prices[0], { ...f.prices[0], outputPerMillionTokens: '9' }] }, 'local:test', NOW))).toBe('duplicate_price');
    expect(listRateCards()).toEqual([]);
    let message = '';
    try { await recordRateCard({ ...f, cardId: 'DROP TABLE' }, 'local:test', NOW); } catch (e) { message = (e as Error).message; }
    expect(message).toContain('cardId');
    expect(message).not.toContain('DROP');
  });

  it('reads a card from a file, and refuses one it cannot read', async () => {
    expect((await recordRateCardFile(FILE, 'local:test', NOW)).outcome).toBe('recorded');
    const write = (name: string, content: string) => { const path = join(dir, name); writeFileSync(path, content); return path; };
    expect(await codeOf(recordRateCardFile(join(dir, 'missing.json'), 'local:test'))).toBe('unreadable_file');
    expect(await codeOf(recordRateCardFile(write('bad.json', '{ not json'), 'local:test'))).toBe('unreadable_file');
    expect(await codeOf(recordRateCardFile(write('big.json', `{"x":"${'a'.repeat(1024 * 1024)}"}`), 'local:test'))).toBe('unreadable_file');
  });
});

describe('the host commands, run for real', () => {
  it('record a card, say so when it is already there, list it, and refuse a changed version with exit 1', () => {
    const root = process.cwd();
    const env = { ...process.env, LOG_LEVEL: 'fatal', DATABASE_PATH: join(dir, 'cli.db'), AEGIS_KEYSTORE_DIR: join(dir, 'cli-keys') };
    const aegis = (...args: string[]) => {
      const run = spawnSync(join(root, 'node_modules/.bin/tsx'), [join(root, 'src/cli/index.ts'), 'rates', ...args], { cwd: root, encoding: 'utf8', timeout: 60_000, env });
      return { code: run.status, out: `${run.stdout}${run.stderr}` };
    };
    expect(aegis('list').out).toContain('No rate card is recorded: every cost reads as unknown.');
    const first = aegis('record', '--file', join(root, FILE));
    expect([first.code, first.out]).toEqual([0, expect.stringContaining('Recorded synthetic-card version 1: 2 price(s) in XTS, from 2026-12-01.')]);
    expect(aegis('record', '--file', join(root, FILE)).out).toContain('already recorded with this content; nothing changed.');
    expect(aegis('list').out).toMatch(/2026-12-01 {2}synthetic-card version 1 {2}XTS {2}2 price\(s\) {2}recorded by local:\S+ at \S+ {2}sha256:[0-9a-f]{64}/);
    const changed = join(dir, 'changed.json');
    writeFileSync(changed, JSON.stringify({ ...fixture(), source: 'someone edited it' }));
    const refused = aegis('record', '--file', changed);
    expect([refused.code, refused.out]).toEqual([1, expect.stringContaining('Recording failed: Version 1 of synthetic-card is recorded with other content; a changed card needs a new version')]);
  }, 180_000);
});

describe('the cost of measured usage', () => {
  it('is exact: small amounts are neither rounded away nor made up of binary fractions', async () => {
    await recordRateCard(fixture(), 'local:test', NOW);
    const r = priceUsage([
      row({ inputTokens: 1, outputTokens: 0 }),
      row({ inputTokens: 2, outputTokens: 0, purpose: 'review' }),
      row({ model: 'synthetic-large', inputTokens: 1_000_000, outputTokens: 1 }),
    ]);
    expect(r.rows.map((x) => x.cost)).toEqual([
      { status: 'priced', currency: 'XTS', amount: '0.000000075', cardId: 'synthetic-card', cardVersion: '1' },
      { status: 'priced', currency: 'XTS', amount: '0.00000015', cardId: 'synthetic-card', cardVersion: '1' },
      { status: 'priced', currency: 'XTS', amount: '3.000015000001', cardId: 'synthetic-card', cardVersion: '1' },
    ]);
    expect(r.totals).toEqual([{ currency: 'XTS', amount: '3.000015225001', rows: 3 }]);
    expect(r).toMatchObject({ complete: true, callsWithUnreportedTokens: 0, unknown: { rows: 0, calls: 0, inputTokens: 0, outputTokens: 0 }, note: COST_NOTE });
    expect(r.cards).toEqual([expect.objectContaining({ cardId: 'synthetic-card', version: '1', effectiveFrom: '2026-12-01' })]);
    // Very large counts stay exact too.
    expect(priceUsage([row({ model: 'synthetic-large', inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: Number.MAX_SAFE_INTEGER })]).totals[0]!.amount).toBe('162129595592.537092740991'); // 9007199254740991 x 18.000001 / 10^6, checked by hand
    expect([formatAmount(0n), formatAmount(1n), formatAmount(1_500_000_000_000n), formatAmount(12_340_000_000_000n)]).toEqual(['0.00', '0.000000000001', '1.50', '12.34']);
  });

  it('a missing price is unknown, never zero: no card yet, a day before the card, a model the card does not name, a near name', async () => {
    const usage = [row({ inputTokens: 1000, outputTokens: 500, calls: 3 })];
    const none = priceUsage(usage);
    expect(none.rows[0]!.cost).toEqual({ status: 'unknown', reason: 'no_rate_card_for_day' });
    expect(none).toMatchObject({ totals: [], complete: false, unknown: { rows: 1, calls: 3, inputTokens: 1000, outputTokens: 500 }, cards: [] });

    await recordRateCard(fixture(), 'local:test', NOW);
    const r = priceUsage([
      row({ day: '2026-11-30', inputTokens: 10 }),
      row({ day: '2026-12-01', inputTokens: 10 }),
      row({ model: 'synthetic-medium', inputTokens: 10 }),
      row({ model: 'synthetic-small-2026', inputTokens: 10 }),
      row({ model: 'Synthetic-Small', inputTokens: 10 }),
      row({ provider: 'other', inputTokens: 10 }),
    ]);
    expect(r.rows.map((x) => x.cost.status === 'unknown' ? x.cost.reason : x.cost.amount)).toEqual([
      'no_rate_card_for_day', '0.00000075', 'model_not_on_rate_card', 'model_not_on_rate_card', 'model_not_on_rate_card', 'model_not_on_rate_card',
    ]);
    expect(r.totals).toEqual([{ currency: 'XTS', amount: '0.00000075', rows: 1 }]);
    expect(r.unknown).toEqual({ rows: 5, calls: 5, inputTokens: 50, outputTokens: 0 });
    expect(r.complete).toBe(false);
  });

  it('uses the card in force on the day of use, keeps currencies apart, and says when calls reported no tokens', async () => {
    await recordRateCard(fixture(), 'local:test', NOW);
    await recordRateCard({ ...fixture(), version: '2', currency: 'XXX', effectiveFrom: '2026-12-15', prices: [{ provider: 'synthetic', model: 'synthetic-small', inputPerMillionTokens: '1', outputPerMillionTokens: '2' }] }, 'local:test', NOW);
    const r = priceUsage([
      row({ day: '2026-12-14', inputTokens: 1_000_000 }),
      row({ day: '2026-12-15', inputTokens: 1_000_000, calls: 4, unreportedCalls: 2 }),
      row({ day: '2026-12-16', model: 'synthetic-large', inputTokens: 5 }), // priced by card 1, not by card 2
    ]);
    expect(r.rows.map((x) => x.cost)).toEqual([
      { status: 'priced', currency: 'XTS', amount: '0.075', cardId: 'synthetic-card', cardVersion: '1' },
      { status: 'priced', currency: 'XXX', amount: '1.00', cardId: 'synthetic-card', cardVersion: '2' },
      { status: 'unknown', reason: 'model_not_on_rate_card' },
    ]);
    expect(r.totals).toEqual([{ currency: 'XTS', amount: '0.075', rows: 1 }, { currency: 'XXX', amount: '1.00', rows: 1 }]);
    expect(r.callsWithUnreportedTokens).toBe(2);
    expect(r.complete).toBe(false);
    expect(r.cards.map((c) => c.version)).toEqual(['1', '2']);
  });
});
