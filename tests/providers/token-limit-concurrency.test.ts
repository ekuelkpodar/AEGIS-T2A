/**
 * Enterprise M7, as it is today: a tenant's daily token limit when calls
 * arrive together. The gate gives the policy the day's measured total and
 * adds to it after a model answers, so calls that start together are all
 * judged against the same total. These tests measure that gap; they do not
 * approve of it. A reservation before the call is not built yet
 * (docs/enterprise/STATUS.md).
 */
import { randomUUID } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, execute, runMigrations } from '../../src/core/database.js';
import { governedComplete } from '../../src/providers/llm/governed.js';
import { type LLMCompletionOptions, type LLMProvider } from '../../src/providers/llm/index.js';
import { tokensUsedOn } from '../../src/providers/llm/usage.js';
import { stubPdp } from '../helpers/stub-pdp.js';

const dbPath = join(tmpdir(), `aegis-token-limit-${randomUUID()}.db`);
const KEYS = ['DATABASE_PATH', 'AEGIS_APPROVED_MODELS', 'PROMPT_CACHE_ENABLED', 'LLM_GUARDRAILS_ENABLED'];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const at = new Date().toISOString();
const LIMIT = 15;
const PER_CALL = 10; // 7 in and 3 out, as the provider below reports

beforeAll(() => {
  process.env['DATABASE_PATH'] = dbPath;
  delete process.env['AEGIS_APPROVED_MODELS'];
  resetConfig();
  runMigrations();
});
afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  resetConfig();
});

function tenant(tenantId: string, user: string): { purpose: 'plan'; actorId: string } {
  execute("INSERT INTO tenants (tenant_id, display_name, status, created_at, updated_at) VALUES (?, 'T', 'active', ?, ?)", [tenantId, at, at]);
  execute("INSERT INTO governed_principals (principal_id, tenant_id, kind, status, created_at, updated_at) VALUES (?, ?, 'user', 'active', ?, ?)", [user, tenantId, at, at]);
  execute('INSERT INTO tenant_policy (tenant_id, version, release_freeze, daily_token_limit, updated_at, updated_by) VALUES (?, 1, 0, ?, ?, \'test\')', [tenantId, LIMIT, at]);
  return { purpose: 'plan', actorId: user };
}
/** The limit rule of the model policy, as model.rego states it: refused once the day's total has reached the limit. */
const limitPolicy = () => stubPdp((_path, input) => {
  const usage = (input as { call: { tenant_usage?: { tokens_today: number; daily_limit: number | null } } }).call.tenant_usage;
  return usage && usage.daily_limit !== null && usage.tokens_today >= usage.daily_limit
    ? { outcome: 'DENY', policyId: 'aegis.model', ruleId: 'model-deny-tenant-token-limit', reason: 'the tenant has reached its daily token limit' }
    : { outcome: 'ALLOW', policyId: 'aegis.model', ruleId: 'model-allow-approved' };
});
/** A provider whose answers are held back until `release()`, so that every call is in flight at once. */
function heldProvider(): { provider: LLMProvider; release: () => void; asked: () => number } {
  let asked = 0;
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  return {
    provider: {
      name: 'synthetic',
      complete: async (o: LLMCompletionOptions) => { asked += 1; await gate; return { content: 'ok', model: o.model ?? 'synthetic-small', usage: { inputTokens: 7, outputTokens: 3 } }; },
      testConnection: async () => true,
    } as LLMProvider,
    release: open, asked: () => asked,
  };
}
const options: LLMCompletionOptions = { messages: [{ role: 'user', content: 'synthetic' }], model: 'synthetic-small' };
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('a daily token limit when calls arrive together (as it is today)', () => {
  it('one after another, the limit holds to within one call: the call that crosses it goes through and the next is refused', async () => {
    const who = tenant('tenant-seq', 'sam');
    const pdp = limitPolicy();
    const results: string[] = [];
    for (let i = 0; i < 5; i++) {
      const held = heldProvider(); held.release();
      results.push(await governedComplete(held.provider, options, who, pdp).then(() => 'sent', (e: { code?: string }) => e.code ?? 'error'));
    }
    expect(results).toEqual(['sent', 'sent', 'policy_denied', 'policy_denied', 'policy_denied']);
    expect(tokensUsedOn('tenant-seq')).toBe(2 * PER_CALL); // 20 against a limit of 15: over by 5, less than one call
  });

  it('five at once all go through: each is judged against a total that none of them has added to yet', async () => {
    const who = tenant('tenant-burst', 'bea');
    const pdp = limitPolicy();
    const held = heldProvider();
    const calls = Array.from({ length: 5 }, () => governedComplete(held.provider, options, who, pdp).then(() => 'sent', (e: { code?: string }) => e.code ?? 'error'));
    await settle();
    // Measured here: all five requests are with the provider before any has answered.
    expect(held.asked()).toBe(5);
    expect(pdp.calls.map((c) => (c.input as { call: { tenant_usage: { tokens_today: number } } }).call.tenant_usage.tokens_today)).toEqual([0, 0, 0, 0, 0]);
    held.release();
    expect(await Promise.all(calls)).toEqual(['sent', 'sent', 'sent', 'sent', 'sent']);
    // 50 tokens against a limit of 15: over by 35, which is the whole burst less what the limit allows.
    expect(tokensUsedOn('tenant-burst')).toBe(5 * PER_CALL);
    // Once they have answered, the limit is seen again.
    const after = heldProvider(); after.release();
    await expect(governedComplete(after.provider, options, who, pdp)).rejects.toMatchObject({ code: 'policy_denied', ruleId: 'model-deny-tenant-token-limit' });
    expect(after.asked()).toBe(0);
  });

  it('one tenant\'s burst does not count against another', async () => {
    const who = tenant('tenant-quiet', 'quinn');
    const held = heldProvider(); held.release();
    await governedComplete(held.provider, options, who, limitPolicy());
    expect(tokensUsedOn('tenant-quiet')).toBe(PER_CALL);
    expect(tokensUsedOn('tenant-burst')).toBe(5 * PER_CALL);
  });
});
