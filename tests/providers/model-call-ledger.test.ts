/**
 * Enterprise M7: the ledger of model calls. One row per request sent to a
 * provider, with no prompt or reply in it; nothing for a refused call or a
 * cached completion; one tenant's rows only; cost per call only where the
 * tokens were reported and a price is recorded.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, execute, queryAll, runMigrations } from '../../src/core/database.js';
import { ModelCallQueryError, modelCostOfIntent, promptTemplateDigest, readModelCalls, recordModelCall } from '../../src/providers/llm/calls.js';
import { governedComplete } from '../../src/providers/llm/governed.js';
import { type LLMCompletionOptions, type LLMProvider } from '../../src/providers/llm/index.js';
import { setCachedCompletion } from '../../src/providers/llm/prompt-cache.js';
import { recordRateCard } from '../../src/providers/llm/rate-card.js';
import { getLLMGuardrails } from '../../src/security/llm-guardrails.js';
import { stubPdp } from '../helpers/stub-pdp.js';

const dbPath = join(tmpdir(), `aegis-model-call-ledger-${randomUUID()}.db`);
const KEYS = ['DATABASE_PATH', 'AEGIS_APPROVED_MODELS', 'PROMPT_CACHE_ENABLED', 'LLM_GUARDRAILS_ENABLED'];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const SYSTEM = 'synthetic system template canary 4c1d';
const PROMPT = 'synthetic prompt canary 7f3a';
const REPLY = 'synthetic reply canary 91bc';
const at = new Date().toISOString();
const DAY = at.slice(0, 10);
const TODAY = { from: DAY, to: DAY };

type Answer = { usage?: { inputTokens: number; outputTokens: number }; fail?: boolean; model?: string };
function provider(answer: Answer = { usage: { inputTokens: 1_000_000, outputTokens: 0 } }): LLMProvider {
  return {
    name: 'synthetic',
    complete: async (options: LLMCompletionOptions) => {
      if (answer.fail) throw new Error('connection reset');
      return { content: REPLY, model: answer.model ?? options.model ?? 'synthetic-small', ...(answer.usage ? { usage: answer.usage } : {}) };
    },
    testConnection: async () => true,
  } as LLMProvider;
}
const options = (model = 'synthetic-large', system = true): LLMCompletionOptions => ({ messages: [...(system ? [{ role: 'system' as const, content: SYSTEM }] : []), { role: 'user' as const, content: PROMPT }], model });
const allow = () => stubPdp(() => ({ outcome: 'ALLOW', policyId: 'aegis.model', policyRevision: 'r1', ruleId: 'model-allow-approved' }));
const stored = () => queryAll<Record<string, unknown>>('SELECT * FROM model_calls ORDER BY at, call_id');

beforeAll(() => {
  process.env['DATABASE_PATH'] = dbPath;
  delete process.env['AEGIS_APPROVED_MODELS'];
  resetConfig();
  runMigrations();
  for (const [tenant, user, intent, sensitivity] of [['tenant-a', 'olivia', 'int_ledger_a', 'confidential'], ['tenant-b', 'mallory', 'int_ledger_b', 'internal']] as const) {
    execute("INSERT INTO tenants (tenant_id, display_name, status, created_at, updated_at) VALUES (?, 'T', 'active', ?, ?)", [tenant, at, at]);
    execute("INSERT INTO governed_principals (principal_id, tenant_id, kind, status, created_at, updated_at) VALUES (?, ?, 'user', 'active', ?, ?)", [user, tenant, at, at]);
    execute(`INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, policy_status, confidence, created_at, updated_at, tenant_id)
             VALUES (?, ?, 'test', '{}', 'low', ?, '{}', 'approved', 0.9, ?, ?, ?)`, [intent, user, sensitivity, at, at, tenant]);
  }
});
beforeEach(() => { execute('DELETE FROM model_calls'); execute('DELETE FROM rate_cards'); });
afterEach(() => { vi.restoreAllMocks(); delete process.env['PROMPT_CACHE_ENABLED']; resetConfig(); });
afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  resetConfig();
});

const forA = { purpose: 'plan' as const, actorId: 'olivia', intentId: 'int_ledger_a' };

describe('what the gate adds to the ledger', () => {
  it('one row for an answered call: who, which intent, the model that answered, the reported tokens, a digest and the intent\'s classification', async () => {
    await governedComplete(provider({ usage: { inputTokens: 1200, outputTokens: 34 }, model: 'synthetic-large-2026-12' }), options(), forA, allow());
    const page = readModelCalls('tenant-a', TODAY);
    expect(page.calls).toHaveLength(1);
    expect(page.calls[0]).toMatchObject({
      provider: 'synthetic', model: 'synthetic-large-2026-12', purpose: 'plan', actorId: 'olivia', intentId: 'int_ledger_a', outcome: 'answered',
      inputTokens: 1200, outputTokens: 34, dataClassification: 'confidential', policyDecision: 'aegis.model@r1/model-allow-approved/ALLOW',
      promptTemplateDigest: promptTemplateDigest([{ role: 'system', content: SYSTEM }]),
    });
    expect(page.calls[0]!.callId).toMatch(/^mcall_[0-9a-f-]{36}$/);
    // Neither the prompt, its template nor the reply is in the row.
    expect(JSON.stringify(stored())).not.toContain('canary');
  });

  it('the digest is of the system messages only; with none there is none', async () => {
    expect(promptTemplateDigest([{ role: 'user', content: PROMPT }])).toBeNull();
    const one = promptTemplateDigest([{ role: 'system', content: SYSTEM }, { role: 'user', content: 'a' }]);
    expect(promptTemplateDigest([{ role: 'system', content: SYSTEM }, { role: 'user', content: 'something else entirely' }, { role: 'assistant', content: 'x' }])).toBe(one);
    expect(promptTemplateDigest([{ role: 'system', content: `${SYSTEM}.` }])).not.toBe(one);
    expect(promptTemplateDigest([{ role: 'system', content: 'a' }, { role: 'system', content: 'b' }])).not.toBe(promptTemplateDigest([{ role: 'system', content: 'ab' }]));
    await governedComplete(provider(), options('synthetic-large', false), { purpose: 'plan', actorId: 'olivia' }, allow());
    expect(readModelCalls('tenant-a', TODAY).calls[0]).toMatchObject({ promptTemplateDigest: null, intentId: null, dataClassification: null });
  });

  it('a call that reported no tokens says so; a request that failed and a reply that was withheld each have a row', async () => {
    await governedComplete(provider({}), options(), forA, allow());
    await governedComplete(provider({ fail: true }), options(), forA, allow()).catch(() => undefined);
    vi.spyOn(getLLMGuardrails(), 'checkOutput').mockResolvedValue({ safe: false, violations: [{ type: 'secret_exposure' }], riskScore: 100, allowWithWarning: false } as never);
    await governedComplete(provider({ usage: { inputTokens: 9, outputTokens: 9 } }), options(), forA, allow()).catch(() => undefined);
    const byOutcome = Object.fromEntries(readModelCalls('tenant-a', TODAY).calls.map((c) => [c.outcome, c]));
    expect(byOutcome['answered']).toMatchObject({ inputTokens: null, outputTokens: null, cost: { status: 'unknown', reason: 'tokens_not_reported' } });
    // Sent, no answer: the model asked for, and no counts. Whether the provider charged is not known here.
    expect(byOutcome['no_answer']).toMatchObject({ model: 'synthetic-large', inputTokens: null, cost: { status: 'unknown', reason: 'tokens_not_reported' } });
    // Withheld by the output checks: it was still answered by the provider, and its tokens are counted.
    expect(byOutcome['blocked']).toMatchObject({ inputTokens: 9, outputTokens: 9 });
  });

  it('nothing for a call the policy refused, one it could not decide, or a completion the cache served', async () => {
    await governedComplete(provider(), options(), forA, stubPdp(() => ({ outcome: 'DENY', policyId: 'aegis.model', ruleId: 'model-deny-unapproved', reason: 'no' }))).catch(() => undefined);
    await governedComplete(provider(), options(), forA, stubPdp(() => ({ outcome: 'DENY', reason: 'down', failure: { kind: 'unreachable', detail: 'x' } }))).catch(() => undefined);
    process.env['PROMPT_CACHE_ENABLED'] = 'true'; resetConfig();
    setCachedCompletion('synthetic-large', options(), { content: REPLY, model: 'synthetic-large' });
    const cached = await governedComplete(provider(), options(), { ...forA, cacheModel: 'synthetic-large' }, allow());
    expect(cached.fromCache).toBe(true);
    expect(stored()).toEqual([]);
  });

  it('a ledger that cannot be written does not take the completion away', async () => {
    execute('ALTER TABLE model_calls RENAME TO model_calls_gone');
    try {
      expect((await governedComplete(provider(), options(), forA, allow())).content).toBe(REPLY);
    } finally { execute('ALTER TABLE model_calls_gone RENAME TO model_calls'); }
  });
});

describe('reading the ledger', () => {
  const add = (tenantId: string | null, over: Partial<Parameters<typeof recordModelCall>[0]> = {}) => recordModelCall({
    tenantId, provider: 'synthetic', model: 'synthetic-large', purpose: 'plan', actorId: 'someone', outcome: 'answered',
    usage: { inputTokens: 1_000_000, outputTokens: 0 }, messages: [], policyDecision: 'aegis.model/x/ALLOW', ...over,
  });

  it('holds one tenant only, and the rows of no tenant are no tenant\'s', () => {
    const a = add('tenant-a'); const b = add('tenant-b'); const none = add(null);
    expect(readModelCalls('tenant-a', TODAY).calls.map((c) => c.callId)).toEqual([a]);
    expect(readModelCalls('tenant-b', TODAY).calls.map((c) => c.callId)).toEqual([b]);
    expect(readModelCalls(null, TODAY).calls.map((c) => c.callId)).toEqual([none]);
    expect(readModelCalls('tenant-c', TODAY).calls).toEqual([]);
    // An intent of another tenant narrows to nothing: the tenant is always part of the question.
    add('tenant-b', { intentId: 'int_ledger_b' });
    expect(readModelCalls('tenant-a', TODAY, { intentId: 'int_ledger_b' }).calls).toEqual([]);
    expect(readModelCalls('tenant-b', TODAY, { intentId: 'int_ledger_b' }).calls).toHaveLength(1);
  });

  it('prices each call by the card for its day, or says why not; a period and a limit bound what is read', async () => {
    const card = JSON.parse(readFileSync('tests/fixtures/rates/rate-card-synthetic.json', 'utf8')) as Record<string, unknown>;
    await recordRateCard({ ...card, effectiveFrom: '2026-12-01' }, 'local:test');
    const old = add('tenant-a', { at: new Date('2026-11-30T23:59:59.000Z') });
    const first = add('tenant-a', { at: new Date('2026-12-05T10:00:00.000Z') });
    const second = add('tenant-a', { at: new Date('2026-12-06T10:00:00.000Z'), model: 'not-on-the-card' });
    const third = add('tenant-a', { at: new Date('2026-12-07T10:00:00.000Z'), usage: null });
    const all = readModelCalls('tenant-a', { from: '2026-11-01', to: '2026-12-31' });
    expect(all.calls.map((c) => [c.callId, c.cost.status === 'priced' ? `${c.cost.amount} ${c.cost.currency}` : c.cost.reason])).toEqual([
      [third, 'tokens_not_reported'], [second, 'model_not_on_rate_card'], [first, '3.00 XTS'], [old, 'no_rate_card_for_day'],
    ]);
    expect(all.limits).toEqual({ maxCalls: 100, callsRead: 4, stoppedAtLimit: false });
    expect(readModelCalls('tenant-a', { from: '2026-12-05', to: '2026-12-06' }).calls.map((c) => c.callId)).toEqual([second, first]);
    const limited = readModelCalls('tenant-a', { from: '2026-11-01', to: '2026-12-31' }, { maxCalls: 2 });
    expect([limited.calls.map((c) => c.callId), limited.limits]).toEqual([[third, second], { maxCalls: 2, callsRead: 2, stoppedAtLimit: true }]);
    for (const bad of [0, 501, 1.5, Number.NaN]) expect(() => readModelCalls('tenant-a', TODAY, { maxCalls: bad })).toThrow(ModelCallQueryError);
    expect(all.notHere).toContain('The prompt and the reply: neither is kept');
  });
});

describe('the model cost of one intent', () => {
  const add = (tenantId: string | null, intentId: string | undefined, over: Partial<Parameters<typeof recordModelCall>[0]> = {}) => recordModelCall({
    tenantId, provider: 'synthetic', model: 'synthetic-large', purpose: 'plan', actorId: 'olivia', outcome: 'answered', intentId,
    usage: { inputTokens: 1_000_000, outputTokens: 0 }, messages: [], policyDecision: 'aegis.model/x/ALLOW', at: new Date('2026-12-10T10:00:00.000Z'), ...over,
  });
  const card = () => JSON.parse(readFileSync('tests/fixtures/rates/rate-card-synthetic.json', 'utf8')) as Record<string, unknown>;

  it('how a workflow leads to its intent: the workflow\'s own stored row names it', () => {
    expect(queryAll<{ name: string }>("SELECT name FROM pragma_table_info('workflows')").map((c) => c.name)).toContain('intent_id');
    expect(queryAll<{ name: string }>("SELECT name FROM pragma_table_info('model_calls')").map((c) => c.name)).toContain('intent_id');
  });

  it('there is none for an intent that does not exist, and an intent with no call says so without reading as zero', () => {
    expect(modelCostOfIntent('int_no_such')).toBeNull();
    const none = modelCostOfIntent('int_ledger_a')!;
    expect(none).toMatchObject({ intentId: 'int_ledger_a', tied: false, calls: { sent: 0 }, tokens: { input: 0, output: 0 }, cost: { totals: [], unknownCalls: 0, complete: false } });
    expect(none.note).toMatch(/^No model call in the ledger is tied to this intent\. That is not a cost of zero\./);
  });

  it('adds up the calls that name the intent in the intent\'s own tenant, and nothing else', async () => {
    await recordRateCard({ ...card(), effectiveFrom: '2026-12-01' }, 'local:test');
    add('tenant-a', 'int_ledger_a');
    add('tenant-a', 'int_ledger_a', { model: 'synthetic-small', usage: { inputTokens: 2_000_000, outputTokens: 1_000_000 }, at: new Date('2026-12-11T10:00:00.000Z') });
    add('tenant-a', 'int_ledger_a', { outcome: 'blocked', usage: { inputTokens: 1_000_000, outputTokens: 0 } });
    add('tenant-a', undefined); // for no intent
    add('tenant-a', 'int_other'); // another intent
    add('tenant-b', 'int_ledger_a'); // a row of another tenant that names this intent is not this intent's
    add('tenant-b', 'int_ledger_b', { model: 'synthetic-small', usage: { inputTokens: 4_000_000, outputTokens: 0 } });
    const a = modelCostOfIntent('int_ledger_a')!;
    expect(a).toMatchObject({
      tied: true, calls: { sent: 3, answered: 2, blocked: 1, noAnswer: 0, tokensNotReported: 0 }, tokens: { input: 4_000_000, output: 1_000_000 },
      cost: { totals: [{ currency: 'XTS', amount: '6.45', rows: 2 }], unknownCalls: 0, complete: true },
    });
    expect(a.note).toMatch(/^Added up from the ledger rows that name this intent/);
    expect(modelCostOfIntent('int_ledger_b')!.cost.totals).toEqual([{ currency: 'XTS', amount: '0.30', rows: 1 }]);
  });

  it('is not complete when a call reported no tokens, a model has no price, or a day has no card', async () => {
    await recordRateCard({ ...card(), effectiveFrom: '2026-12-01' }, 'local:test');
    add('tenant-a', 'int_ledger_a');
    add('tenant-a', 'int_ledger_a', { usage: null, outcome: 'no_answer' });
    expect(modelCostOfIntent('int_ledger_a')).toMatchObject({ calls: { sent: 2, noAnswer: 1, tokensNotReported: 1 }, cost: { totals: [{ amount: '3.00' }], unknownCalls: 1, complete: false } });
    execute('DELETE FROM model_calls');
    add('tenant-a', 'int_ledger_a', { model: 'not-on-the-card' });
    add('tenant-a', 'int_ledger_a', { at: new Date('2026-11-30T10:00:00.000Z') });
    expect(modelCostOfIntent('int_ledger_a')).toMatchObject({ tokens: { input: 2_000_000 }, cost: { totals: [], unknownCalls: 2, complete: false } });
  });
});

