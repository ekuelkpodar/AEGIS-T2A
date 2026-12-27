/**
 * Enterprise M3: connector manifests for the executor's live handlers.
 * Parameters are checked against the operation just before use, and the
 * operation's own effect is what the policy is asked about.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resetConfig } from '../../src/core/config.js';
import { computePlanChecksum } from '../../src/core/crypto.js';
import { closeDatabase, execute, runMigrations } from '../../src/core/database.js';
import { generateIntentId, generatePlanId, generateStepId } from '../../src/core/ids.js';
import type { PlanManifest, PlanStep } from '../../src/core/types.js';
import { authorizedStepExecutor } from '../../src/executor/authorized-step.js';
import { HANDLER_CAPABILITIES } from '../../src/executor/capabilities.js';
import { Executor } from '../../src/executor/index.js';
import { HTTP_MANIFEST, WEBHOOK_MANIFEST, ZAPIER_MANIFEST, isGenericWrite, manifestFor, operationFor, parameterProblem } from '../../src/executor/manifests.js';
import { stubPdp } from '../helpers/stub-pdp.js';

const dbPath = join(tmpdir(), `aegis-manifests-${randomUUID()}.db`);
beforeAll(() => { process.env['DATABASE_PATH'] = dbPath; resetConfig(); runMigrations(); });
afterAll(() => { closeDatabase(); if (existsSync(dbPath)) unlinkSync(dbPath); delete process.env['DATABASE_PATH']; resetConfig(); });

const stepOf = (toolAdapter: string, parameters: Record<string, unknown>, over: Partial<PlanStep> = {}): PlanStep => ({
  stepId: generateStepId(), planId: 'pln_t', sequenceNumber: 0, action: 'call', description: 'call', toolAdapter, parameters, sideEffect: false,
  dependencies: [], requiredCapabilities: [], idempotencyKey: 'k', estimatedCost: 1, estimatedDuration: 1, riskLevel: 'low', approvalRequired: false, timeout: 1000, ...over,
});
const context = { workflowId: 'wfl_t', planId: 'pln_t', intentId: 'int_t', variables: new Map(), stepOutputs: new Map() };

describe('the manifests', () => {
  it('cover the live handlers that are verified, and say what each operation is', () => {
    const live = HANDLER_CAPABILITIES.filter((c) => c.mode === 'live' && c.maturity !== 'planned').map((c) => c.adapter);
    expect(live).toEqual(['http', 'webhook']);
    for (const adapter of live) expect(manifestFor(adapter)?.id).toBe(adapter);
    expect(manifestFor('http:request')).toBe(HTTP_MANIFEST);
    // zapier is listed, at the maturity its capability entry gives, as one write that can reach anywhere.
    expect(manifestFor('zapier')).toBe(ZAPIER_MANIFEST);
    expect([ZAPIER_MANIFEST.maturity, ZAPIER_MANIFEST.generic, ZAPIER_MANIFEST.contractTests]).toEqual([HANDLER_CAPABILITIES.find((c) => c.adapter === 'zapier')!.maturity, true, []]);
    expect(ZAPIER_MANIFEST.operations.map((o) => [o.operationId, o.effect])).toEqual([['zapier.execute', 'write']]);
    // Every adapter the capability list calls live has a manifest; the stand-ins have none.
    for (const c of HANDLER_CAPABILITIES) expect(manifestFor(c.adapter) !== undefined, c.adapter).toBe(c.mode === 'live');
    expect(HTTP_MANIFEST.operations.map((o) => [o.operationId, o.effect, o.providerIdempotency])).toEqual([['http.read', 'read', true], ['http.write', 'write', false]]);
    expect(WEBHOOK_MANIFEST.operations.map((o) => [o.operationId, o.effect])).toEqual([['webhook.invoke', 'write']]);
    for (const m of [HTTP_MANIFEST, WEBHOOK_MANIFEST]) {
      expect([m.owner, m.version, m.maturity]).toEqual(['platform-engineering', '1.0.0', 'local_integration_tested']);
      for (const file of m.contractTests) expect(existsSync(join(__dirname, '../..', file)), file).toBe(true);
    }
  });

  it('select the operation from the method, in any letter case', () => {
    const id = (adapter: string, parameters: Record<string, unknown>) => operationFor(adapter, parameters)?.operationId;
    expect(id('http', { url: 'https://example.com' })).toBe('http.read');
    expect(id('http', { url: 'https://example.com', method: 'head' })).toBe('http.read');
    for (const method of ['POST', 'put', 'Patch', 'DELETE']) expect(id('http:request', { url: 'https://example.com', method }), method).toBe('http.write');
    expect(id('webhook:invoke', { url: 'https://example.com' })).toBe('webhook.invoke');
    expect(id('mainframe', {})).toBeUndefined();
  });

  it('say what is wrong with parameters, without repeating their values', () => {
    expect(parameterProblem('http', { url: 'https://example.com/a', headers: { accept: 'application/json' } })).toBeNull();
    expect(parameterProblem('http', { url: 'https://example.com/a', method: 'post', body: { a: 1 } })).toBeNull();
    expect(parameterProblem('http', {})).toMatch(/^http\.read: url: /);
    expect(parameterProblem('http', { url: 'file:///etc/passwd' })).toBe('http.read: url: must be an http or https URL');
    expect(parameterProblem('http', { url: 'https://example.com', method: 'TRACE' })).toMatch(/^http\.read: method: /);
    expect(parameterProblem('http', { url: 'https://example.com', body: { a: 1 } })).toBe('http.read: unrecognized parameter(s): body'); // a read carries no body
    expect(parameterProblem('http', { url: 'https://example.com', query: { secret: 'hunter2' }, timeout: 5 })).toBe('http.read: unrecognized parameter(s): query, timeout');
    expect(parameterProblem('webhook', { url: 'https://example.com', method: 'GET' })).toMatch(/^webhook\.invoke: method: /);
    expect(parameterProblem('http', { url: 'https://example.com', headers: { authorization: 42 } })).toMatch(/^http\.read: headers\.authorization: /);
    expect(parameterProblem('mainframe', { anything: true })).toBeNull(); // no manifest, nothing to check against
    expect(parameterProblem('zapier', { actionId: 'send_email', input: { to: 'a' } })).toBeNull();
    expect(parameterProblem('zapier:run', { capability: 'send_email', anything: 'else' })).toBeNull();
    expect(parameterProblem('zapier', { input: { to: 'a' } })).toBe('zapier.execute: (parameters): actionId (or action, or capability) must name the Zapier action');
  });
});

describe('in the executor', () => {
  it('parameters that are not the operation\'s are refused before anything is sent', async () => {
    const executor = new Executor({ dlpEnabled: false });
    await executor.initialize();
    const sent = vi.spyOn(globalThis, 'fetch');
    try {
      const result = await executor.executeStep(stepOf('http:request', { url: 'https://example.com', query: { a: 'hunter2' } }), context);
      expect(result).toMatchObject({ status: 'failed', errorCode: 'invalid_parameters', outputs: {}, costIncurred: 0 });
      expect(result.error).toBe('invalid_parameters: http.read: unrecognized parameter(s): query; nothing was run');
      expect(JSON.stringify(result.error)).not.toContain('hunter2');
      expect((await executor.executeStep(stepOf('webhook', { url: 'ftp://example.com' }), context)).errorCode).toBe('invalid_parameters');
      expect(sent).not.toHaveBeenCalled();
    } finally { sent.mockRestore(); }
  });

  it('a handler the installation registers is not held to the built-in manifest', async () => {
    const executor = new Executor({ dlpEnabled: false });
    await executor.initialize();
    executor.registerHandler('http', async (params) => ({ got: Object.keys(params) }));
    const result = await executor.executeStep(stepOf('http:request', { endpoint: 'internal', query: {} }), context);
    expect(result).toMatchObject({ status: 'completed', outputs: { got: ['endpoint', 'query'] } });
  });
});

describe('at the step gate', () => {
  function store(step: PlanStep): PlanManifest {
    const now = new Date().toISOString();
    const planId = generatePlanId();
    const intentId = generateIntentId();
    const plan: PlanManifest = {
      planId, intentId, version: 1, createdAt: now, updatedAt: now, steps: [{ ...step, planId }], totalEstimatedCost: 1, totalEstimatedDuration: 1,
      riskLevel: 'medium', approvalRequired: false, checksum: '',
    };
    plan.checksum = computePlanChecksum(plan);
    execute(
      `INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, policy_status, confidence, created_at, updated_at)
       VALUES (?, 'user-1', 'test', '{}', 'medium', 'internal', '{}', 'approved', 0.9, ?, ?)`, [intentId, now, now]);
    execute(
      `INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at)
       VALUES (?, ?, 1, ?, 1, 1, 'medium', 0, ?, ?, ?)`, [planId, intentId, JSON.stringify(plan.steps), plan.checksum, now, now]);
    return plan;
  }

  it('a step labelled a read that calls a writing operation is put to the policy as a write', async () => {
    const asked = async (toolAdapter: string, parameters: Record<string, unknown>, sideEffect: boolean) => {
      const plan = store(stepOf(toolAdapter, parameters, { sideEffect, riskLevel: 'medium' }));
      const pdp = stubPdp(() => ({ outcome: 'ALLOW', policyId: 'aegis.step' }));
      await authorizedStepExecutor(async (s) => ({ stepId: s.stepId, status: 'completed', outputs: {}, durationMs: 1, costIncurred: 0 }), pdp)(
        plan.steps[0]!, { ...context, planId: plan.planId, intentId: plan.intentId });
      return pdp.calls[0]!.input.step.side_effect;
    };
    expect(await asked('http:request', { url: 'https://example.com/items/1', method: 'DELETE' }, false)).toBe(true);
    expect(await asked('http:request', { url: 'https://example.com/items', method: 'post' }, false)).toBe(true);
    expect(await asked('webhook:invoke', { url: 'https://example.com/hook' }, false)).toBe(true);
    expect(await asked('http:request', { url: 'https://example.com/items' }, false)).toBe(false); // a real read stays a read
    expect(await asked('http:request', { url: 'https://example.com/items' }, true)).toBe(true); // the plan may say more, never less
  });

  it('a write through a generic adapter is flagged to the policy; a read is not', async () => {
    const flagged = async (toolAdapter: string, parameters: Record<string, unknown>) => {
      const plan = store(stepOf(toolAdapter, parameters, { sideEffect: true }));
      const pdp = stubPdp(() => ({ outcome: 'ALLOW', policyId: 'aegis.step' }));
      await authorizedStepExecutor(async (s) => ({ stepId: s.stepId, status: 'completed', outputs: {}, durationMs: 1, costIncurred: 0 }), pdp)(
        plan.steps[0]!, { ...context, planId: plan.planId, intentId: plan.intentId });
      return pdp.calls[0]!.input.step.generic_write;
    };
    expect(await flagged('http:request', { url: 'https://example.com/items', method: 'POST', body: {} })).toBe(true);
    expect(await flagged('webhook:invoke', { url: 'https://example.com/hook' })).toBe(true);
    expect(await flagged('http:request', { url: 'https://example.com/items' })).toBe(false);
    expect(await flagged('zapier:run', { actionId: 'lookup_row' })).toBe(true); // what a Zapier action does is not known here
    expect(await flagged('mainframe:batch', { job: 'x' })).toBe(false); // no manifest: not known to be generic; it has no handler either
    expect(isGenericWrite('http', { url: 'https://example.com', method: 'delete' })).toBe(true);
  });
});
