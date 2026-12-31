/**
 * Policy decision point (F7): valid decisions pass through, and every OPA
 * failure mode becomes DENY with the failure recorded.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OpaPdp, PDP_FAILURE_RULE_ID } from '../../src/core/pdp.js';
import { closedPort, respondResult, startFakeOpa, type FakeOpa } from '../helpers/fake-opa.js';

const valid = {
  decision: 'ALLOW',
  reason: 'Low-risk read-only operations are allowed',
  policy_id: 'aegis.gateway',
  rule_id: 'allow-low-risk-read',
  rule_ids: ['allow-low-risk-read'],
};

let opa: FakeOpa;
let pdp: OpaPdp;

beforeAll(async () => {
  opa = await startFakeOpa((_req, res) => respondResult(res, valid));
  pdp = new OpaPdp({ url: opa.url, timeoutMs: 200 });
});

afterAll(() => opa.close());

function expectDenied(decision: Awaited<ReturnType<OpaPdp['decide']>>, kind: string) {
  expect(decision.outcome).toBe('DENY');
  expect(decision.ruleId).toBe(PDP_FAILURE_RULE_ID);
  expect(decision.policyId).toBeNull();
  expect(decision.failure?.kind).toBe(kind);
  expect(decision.reason).toContain(kind);
}

describe('valid decisions', () => {
  it('posts the input to the policy path and returns the decision', async () => {
    opa.setHandler((_req, res) => respondResult(res, valid));
    const input = { intent: { risk_level: 'low' } };
    const decision = await pdp.decide('aegis.gateway.decision', input);
    expect(decision).toMatchObject({
      outcome: 'ALLOW',
      policyId: 'aegis.gateway',
      ruleId: 'allow-low-risk-read',
      ruleIds: ['allow-low-risk-read'],
    });
    expect(decision.failure).toBeUndefined();
    const last = opa.requests.at(-1)!;
    expect(last.path).toBe('/v1/data/aegis/gateway/decision');
    expect(last.body).toEqual({ input });
  });

  it('passes extra fields through and defaults rule_ids to [rule_id]', async () => {
    opa.setHandler((_req, res) =>
      respondResult(res, {
        decision: 'AWAIT_APPROVAL',
        reason: 'needs approval',
        policy_id: 'aegis.authz',
        rule_id: 'database-delete-require-approval',
        approval_config: { min_approvals: 1 },
      })
    );
    const decision = await pdp.decide('aegis.authz.decision', {});
    expect(decision.outcome).toBe('AWAIT_APPROVAL');
    expect(decision.ruleIds).toEqual(['database-delete-require-approval']);
    expect(decision.result?.['approval_config']).toEqual({ min_approvals: 1 });
  });

  it('reads REQUIRE_APPROVAL as AWAIT_APPROVAL, and passes on a policy revision when the policy names one', async () => {
    opa.setHandler((_req, res) => respondResult(res, { ...valid, decision: 'REQUIRE_APPROVAL', policy_revision: '2026-12-27.1' }));
    const decision = await pdp.decide('aegis.step.decision', {});
    expect(decision.outcome).toBe('AWAIT_APPROVAL');
    expect(decision.policyRevision).toBe('2026-12-27.1');
    expect(decision.failure).toBeUndefined();

    opa.setHandler((_req, res) => respondResult(res, { ...valid, policy_revision: 7 }));
    expect((await pdp.decide('aegis.step.decision', {})).policyRevision).toBeUndefined(); // not a string: left out, not guessed
    opa.setHandler((_req, res) => respondResult(res, valid));
    expect('policyRevision' in (await pdp.decide('aegis.step.decision', {}))).toBe(false);
  });

  it('returns DENY decisions from policy as decided, not as failures', async () => {
    opa.setHandler((_req, res) => respondResult(res, { ...valid, decision: 'DENY', rule_id: 'default-deny' }));
    const decision = await pdp.decide('aegis.gateway.decision', {});
    expect(decision.outcome).toBe('DENY');
    expect(decision.ruleId).toBe('default-deny');
    expect(decision.failure).toBeUndefined();
  });
});

describe('fail closed', () => {
  it('OPA unreachable', async () => {
    const down = new OpaPdp({ url: `http://127.0.0.1:${await closedPort()}`, timeoutMs: 500 });
    expectDenied(await down.decide('aegis.gateway.decision', {}), 'unreachable');
  });

  it('OPA too slow', async () => {
    opa.setHandler(async (_req, res) => {
      await new Promise((r) => setTimeout(r, 1000));
      respondResult(res, valid);
    });
    const decision = await pdp.decide('aegis.gateway.decision', {});
    expectDenied(decision, 'timeout');
    expect(decision.evaluationMs).toBeLessThan(900);
  });

  it('OPA answers with an HTTP error', async () => {
    opa.setHandler((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end('{"code":"internal_error","message":"eval_conflict_error"}');
    });
    const decision = await pdp.decide('aegis.gateway.decision', {});
    expectDenied(decision, 'http_error');
    expect(decision.failure?.detail).toContain('HTTP 500');
    expect(decision.failure?.detail).toContain('eval_conflict_error');
  });

  it('OPA answers with something that is not JSON', async () => {
    opa.setHandler((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('<html>proxy error</html>');
    });
    expectDenied(await pdp.decide('aegis.gateway.decision', {}), 'invalid_json');
  });

  it('the rule is undefined for the input (no result key)', async () => {
    opa.setHandler((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    expectDenied(await pdp.decide('aegis.missing.decision', {}), 'undefined_result');
  });

  it.each([
    ['a bare boolean', true],
    ['null', null],
    ['an unknown decision', { ...valid, decision: 'MAYBE' }],
    ['a lower-case decision', { ...valid, decision: 'allow' }],
    ['a lower-case approval spelling', { ...valid, decision: 'require_approval' }],
    ['no policy_id', { decision: 'ALLOW', reason: 'r', rule_id: 'x' }],
    ['no rule_id', { decision: 'ALLOW', reason: 'r', policy_id: 'p' }],
    ['an empty rule_id', { ...valid, rule_id: '' }],
    ['a non-string reason', { ...valid, reason: 42 }],
    ['rule_ids not strings', { ...valid, rule_ids: [1] }],
  ])('malformed result: %s', async (_name, result) => {
    opa.setHandler((_req, res) => respondResult(res, result));
    expectDenied(await pdp.decide('aegis.gateway.decision', {}), 'malformed_result');
  });

  it('refuses a policy path that is not dotted identifiers, without calling OPA', async () => {
    const before = opa.requests.length;
    for (const path of ['', 'aegis', '../admin', 'aegis/gateway', 'aegis.gateway.decision?x=1']) {
      expectDenied(await pdp.decide(path, {}), 'invalid_path');
    }
    expect(opa.requests.length).toBe(before);
  });
});

describe('health', () => {
  it('reports OPA up and down', async () => {
    opa.setHandler((_req, res) => {
      res.writeHead(200);
      res.end('{}');
    });
    expect((await pdp.checkHealth()).ok).toBe(true);
    const down = new OpaPdp({ url: `http://127.0.0.1:${await closedPort()}`, timeoutMs: 500 });
    expect((await down.checkHealth()).ok).toBe(false);
  });
});

describe('readData', () => {
  it('returns a document, and throws PdpError when it is undefined, OPA errors or is down', async () => {
    const { PdpError } = await import('../../src/core/pdp.js');
    opa.setHandler((req, res) => {
      if (req.path === '/v1/data/aegis/gateway/catalog') { respondResult(res, [{ id: 'allow-low-risk-read', tier: 'allow', priority: 10 }]); return; }
      res.writeHead(200);
      res.end('{}');
    });
    await expect(pdp.readData('aegis.gateway.catalog')).resolves.toEqual([
      { id: 'allow-low-risk-read', tier: 'allow', priority: 10 },
    ]);
    await expect(pdp.readData('aegis.gateway.nothing')).rejects.toThrow(PdpError);
    await expect(pdp.readData('../x')).rejects.toThrow(/not a dotted policy path/);
    opa.setHandler((_req, res) => { res.writeHead(500); res.end('boom'); });
    await expect(pdp.readData('aegis.gateway.catalog')).rejects.toThrow(/HTTP 500/);
    const down = new OpaPdp({ url: `http://127.0.0.1:${await closedPort()}`, timeoutMs: 500 });
    await expect(down.readData('aegis.gateway.catalog')).rejects.toThrow(/OPA unavailable/);
  });
});
