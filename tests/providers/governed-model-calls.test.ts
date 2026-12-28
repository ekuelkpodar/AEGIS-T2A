/**
 * Enterprise M3, M7: the gate in front of model calls. A prompt goes to the model only on an ALLOW from
 * the `aegis.model` policy; every attempt is one audit event with no prompt or completion text in it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { existsSync, readdirSync, readFileSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, execute, queryAll, runMigrations } from '../../src/core/database.js';
import { hashObject } from '../../src/core/crypto.js';
import { OpaPdp } from '../../src/core/pdp.js';
import { LLMSafetyError, setUsageReporter, type LLMCompletionOptions, type LLMProvider } from '../../src/providers/llm/index.js';
import { setCachedCompletion } from '../../src/providers/llm/prompt-cache.js';
import { readModelUsage, recordModelUsage, tokensUsedOn } from '../../src/providers/llm/usage.js';
import { getLLMGuardrails } from '../../src/security/llm-guardrails.js';
import { MODEL_POLICY_PATH, ModelCallRefusedError, governedComplete } from '../../src/providers/llm/governed.js';
import { closedPort } from '../helpers/fake-opa.js';
import { stubPdp } from '../helpers/stub-pdp.js';

const dbPath = join(tmpdir(), `aegis-model-calls-${randomUUID()}.db`);
const KEYS = ['DATABASE_PATH', 'AEGIS_APPROVED_MODELS', 'PROMPT_CACHE_ENABLED', 'LLM_GUARDRAILS_ENABLED'];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const PROMPT = 'synthetic prompt canary 7f3a';
const REPLY = 'synthetic reply canary 91bc';

function provider(name = 'ollama'): LLMProvider & { asked: LLMCompletionOptions[] } {
  const asked: LLMCompletionOptions[] = [];
  return {
    name, asked,
    complete: async (options) => { asked.push(options); return { content: REPLY, model: options.model ?? 'llama3', usage: { inputTokens: 7, outputTokens: 3 } }; },
    testConnection: async () => true,
  } as LLMProvider & { asked: LLMCompletionOptions[] };
}
const options = (model?: string): LLMCompletionOptions => ({ messages: [{ role: 'user', content: PROMPT }], ...(model ? { model } : {}) });
const who = { purpose: 'plan' as const, actorId: 'olivia', intentId: 'int_model_test' };
const events = () => queryAll<{ actor_id: string; intent_id: string | null; action: string; target_resource: string; inputs_hash: string; outputs_hash: string; success: number; error_code: string | null; policy_decision: string }>(
  "SELECT actor_id, intent_id, action, target_resource, inputs_hash, outputs_hash, success, error_code, policy_decision FROM audit_events WHERE event_type = 'model_called' ORDER BY rowid");
const last = () => events().at(-1)!;
function approve(list: string) {
  if (list) process.env['AEGIS_APPROVED_MODELS'] = list;
  else delete process.env['AEGIS_APPROVED_MODELS'];
  resetConfig();
}

beforeAll(() => {
  process.env['DATABASE_PATH'] = dbPath;
  delete process.env['AEGIS_APPROVED_MODELS'];
  resetConfig();
  runMigrations();
});
afterEach(() => approve(''));
afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetConfig();
});

describe('the gate in front of a model call', () => {
  it('describes the call without the prompt, sends it on an ALLOW, and records it without prompt or reply', async () => {
    approve('ollama:*,anthropic:claude-opus');
    const pdp = stubPdp(() => ({ outcome: 'ALLOW', policyId: 'aegis.model', policyRevision: 'r1', ruleId: 'model-allow-approved' }));
    const p = provider();
    const result = await governedComplete(p, options('llama3'), who, pdp);
    expect(result).toMatchObject({ content: REPLY, fromCache: false });
    expect(p.asked).toHaveLength(1);
    expect(pdp.calls).toEqual([{ path: MODEL_POLICY_PATH, input: { call: { provider: 'ollama', model: 'llama3', purpose: 'plan', approved_models: ['ollama:*', 'anthropic:claude-opus'], tenant_approved_models: [] } } }]);
    const event = last();
    expect(event).toMatchObject({
      actor_id: 'olivia', intent_id: 'int_model_test', action: 'model_call:plan', target_resource: 'ollama:llama3', success: 1, error_code: null,
      policy_decision: 'aegis.model@r1/model-allow-approved/ALLOW',
    });
    // The ledger keeps hashes. What is hashed is the description and sizes, not the prompt or the reply.
    expect(event.inputs_hash).toBe(hashObject({ call: { provider: 'ollama', model: 'llama3', purpose: 'plan' }, messages: 1, promptCharacters: PROMPT.length }));
    expect(event.outputs_hash).toBe(hashObject({ made: true, fromCache: false, answered: true, model: 'llama3', usage: { inputTokens: 7, outputTokens: 3 }, guardrails: 'passed' }));
    expect(JSON.stringify(queryAll('SELECT * FROM audit_events'))).not.toContain('canary');
  });

  it('a model the caller did not choose is described as the provider\'s default', async () => {
    const pdp = stubPdp(() => ({ outcome: 'ALLOW', policyId: 'aegis.model' }));
    await governedComplete(provider('anthropic'), options(), who, pdp);
    expect(pdp.calls[0]!.input.call).toEqual({ provider: 'anthropic', model: 'provider-default', purpose: 'plan', approved_models: [], tenant_approved_models: [] });
  });

  it('on a DENY nothing is sent, the refusal names the rule, and the attempt is recorded', async () => {
    const p = provider();
    const before = events().length;
    const refusal = await governedComplete(p, options('llama3'), who, stubPdp(() => ({ outcome: 'DENY', policyId: 'aegis.model', ruleId: 'model-deny-unapproved', reason: 'not approved' }))).catch((e) => e);
    expect(refusal).toBeInstanceOf(ModelCallRefusedError);
    expect(refusal).toMatchObject({ code: 'policy_denied', ruleId: 'model-deny-unapproved', message: 'not approved' });
    expect(p.asked).toEqual([]);
    expect(events()).toHaveLength(before + 1);
    expect(last()).toMatchObject({ success: 0, error_code: 'policy_denied', target_resource: 'ollama:llama3', policy_decision: 'aegis.model/model-deny-unapproved/DENY' });
    expect(last().outputs_hash).toBe(hashObject({ made: false, fromCache: false, answered: false, model: null, usage: null, guardrails: 'not_reached' }));
  });

  it('any answer that is not an ALLOW sends nothing', async () => {
    for (const outcome of ['AWAIT_APPROVAL', 'DENY'] as const) {
      const p = provider();
      await expect(governedComplete(p, options(), who, stubPdp(() => ({ outcome, policyId: 'aegis.model' })))).rejects.toBeInstanceOf(ModelCallRefusedError);
      expect(p.asked, outcome).toEqual([]);
    }
  });

  it('with no policy engine nothing is sent, and the record says the decision was unavailable', async () => {
    const p = provider();
    const refusal = await governedComplete(p, options(), who, new OpaPdp({ url: `http://127.0.0.1:${await closedPort()}`, timeoutMs: 300 })).catch((e) => e);
    expect(refusal).toMatchObject({ name: 'ModelCallRefusedError', code: 'policy_unavailable' });
    expect(p.asked).toEqual([]);
    expect(last()).toMatchObject({ success: 0, error_code: 'policy_unavailable', policy_decision: 'none/pdp-failure/UNAVAILABLE' });
  });

  it('a model that fails is recorded as a call made and not answered, and its error reaches the caller unchanged', async () => {
    const failing = { name: 'ollama', complete: async () => { throw new Error('connect ECONNREFUSED'); }, testConnection: async () => false } as LLMProvider;
    await expect(governedComplete(failing, options(), who, stubPdp(() => ({ outcome: 'ALLOW', policyId: 'aegis.model' })))).rejects.toThrow('connect ECONNREFUSED');
    expect(last()).toMatchObject({ success: 0, error_code: 'model_error' });
    expect(last().outputs_hash).toBe(hashObject({ made: true, fromCache: false, answered: false, model: null, usage: null, guardrails: 'not_reached' }));
  });

  describe('the tenant the call is made for', () => {
    const at = new Date().toISOString();
    const tenantApproves = (tenantId: string, models: string[]) => execute(
      `INSERT INTO tenant_policy (tenant_id, version, release_freeze, approved_models, updated_at, updated_by) VALUES (?, 1, 0, ?, ?, 'test')
       ON CONFLICT(tenant_id) DO UPDATE SET approved_models = excluded.approved_models`, [tenantId, JSON.stringify(models), at]);
    const member = (principalId: string, tenantId: string) => execute(
      "INSERT OR REPLACE INTO governed_principals (principal_id, tenant_id, kind, status, created_at, updated_at) VALUES (?, ?, 'user', 'active', ?, ?)", [principalId, tenantId, at, at]);
    const intentOf = (intentId: string, tenantId: string | null) => execute(
      `INSERT OR REPLACE INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, policy_status, confidence, created_at, updated_at, tenant_id)
       VALUES (?, 'someone', 'test', '{}', 'low', 'internal', '{}', 'approved', 0.9, ?, ?, ?)`, [intentId, at, at, tenantId]);
    const sent = async (context: { purpose: 'intent' | 'plan' | 'build'; actorId: string; intentId?: string }) => {
      const pdp = stubPdp(() => ({ outcome: 'ALLOW', policyId: 'aegis.model' }));
      await governedComplete(provider(), options('llama3'), context, pdp);
      return pdp.calls[0]!.input.call.tenant_approved_models;
    };

    it('its approved list is read from stored state: the stored intent\'s tenant, or else the caller\'s', async () => {
      tenantApproves('tenant-m1', ['ollama:llama3']);
      tenantApproves('tenant-m2', ['anthropic:*']);
      member('mia', 'tenant-m1');
      member('noor', 'tenant-m2');
      intentOf('int_m1', 'tenant-m1');
      intentOf('int_none', null);

      expect(await sent({ purpose: 'intent', actorId: 'mia' })).toEqual(['ollama:llama3']); // no intent stored yet: the caller's tenant
      expect(await sent({ purpose: 'plan', actorId: 'mia', intentId: 'int_m1' })).toEqual(['ollama:llama3']);
      // The stored intent's tenant decides, whoever the call names as actor.
      expect(await sent({ purpose: 'plan', actorId: 'noor', intentId: 'int_m1' })).toEqual(['ollama:llama3']);
      expect(await sent({ purpose: 'intent', actorId: 'noor' })).toEqual(['anthropic:*']);
      // No tenant: a single-tenant installation, an installation operator, an unknown caller.
      expect(await sent({ purpose: 'plan', actorId: 'olivia', intentId: 'int_none' })).toEqual([]);
      expect(await sent({ purpose: 'build', actorId: 'root' })).toEqual([]);
      // A stored list that cannot be read sets no limit of the tenant's own; the installation's list still applies.
      execute("UPDATE tenant_policy SET approved_models = 'not json' WHERE tenant_id = 'tenant-m1'");
      expect(await sent({ purpose: 'intent', actorId: 'mia' })).toEqual([]);
    });
  });

  describe('measured usage', () => {
    const at = new Date().toISOString();
    const today = at.slice(0, 10);
    const allow = () => stubPdp(() => ({ outcome: 'ALLOW', policyId: 'aegis.model' }));
    const silent = (name: string): LLMProvider => ({ name, complete: async (o) => ({ content: REPLY, model: o.model ?? 'm' }), testConnection: async () => true }) as LLMProvider;
    afterEach(() => { vi.restoreAllMocks(); delete process.env['PROMPT_CACHE_ENABLED']; });

    it('is counted for the tenant the call is made for, as the provider reported it, and read back by that tenant only', async () => {
      execute("INSERT OR REPLACE INTO governed_principals (principal_id, tenant_id, kind, status, created_at, updated_at) VALUES ('uma', 'tenant-u1', 'user', 'active', ?, ?)", [at, at]);
      execute("INSERT OR REPLACE INTO governed_principals (principal_id, tenant_id, kind, status, created_at, updated_at) VALUES ('vic', 'tenant-u2', 'user', 'active', ?, ?)", [at, at]);
      const none = readModelUsage(null).length;
      const uma = { purpose: 'intent' as const, actorId: 'uma' };
      await governedComplete(provider(), options('llama3-u'), uma, allow());
      await governedComplete(provider(), options('llama3-u'), uma, allow());
      await governedComplete(provider(), options('llama3-u'), { ...uma, purpose: 'plan' }, allow());
      await governedComplete(provider(), options('llama3-u'), { purpose: 'intent', actorId: 'vic' }, allow());
      expect(readModelUsage('tenant-u1')).toEqual([
        { day: today, provider: 'ollama', model: 'llama3-u', purpose: 'intent', calls: 2, unreportedCalls: 0, inputTokens: 14, outputTokens: 6 },
        { day: today, provider: 'ollama', model: 'llama3-u', purpose: 'plan', calls: 1, unreportedCalls: 0, inputTokens: 7, outputTokens: 3 },
      ]);
      expect(readModelUsage('tenant-u2')).toEqual([{ day: today, provider: 'ollama', model: 'llama3-u', purpose: 'intent', calls: 1, unreportedCalls: 0, inputTokens: 7, outputTokens: 3 }]);
      expect(readModelUsage('tenant-u3')).toEqual([]);
      expect(readModelUsage(null)).toHaveLength(none); // nothing was added to the rows of no tenant
    });

    it('a provider that reports no counts adds a call and no tokens: nothing is estimated', async () => {
      execute("INSERT OR REPLACE INTO governed_principals (principal_id, tenant_id, kind, status, created_at, updated_at) VALUES ('wes', 'tenant-u4', 'user', 'active', ?, ?)", [at, at]);
      await governedComplete(silent('quiet'), options('q1'), { purpose: 'intent', actorId: 'wes' }, allow());
      expect(readModelUsage('tenant-u4')).toEqual([{ day: today, provider: 'quiet', model: 'q1', purpose: 'intent', calls: 1, unreportedCalls: 1, inputTokens: 0, outputTokens: 0 }]);
    });

    it('a refused call, a failed call and a cached completion add nothing; a completion the guardrails block was still paid for', async () => {
      execute("INSERT OR REPLACE INTO governed_principals (principal_id, tenant_id, kind, status, created_at, updated_at) VALUES ('xan', 'tenant-u5', 'user', 'active', ?, ?)", [at, at]);
      const xan = { purpose: 'intent' as const, actorId: 'xan' };
      await governedComplete(provider(), options('m5'), xan, stubPdp(() => ({ outcome: 'DENY', policyId: 'aegis.model' }))).catch(() => undefined);
      const failing = { name: 'ollama', complete: async () => { throw new Error('down'); }, testConnection: async () => false } as LLMProvider;
      await governedComplete(failing, options('m5'), xan, allow()).catch(() => undefined);
      process.env['PROMPT_CACHE_ENABLED'] = 'true';
      resetConfig();
      setCachedCompletion('ollama:u5', options('m5'), { content: REPLY, model: 'm5' });
      await governedComplete(provider(), options('m5'), { ...xan, cacheModel: 'ollama:u5' }, allow());
      expect(readModelUsage('tenant-u5')).toEqual([]);

      vi.spyOn(getLLMGuardrails(), 'checkOutput').mockResolvedValue({ safe: false, violations: [{ type: 'secret_exposure' }], riskScore: 100, allowWithWarning: false } as never);
      await governedComplete(provider(), options('m5'), xan, allow()).catch(() => undefined);
      expect(readModelUsage('tenant-u5')).toEqual([{ day: today, provider: 'ollama', model: 'm5', purpose: 'intent', calls: 1, unreportedCalls: 0, inputTokens: 7, outputTokens: 3 }]);
    });

    it('the policy is told the day\'s measured total and the tenant\'s limit, for a tenant\'s call only', async () => {
      execute("INSERT OR REPLACE INTO governed_principals (principal_id, tenant_id, kind, status, created_at, updated_at) VALUES ('yan', 'tenant-u6', 'user', 'active', ?, ?)", [at, at]);
      execute("INSERT INTO tenant_policy (tenant_id, version, release_freeze, daily_token_limit, updated_at, updated_by) VALUES ('tenant-u6', 1, 0, 25, ?, 'test')", [at]);
      const yan = { purpose: 'intent' as const, actorId: 'yan' };
      const asked = async (context: typeof yan | { purpose: 'build'; actorId: string }) => {
        const pdp = allow();
        await governedComplete(provider(), options('m6'), context, pdp);
        return pdp.calls[0]!.input.call.tenant_usage;
      };
      expect(await asked(yan)).toEqual({ tokens_today: 0, daily_limit: 25 });
      expect(await asked(yan)).toEqual({ tokens_today: 10, daily_limit: 25 }); // 7 in and 3 out were reported for the first call
      expect(await asked({ purpose: 'build', actorId: 'root' })).toBeUndefined();
      // Yesterday's usage is not today's.
      recordModelUsage({ tenantId: 'tenant-u6', provider: 'ollama', model: 'm6', purpose: 'intent', usage: { inputTokens: 5000, outputTokens: 5000 }, at: new Date(Date.now() - 36 * 3600 * 1000) });
      expect(tokensUsedOn('tenant-u6')).toBe(20);
    });

    it('a call for no tenant is counted under no tenant', async () => {
      const before = readModelUsage(null).filter((u) => u.model === 'm-none');
      await governedComplete(provider(), options('m-none'), { purpose: 'build', actorId: 'root' }, allow());
      const after = readModelUsage(null).filter((u) => u.model === 'm-none');
      expect(after).toEqual([{ day: today, provider: 'ollama', model: 'm-none', purpose: 'build', calls: (before[0]?.calls ?? 0) + 1, unreportedCalls: 0, inputTokens: (before[0]?.inputTokens ?? 0) + 7, outputTokens: (before[0]?.outputTokens ?? 0) + 3 }]);
    });
  });

  describe('what is handed back', () => {
    const allow = () => stubPdp(() => ({ outcome: 'ALLOW', policyId: 'aegis.model' }));
    const outputs = (o: Record<string, unknown>) => hashObject(o);
    afterEach(() => {
      vi.restoreAllMocks();
      setUsageReporter(null);
      delete process.env['PROMPT_CACHE_ENABLED'];
      delete process.env['LLM_GUARDRAILS_ENABLED'];
    });

    it('a completion the output guardrails block is not handed back, and the record says so', async () => {
      vi.spyOn(getLLMGuardrails(), 'checkOutput').mockResolvedValue({ safe: false, violations: [{ type: 'secret_exposure' }], riskScore: 100, allowWithWarning: false } as never);
      const p = provider();
      const refusal = await governedComplete(p, options('llama3'), who, allow()).catch((e) => e);
      expect(refusal).toBeInstanceOf(LLMSafetyError);
      expect(p.asked).toHaveLength(1);
      expect(last()).toMatchObject({ success: 0, error_code: 'output_blocked' });
      expect(last().outputs_hash).toBe(outputs({ made: true, fromCache: false, answered: false, model: null, usage: { inputTokens: 7, outputTokens: 3 }, guardrails: 'blocked' }));
    });

    it('a completion the guardrails redact is handed back redacted', async () => {
      vi.spyOn(getLLMGuardrails(), 'checkOutput').mockResolvedValue({ safe: true, violations: [], sanitizedOutput: '[REDACTED]', riskScore: 10, allowWithWarning: true } as never);
      const result = await governedComplete(provider(), options('llama3'), who, allow());
      expect(result.content).toBe('[REDACTED]');
      expect(last().outputs_hash).toBe(outputs({ made: true, fromCache: false, answered: true, model: 'llama3', usage: { inputTokens: 7, outputTokens: 3 }, guardrails: 'sanitized' }));
    });

    it('with LLM_GUARDRAILS_ENABLED=false the check is not run, and the record says it was off', async () => {
      process.env['LLM_GUARDRAILS_ENABLED'] = 'false';
      resetConfig();
      const check = vi.spyOn(getLLMGuardrails(), 'checkOutput');
      await governedComplete(provider(), options('llama3'), who, allow());
      expect(check).not.toHaveBeenCalled();
      expect(last().outputs_hash).toBe(outputs({ made: true, fromCache: false, answered: true, model: 'llama3', usage: { inputTokens: 7, outputTokens: 3 }, guardrails: 'off' }));
    });

    it('a cached completion is decided, checked and recorded like any other, and the model is not asked', async () => {
      process.env['PROMPT_CACHE_ENABLED'] = 'true';
      resetConfig();
      const asked = options('llama3-cache-test');
      setCachedCompletion('ollama:cache-test', asked, { content: REPLY, model: 'llama3' });
      const check = vi.spyOn(getLLMGuardrails(), 'checkOutput');
      const pdp = allow();
      const p = provider();
      const result = await governedComplete(p, asked, { ...who, cacheModel: 'ollama:cache-test' }, pdp);
      expect(result).toMatchObject({ content: REPLY, fromCache: true });
      expect(p.asked).toEqual([]);
      expect(pdp.calls).toHaveLength(1);
      expect(check).toHaveBeenCalledTimes(1);
      expect(last()).toMatchObject({ success: 1, target_resource: 'ollama:llama3-cache-test' });
      expect(last().outputs_hash).toBe(outputs({ made: false, fromCache: true, answered: true, model: 'llama3', usage: null, guardrails: 'passed' }));

      // Without a cache name the cache is not used.
      await governedComplete(p, asked, who, pdp);
      expect(p.asked).toHaveLength(1);
    });

    it('a cached completion is not handed back when the policy refuses the call', async () => {
      process.env['PROMPT_CACHE_ENABLED'] = 'true';
      resetConfig();
      const asked = options('llama3-cache-denied');
      setCachedCompletion('ollama:cache-denied', asked, { content: REPLY, model: 'llama3' });
      await expect(governedComplete(provider(), asked, { ...who, cacheModel: 'ollama:cache-denied' }, stubPdp(() => ({ outcome: 'DENY', policyId: 'aegis.model', ruleId: 'model-deny-unapproved' }))))
        .rejects.toMatchObject({ code: 'policy_denied' });
    });

    it('measured usage is reported for a call made for an agent, and not for a cached completion', async () => {
      const reports: unknown[] = [];
      setUsageReporter((r) => { reports.push(r); });
      const forAgent = { ...options('llama3-usage'), agentContext: { agentId: 'agent-1', tenantId: 'tenant-1' } } as LLMCompletionOptions;
      await governedComplete(provider(), forAgent, who, allow());
      expect(reports).toEqual([{ agentId: 'agent-1', tenantId: 'tenant-1', model: 'llama3-usage', inputTokens: 7, outputTokens: 3 }]);
      process.env['PROMPT_CACHE_ENABLED'] = 'true';
      resetConfig();
      setCachedCompletion('ollama:usage', forAgent, { content: REPLY, model: 'llama3' });
      await governedComplete(provider(), forAgent, { ...who, cacheModel: 'ollama:usage' }, allow());
      expect(reports).toHaveLength(1);
    });
  });

  it('an approved list that is not in the form <provider>:<model> stops the configuration from loading, so nothing is sent', async () => {
    process.env['AEGIS_APPROVED_MODELS'] = 'ollama';
    resetConfig();
    const p = provider();
    await expect(governedComplete(p, options(), who, stubPdp(() => ({ outcome: 'ALLOW' })))).rejects.toThrow('Invalid configuration');
    expect(p.asked).toEqual([]);
  });

  it('no file in src calls a provider\'s complete() except the gate and the providers themselves', () => {
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []));
    const callers = files('src').filter((f) => !f.startsWith(join('src', 'providers')) && /\b(provider|llmProvider|getLLMProvider\(\))\.complete\(/i.test(readFileSync(f, 'utf8')));
    expect(callers).toEqual([]);
    const gated = files('src').filter((f) => readFileSync(f, 'utf8').includes('governedComplete(') && !f.startsWith(join('src', 'providers')));
    expect(gated.sort()).toEqual([join('src', 'api', 'routes.ts'), join('src', 'gateway', 'intent-parser.ts'), join('src', 'planner', 'index.ts')]);
  });
});

const opaBin = process.env['AEGIS_OPA_BIN'] ?? 'opa';
const haveOpa = spawnSync(opaBin, ['version'], { stdio: 'ignore' }).status === 0;

describe.skipIf(!haveOpa)('with the repository\'s aegis.model policy in a real OPA', () => {
  let opa: ChildProcess;
  let pdp: OpaPdp;
  beforeAll(async () => {
    const port = await closedPort();
    opa = spawn(opaBin, ['run', '--server', '--addr', `127.0.0.1:${port}`, 'src/governance/policy/opa'], { stdio: 'ignore' });
    pdp = new OpaPdp({ url: `http://127.0.0.1:${port}`, timeoutMs: 2000 });
    for (let i = 0; i < 100; i++) {
      if ((await fetch(`http://127.0.0.1:${port}/health`).catch(() => null))?.ok) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('OPA did not start');
  });
  afterAll(() => { opa.kill(); });

  it('with no approved list the configured provider is used', async () => {
    const p = provider();
    await governedComplete(p, options('llama3'), who, pdp);
    expect(p.asked).toHaveLength(1);
    expect(last().policy_decision).toMatch(/^aegis\.model@[0-9.-]+\/model-allow-no-approved-list\/ALLOW$/);
  });

  it('with an approved list only a listed provider and model is sent a prompt', async () => {
    approve('ollama:llama3');
    const p = provider();
    await governedComplete(p, options('llama3'), who, pdp);
    expect(last().policy_decision).toMatch(/\/model-allow-approved\/ALLOW$/);
    await expect(governedComplete(p, options('mistral'), who, pdp)).rejects.toMatchObject({ code: 'policy_denied', ruleId: 'model-deny-unapproved' });
    await expect(governedComplete(p, options(), who, pdp)).rejects.toMatchObject({ code: 'policy_denied', ruleId: 'model-deny-unapproved' });
    await expect(governedComplete(provider('openai'), options('llama3'), who, pdp)).rejects.toMatchObject({ code: 'policy_denied' });
    expect(p.asked).toHaveLength(1);
  });

  it('a tenant\'s own list narrows the installation\'s for calls made for that tenant, and cannot widen it', async () => {
    const at = new Date().toISOString();
    execute("INSERT OR REPLACE INTO governed_principals (principal_id, tenant_id, kind, status, created_at, updated_at) VALUES ('tess', 'tenant-real-m', 'user', 'active', ?, ?)", [at, at]);
    execute(`INSERT INTO tenant_policy (tenant_id, version, release_freeze, approved_models, updated_at, updated_by) VALUES ('tenant-real-m', 1, 0, '["ollama:llama3","openai:*"]', ?, 'test')
             ON CONFLICT(tenant_id) DO UPDATE SET approved_models = excluded.approved_models`, [at]);
    const tess = { purpose: 'intent' as const, actorId: 'tess' };
    approve('ollama:*');
    const p = provider();
    await governedComplete(p, options('llama3'), tess, pdp);
    await expect(governedComplete(p, options('mistral'), tess, pdp)).rejects.toMatchObject({ code: 'policy_denied', ruleId: 'model-deny-unapproved-by-tenant' });
    expect(last()).toMatchObject({ actor_id: 'tess', success: 0, error_code: 'policy_denied', target_resource: 'ollama:mistral' });
    // The tenant lists openai, the installation does not: still refused, by the installation's rule.
    await expect(governedComplete(provider('openai'), options('gpt'), tess, pdp)).rejects.toMatchObject({ code: 'policy_denied', ruleId: 'model-deny-unapproved' });
    // Someone outside that tenant is not held to its list.
    await governedComplete(p, options('mistral'), who, pdp);
    expect(p.asked.map((o) => o.model)).toEqual(['llama3', 'mistral']);
  });

  it('a tenant at its daily token limit gets no further model calls; the call that crossed it was not stopped', async () => {
    const at = new Date().toISOString();
    execute("INSERT OR REPLACE INTO governed_principals (principal_id, tenant_id, kind, status, created_at, updated_at) VALUES ('zed', 'tenant-real-z', 'user', 'active', ?, ?)", [at, at]);
    execute("INSERT INTO tenant_policy (tenant_id, version, release_freeze, daily_token_limit, updated_at, updated_by) VALUES ('tenant-real-z', 1, 0, 15, ?, 'test')", [at]);
    const zed = { purpose: 'intent' as const, actorId: 'zed' };
    const p = provider();
    await governedComplete(p, options('llama3'), zed, pdp); // 10 tokens reported: under 15
    await governedComplete(p, options('llama3'), zed, pdp); // 20 now: this call crossed the limit and was not stopped
    await expect(governedComplete(p, options('llama3'), zed, pdp)).rejects.toMatchObject({ code: 'policy_denied', ruleId: 'model-deny-tenant-token-limit' });
    expect(p.asked).toHaveLength(2);
    expect(last()).toMatchObject({ actor_id: 'zed', success: 0, error_code: 'policy_denied' });
    expect(tokensUsedOn('tenant-real-z')).toBe(20);
    // Another caller, of no tenant, is not held to it.
    await governedComplete(p, options('llama3'), who, pdp);
    expect(p.asked).toHaveLength(3);
  });
});
