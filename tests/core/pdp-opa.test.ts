/**
 * The PDP against a real OPA server running the repository's policies.
 * Needs an `opa` binary: AEGIS_OPA_BIN, or `opa` on PATH (CI installs the
 * pinned version). Skipped when neither is available.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { OpaPdp } from '../../src/core/pdp.js';
import { PolicyEngine } from '../../src/gateway/policy-engine.js';
import { closedPort } from '../helpers/fake-opa.js';

const opaBin = process.env['AEGIS_OPA_BIN'] ?? 'opa';
const haveOpa = spawnSync(opaBin, ['version'], { encoding: 'utf8' }).status === 0;

describe.skipIf(!haveOpa)('PDP with a real OPA server', () => {
  let server: ChildProcess;
  let pdp: OpaPdp;

  beforeAll(async () => {
    const port = await closedPort();
    server = spawn(opaBin, ['run', '--server', '--addr', `127.0.0.1:${port}`, 'src/governance/policy/opa'], {
      stdio: 'ignore',
    });
    pdp = new OpaPdp({ url: `http://127.0.0.1:${port}`, timeoutMs: 2000 });
    const deadline = Date.now() + 10_000;
    while (!(await pdp.checkHealth()).ok) {
      if (Date.now() > deadline) throw new Error('OPA did not become healthy');
      await new Promise((r) => setTimeout(r, 100));
    }
  }, 15_000);

  afterAll(() => {
    server?.kill();
  });

  const intent = (risk: string, sideEffect: boolean) => ({
    intent: {
      risk_level: risk,
      sensitivity: 'internal',
      side_effect: sideEffect,
      budget: { currency: 'USD', limit: 10 },
      approval_required: false,
    },
    context: { environment: 'development' },
  });

  it('aegis.gateway decisions satisfy the contract', async () => {
    await expect(pdp.decide('aegis.gateway.decision', intent('low', false))).resolves.toMatchObject({
      outcome: 'ALLOW',
      policyId: 'aegis.gateway',
      ruleId: 'allow-low-risk-read',
    });
    await expect(pdp.decide('aegis.gateway.decision', intent('destructive', true))).resolves.toMatchObject({
      outcome: 'AWAIT_APPROVAL',
      ruleId: 'deny-destructive-without-approval',
    });
    const malformed = await pdp.decide('aegis.gateway.decision', { intent: { risk_level: 'low' } });
    expect(malformed).toMatchObject({ outcome: 'DENY', ruleId: 'deny-malformed-intent' });
    expect(malformed.failure).toBeUndefined();
  });

  it('aegis.authz decisions satisfy the contract, including approval config', async () => {
    const decision = await pdp.decide('aegis.authz.decision', {
      agent: { id: 'a1', tenant_id: 't', role: 'operator', scopes: ['database:*'] },
      action: { tool: 'database', action: 'drop', parameters: {} },
      context: { environment: 'production' },
    });
    expect(decision).toMatchObject({
      outcome: 'AWAIT_APPROVAL',
      policyId: 'aegis.authz',
      ruleId: 'database-delete-require-approval',
    });
    expect(decision.result?.['approval_config']).toMatchObject({ min_approvals: 1 });
  });

  it('an undefined policy path is a recorded failure, not an allow', async () => {
    const decision = await pdp.decide('aegis.nonexistent.decision', {});
    expect(decision.outcome).toBe('DENY');
    expect(decision.failure?.kind).toBe('undefined_result');
  });

  it('the gateway rule catalog is served by the policy', async () => {
    const rules = await new PolicyEngine(pdp).getRules();
    expect(rules.length).toBe(11);
    expect(rules.find((r) => r.id === 'deny-malformed-intent')).toEqual({
      id: 'deny-malformed-intent',
      tier: 'deny',
      priority: 200,
    });
  });
});
