/**
 * The enforcement proxy keeps an audit event for every outcome once the
 * agent is known, not only for a decision the policy engine made. Before
 * this, a refusal for the rate limit or the budget, a denial because the
 * policy engine failed, and an action let through by an override token left
 * no event.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { EnforcementProxy } from '../../src/governance/proxy/EnforcementProxy';
import { TokenService } from '../../src/governance/token/TokenService';

type Recorded = { event_type: string; decision: string; decision_reason: string; agent_id: string; tenant_id: string; tool: string; action: string; correlation_id: string };

let tokens: TokenService;
let bearer: string;
beforeAll(async () => {
  tokens = await TokenService.createWithGeneratedKeys({ algorithm: 'RS256', token_ttl_seconds: 3600, refresh_ttl_seconds: 86400, issuer: 'test-issuer', audience: 'test-audience' });
  bearer = `Bearer ${(await tokens.issueToken({ agent_id: 'agent-1', tenant_id: 'tenant-1', role: 'operator', scopes: ['*'] })).access_token}`;
});

/** A proxy whose neighbours are stand-ins; `evaluations` counts how often the policy engine was asked. */
function build(options: { evaluate?: () => Promise<unknown>; rate?: boolean; budget?: boolean; override?: boolean }) {
  const events: Recorded[] = [];
  let evaluations = 0;
  const policyEngine = {
    getVersion: () => 'v-test',
    evaluate: async () => { evaluations += 1; return (options.evaluate ?? (async () => ({ decision: 'ALLOW', reason: 'allowed by test policy', policy_version: 'v-test', evaluation_ms: 1 })))(); },
  };
  const proxy = new EnforcementProxy(
    { port: 0, host: '127.0.0.1', timeout_ms: 1000, max_body_size: '1mb', shadow_mode: false, fail_closed: true },
    tokens,
    policyEngine as never,
    {
      auditLogger: { log: async (event) => { events.push(event as never); } },
      rateLimiter: { checkRate: async () => ({ allowed: options.rate !== false, reset_at: new Date(Date.now() + 60_000) }), recordRequest: async () => undefined } as never,
      budgetChecker: { checkBudget: async () => (options.budget === false ? { allowed: false, usage: { current: 10, limit: 10, remaining: 0 } } : { allowed: true }), recordUsage: async () => undefined } as never,
      approvalService: { createApprovalRequest: async () => ({ id: 'r1' }), validateOverrideToken: async () => ({ valid: options.override === true, approval_request_id: 'r1' }) } as never,
      environment: 'test',
    },
  );
  return { proxy, events, evaluations: () => evaluations };
}
const ask = (proxy: EnforcementProxy, extra: Record<string, unknown> = {}) => proxy.processAction({ authorization: bearer, tool: 'database', action: 'get', parameters: { id: '1' }, metadata: { correlation_id: 'c-1' }, ...extra } as never);
const summary = (events: Recorded[]) => events.map((e) => [e.event_type, e.decision, e.agent_id, e.tenant_id, e.tool, e.action, e.correlation_id]);

describe('enforcement proxy: an audit event for every outcome', () => {
  it('a decision the policy engine made has one event, as before', async () => {
    const { proxy, events } = build({});
    expect((await ask(proxy)).allowed).toBe(true);
    expect(summary(events)).toEqual([['action_allowed', 'ALLOW', 'agent-1', 'tenant-1', 'database', 'get', 'c-1']]);
  });

  it('a denial because the policy engine failed has one, with the reason', async () => {
    const { proxy, events } = build({ evaluate: async () => { throw new Error('policy engine unreachable'); } });
    const res = await ask(proxy);
    expect(res.allowed).toBe(false);
    expect(summary(events)).toEqual([['action_denied', 'DENY', 'agent-1', 'tenant-1', 'database', 'get', 'c-1']]);
    expect(events[0]!.decision_reason).toBe(res.message);
    // Nobody listens for the proxy's 'error' event here, as nobody does in the server. Before, that made the
    // call throw and the denial below was never returned.
    expect(res.message).toBe('Internal error - request denied (fail-closed)');
    // With a listener, it hears the error and the answer is the same.
    const heard: unknown[] = [];
    const listening = build({ evaluate: async () => { throw new Error('policy engine unreachable'); } });
    listening.proxy.on('error', (e) => heard.push(e));
    expect([(await ask(listening.proxy)).allowed, heard.length]).toEqual([false, 1]);
  });

  it('a refusal for the rate limit, and one for the budget, each have one, and the policy engine is not asked', async () => {
    for (const refused of [{ rate: false }, { budget: false }]) {
      const { proxy, events, evaluations } = build(refused);
      const res = await ask(proxy);
      expect([res.allowed, evaluations()], JSON.stringify(refused)).toEqual([false, 0]);
      expect(summary(events), JSON.stringify(refused)).toEqual([['action_denied', 'DENY', 'agent-1', 'tenant-1', 'database', 'get', 'c-1']]);
      expect(events[0]!.decision_reason).toBe(res.message);
    }
  });

  it('an action let through by an override token has one that says so, and the policy engine is not asked', async () => {
    const { proxy, events, evaluations } = build({ override: true });
    const res = await ask(proxy, { override_token: 'an-override-token' });
    expect([res.allowed, evaluations()]).toEqual([true, 0]);
    expect(summary(events)).toEqual([['action_allowed', 'ALLOW', 'agent-1', 'tenant-1', 'database', 'get', 'c-1']]);
    expect(events[0]!.decision_reason).toBe('Action approved via override token');
  });

  it('with no token, or one that is not valid, there is no agent to record it for, and no event', async () => {
    const { proxy, events, evaluations } = build({});
    for (const authorization of [undefined, 'Bearer not-a-token', 'Basic abc']) expect((await proxy.processAction({ authorization, tool: 'database', action: 'get', parameters: {} } as never)).allowed).toBe(false);
    expect([events, evaluations()]).toEqual([[], 0]);
  });

  it('an audit log that fails does not change the answer', async () => {
    const { proxy } = build({ evaluate: async () => { throw new Error('policy engine unreachable'); } });
    (proxy as unknown as { auditLogger: { log: () => Promise<void> } }).auditLogger = { log: async () => { throw new Error('disk full'); } };
    proxy.on('audit_error', () => undefined);
    expect((await ask(proxy)).allowed).toBe(false);
  });
});
