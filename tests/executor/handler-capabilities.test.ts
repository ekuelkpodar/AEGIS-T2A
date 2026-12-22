/**
 * Enterprise M0: every executor handler is classified, and a live handler
 * must have a contract test that calls it.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Executor } from '../../src/executor/index.js';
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

  it('simulated handlers return canned results and change nothing', async () => {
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
});
