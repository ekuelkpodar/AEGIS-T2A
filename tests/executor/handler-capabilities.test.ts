/**
 * Enterprise M0: every executor handler is classified, and a live handler
 * must have a contract test that calls it.
 */
import { describe, it, expect, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Executor } from '../../src/executor/index.js';
import type { PlanStep } from '../../src/core/types.js';
import { CAPABILITY_MATURITY, HANDLER_CAPABILITIES, handlerCapability } from '../../src/executor/capabilities.js';

const root = resolve(__dirname, '../..');

describe('executor handler capabilities', () => {
  it('classifies exactly the handlers the executor registers', async () => {
    const executor = new Executor();
    await executor.initialize();
    expect(HANDLER_CAPABILITIES.map((c) => c.adapter).sort()).toEqual(executor.listHandlers());
  });

  it('uses each adapter name once and only known maturity labels', () => {
    const names = HANDLER_CAPABILITIES.map((c) => c.adapter);
    expect(new Set(names).size).toBe(names.length);
    for (const c of HANDLER_CAPABILITIES) expect(CAPABILITY_MATURITY).toContain(c.maturity);
  });

  it('requires a contract test for every live handler', () => {
    const withoutContract = HANDLER_CAPABILITIES.filter((c) => c.mode === 'live' && c.contractTests.length === 0);
    // The only allowed gap is the one that predates this check. Do not add to it:
    // a new live handler needs a contract test.
    expect(withoutContract.map((c) => c.adapter)).toEqual(['zapier']);
    for (const c of withoutContract) {
      expect(c.missingContractReason).toBeTruthy();
      expect(c.maturity).toBe('planned');
    }
  });

  it('names contract tests that exist and mention the handler', () => {
    for (const c of HANDLER_CAPABILITIES.filter((x) => x.contractTests.length > 0)) {
      for (const file of c.contractTests) {
        const path = join(root, file);
        expect(existsSync(path), `${c.adapter}: ${file} is missing`).toBe(true);
        expect(readFileSync(path, 'utf8'), `${file} never mentions '${c.adapter}'`).toContain(`'${c.adapter}'`);
      }
    }
  });

  it('never rates a simulated handler above simulated, or a live one without tests as tested', () => {
    for (const c of HANDLER_CAPABILITIES) {
      if (c.mode === 'simulated') expect(c.maturity).toBe('simulated');
      if (c.mode === 'live' && c.contractTests.length === 0) expect(c.maturity).toBe('planned');
    }
    expect(handlerCapability('shell')?.mode).toBe('simulated');
    expect(handlerCapability('nope')).toBeUndefined();
  });

  it('simulated handlers, called directly, return canned results and change nothing', async () => {
    const executor = new Executor();
    await executor.initialize();
    const handlers = (executor as unknown as { toolHandlers: Map<string, (p: Record<string, unknown>) => Promise<Record<string, unknown>>> }).toolHandlers;
    const marker = join(root, 'tests', 'executor', 'should-never-exist.txt');
    const shell = await handlers.get('shell')!({ command: `touch ${marker}` });
    expect(String(shell['stdout'])).toContain('[MOCK]');
    expect(existsSync(marker)).toBe(false);
    for (const name of ['file', 'database', 'aws', 'github', 'notification']) {
      const out = await handlers.get(name)!({ operation: 'write', path: marker, service: 's3', endpoint: '/x', channel: 'c' });
      expect(out['mock'], name).toBe(true);
    }
    expect(existsSync(marker)).toBe(false);
  });

  describe('asked to do real work (Enterprise M3)', () => {
    const step = (toolAdapter: string, parameters: Record<string, unknown> = {}): PlanStep => ({
      stepId: 'stp_test', planId: 'pln_test', sequenceNumber: 0, action: 'do', description: 'test', toolAdapter, parameters, sideEffect: true,
      dependencies: [], requiredCapabilities: [], idempotencyKey: 'k', estimatedCost: 3, estimatedDuration: 1, riskLevel: 'low', approvalRequired: false, timeout: 1000,
    });
    const context = { workflowId: 'wfl_test', planId: 'pln_test', intentId: 'int_test', variables: new Map(), stepOutputs: new Map() };
    const fresh = async () => { const e = new Executor({ dlpEnabled: false }); await e.initialize(); return e; };

    it('every simulated handler refuses with simulation_only, charges nothing and reports no output', async () => {
      const executor = await fresh();
      const simulated = HANDLER_CAPABILITIES.filter((c) => c.mode === 'simulated').map((c) => c.adapter);
      expect(simulated).toEqual(['shell', 'file', 'database', 'aws', 'github', 'notification']);
      for (const name of [...simulated, 'aws:ec2', 'github:issues']) {
        const result = await executor.executeStep(step(name, { command: 'true', operation: 'write' }), context);
        expect(result, name).toMatchObject({ status: 'failed', errorCode: 'simulation_only', outputs: {}, costIncurred: 0 });
        expect(result.error, name).toMatch(/^simulation_only: the (shell|file|database|aws|github|notification) adapter is a stand-in/);
        expect(JSON.stringify(result), name).not.toContain('mock');
      }
    });

    it('a handler the installation registers under the same name replaces the stand-in', async () => {
      const executor = await fresh();
      executor.registerHandler('github', async () => ({ created: 42 }));
      const result = await executor.executeStep(step('github:issues'), context);
      expect(result).toMatchObject({ status: 'completed', outputs: { created: 42, usedAdapter: 'github:issues' } });
      expect(result.errorCode).toBeUndefined();
      expect((await executor.executeStep(step('aws'), context)).errorCode).toBe('simulation_only'); // the others are unchanged
    });

    it('an adapter nobody registered is capability_unavailable, and a configured fallback is not used in its place', async () => {
      const executor = await fresh();
      const result = await executor.executeStep(step('mainframe'), context);
      expect(result).toMatchObject({ status: 'failed', errorCode: 'capability_unavailable', costIncurred: 0 });

      // The plan was authorized for `mainframe:batch`. A fallback to a handler that works must not run instead.
      const ran = vi.fn(async () => ({ ok: true }));
      executor.registerHandler('http', ran);
      const catalog = await import('../../src/integrations/index.js');
      const spy = vi.spyOn(catalog.getIntegrationCatalog(), 'getFallbackAdapter').mockReturnValue('http');
      try {
        const substituted = await executor.executeStep(step('mainframe:batch'), context);
        expect(substituted).toMatchObject({ status: 'failed', errorCode: 'capability_unavailable' });
        expect(substituted.error).toContain('a fallback, http, is configured, but the plan was not authorized to use it');
        expect(ran).not.toHaveBeenCalled();
      } finally { spy.mockRestore(); }
    });

    it('zapier with no endpoint configured is capability_unavailable, not a completed step', async () => {
      expect(process.env['ZAPIER_MCP_ENDPOINT']).toBeUndefined();
      const result = await (await fresh()).executeStep(step('zapier', { actionId: 'send_email' }), context);
      expect(result).toMatchObject({ status: 'failed', errorCode: 'capability_unavailable', outputs: {} });
    });

    it('a handler whose answer says it failed is a failed step', async () => {
      const executor = await fresh();
      const handlers = (executor as unknown as { toolHandlers: Map<string, unknown> }).toolHandlers;
      expect(handlers.has('zapier')).toBe(true);
      // The zapier handler turns { success: false } into a thrown error; check the rule on the client's shape.
      const { ZapierMcpClient } = await import('../../src/integrations/index.js');
      const spy = vi.spyOn(ZapierMcpClient.prototype, 'execute').mockResolvedValue({ success: false, status: 200, error: 'quota exceeded' });
      try {
        const again = await fresh();
        const result = await again.executeStep(step('zapier', { actionId: 'send_email' }), context);
        expect(result).toMatchObject({ status: 'failed', error: 'Zapier action failed: quota exceeded' });
        expect(result.errorCode).toBeUndefined(); // it ran and failed; it was not unavailable
      } finally { spy.mockRestore(); }
    });
  });
});
