/**
 * Enterprise M2: who can reach the governance proxy's routes.
 *
 * Before this test's change every one of the 30 routes below answered a caller with no credentials,
 * including token issue (any role, any tenant) and the approval vote (any approver name and role, taken
 * from the body). Now a route is open only if it is on a short list; everything else needs an installation
 * operator's bearer token, verified the way the main application verifies one.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { issueDevToken, resolveAuthSettings, type Role } from '../../src/api/auth.js';
import { createGovernanceRoutes } from '../../src/governance/api/routes';
import { OPEN_ROUTES, operatorAccess, operatorAuthSettings } from '../../src/governance/api/access';
import { getConfig, resetConfig } from '../../src/core/config.js';

const SECRET = 'governance-proxy-secret-at-least-32-chars';
const auth = resolveAuthSettings({ nodeEnv: 'test', jwtSecret: SECRET, jwtAlgorithm: 'HS256', jwtPublicKeyFile: undefined, jwtIssuer: undefined, jwtAudience: undefined });
const token = (sub: string, roles: Role[]) => issueDevToken(auth, 'test', { sub, roles });

/** Every route the proxy has, with a body that passes its validation. */
const ROUTES: Array<[method: 'GET' | 'POST', path: string, body?: unknown]> = [
  ['GET', '/health'], ['GET', '/ready'], ['GET', '/stats'],
  ['POST', '/tokens', { agent_id: 'a1', tenant_id: 'tenant-b', role: 'system_admin' }],
  ['POST', '/tokens/validate', { token: 'x' }], ['POST', '/tokens/refresh', { refresh_token: 'x' }],
  ['POST', '/tokens/j1/revoke', {}], ['GET', '/tokens/a1'], ['GET', '/.well-known/jwks.json'],
  ['POST', '/evaluate', { tool: 't', action: 'a' }],
  ['GET', '/policies'], ['GET', '/policies/b1'], ['POST', '/policies/reload', {}],
  ['GET', '/approvals?tenant_id=tenant-b'], ['GET', '/approvals/r1'],
  ['POST', '/approvals/r1/vote', { decision: 'approve' }], ['POST', '/approvals/r1/cancel', {}],
  ['POST', '/approvals/webhook/slack', { payload: JSON.stringify({ actions: [{ value: 'r1', action_id: 'approve_action' }], user: { id: 'U1', name: 'mallory' } }) }],
  ['GET', '/audit/events?tenant_id=tenant-b'], ['GET', '/audit/events/c1'],
  ['GET', '/audit/stats?tenant_id=tenant-b&start_time=2026-01-01&end_time=2026-01-02'], ['GET', '/audit/export?tenant_id=tenant-b'],
  ['POST', '/budgets', { id: 'b1', tenant_id: 'tenant-b', period: 'daily', limit_units: 1 }], ['GET', '/budgets?tenant_id=tenant-b'],
  ['GET', '/budgets/tenant-b/a1'], ['GET', '/budgets/tenant-b/a1/history'], ['POST', '/budgets/estimate', { tool: 't', action: 'a' }],
  ['POST', '/rate-limits', { id: 'r1', tenant_id: 'tenant-b', requests_per_window: 1, window_seconds: 60 }], ['GET', '/rate-limits?tenant_id=tenant-b'],
  ['GET', '/rate-limits/status/a1/t/a'],
];

let calls: Array<{ service: string; method: string; args: unknown[] }> = [];
/** Stands in for a service: records each call. What the handlers do with the answers is tested elsewhere. */
const recording = (service: string) => new Proxy({}, {
  get: (_t, method) => (...args: unknown[]) => { calls.push({ service, method: String(method), args }); return {}; },
}) as never;

let server: Server;
let base: string;
let operators: string[] = ['root'];

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(createGovernanceRoutes(recording('token'), recording('policy'), recording('approval'), recording('audit'), recording('budget'), recording('proxy'),
    { operator: operatorAccess(auth, () => operators) }));
  server = await new Promise<Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => { calls = []; operators = ['root']; });

const call = async (method: string, path: string, body?: unknown, bearer?: string) => {
  const res = await fetch(base + path, {
    method, headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
  });
  return { status: res.status, json: await res.json().catch(() => null) as Record<string, unknown> | null };
};
const key = (method: string, path: string) => `${method} ${path.split('?')[0]}`;
/** Stopped by the access check, as opposed to answered by a handler (which may itself say 401 to a bad agent token). */
const stopped = (res: { status: number; json: Record<string, unknown> | null }) =>
  (res.status === 401 && res.json?.['error'] === 'Unauthorized') || (res.status === 403 && res.json?.['error'] === 'Forbidden');

describe('governance proxy: who reaches which route', () => {
  it('with no credentials, only the open routes answer; nothing else reaches a service', async () => {
    const answered: string[] = [];
    for (const [method, path, body] of ROUTES) {
      calls = [];
      const res = await call(method, path, body);
      if (!stopped(res)) answered.push(key(method, path));
      else expect([res.status, calls], key(method, path)).toEqual([401, []]);
    }
    expect(answered).toEqual([
      'GET /health', 'GET /ready', 'POST /tokens/validate', 'POST /tokens/refresh', 'GET /.well-known/jwks.json', 'POST /evaluate', 'POST /approvals/webhook/slack',
    ]);
    expect(ROUTES.length - answered.length).toBe(23);
  });

  it('the open list is exactly those routes, and a path that is on no list is closed', async () => {
    expect(OPEN_ROUTES.map(([m, p]) => `${m} ${p}`).sort()).toEqual([
      'GET /.well-known/jwks.json', 'GET /health', 'GET /ready', 'POST /approvals/webhook/slack', 'POST /evaluate', 'POST /tokens/refresh', 'POST /tokens/validate',
    ]);
    for (const [method, path] of [['GET', '/not-a-route'], ['POST', '/health'], ['GET', '/evaluate'], ['GET', '/health/extra'], ['POST', '/tokens/validate/x']] as const) {
      expect(stopped(await call(method, path)), `${method} ${path}`).toBe(true);
    }
  });

  it('a tenant\'s own administrator, or any other role, is not an installation operator', async () => {
    for (const bearer of [token('tenant-admin', ['admin']), token('root', ['operator', 'approver', 'assessor', 'policy_author']), 'not-a-token', token('root', [])]) {
      for (const [method, path, body] of ROUTES.filter(([m, p]) => !OPEN_ROUTES.some(([om, op]) => key(m, p) === `${om} ${op}`))) {
        calls = [];
        const res = await call(method, path, body, bearer);
        expect([stopped(res), calls.length], key(method, path)).toEqual([true, 0]);
      }
    }
    expect((await call('GET', '/stats', undefined, token('tenant-admin', ['admin']))).json).toEqual({ error: 'Forbidden', reason: 'Only an installation operator with the admin role may manage the governance proxy' });
    // With no operators configured, nobody is one.
    operators = [];
    expect((await call('GET', '/stats', undefined, token('root', ['admin']))).status).toBe(403);
  });

  it('an installation operator with the admin role reaches every route', async () => {
    const root = token('root', ['admin']);
    for (const [method, path, body] of ROUTES) {
      const res = await call(method, path, body, root);
      expect(stopped(res), key(method, path)).toBe(false);
    }
    calls = [];
    await call('POST', '/tokens', { agent_id: 'a1', tenant_id: 'tenant-b', role: 'operator' }, root);
    expect(calls).toMatchObject([{ service: 'token', method: 'issueToken', args: [{ agent_id: 'a1', tenant_id: 'tenant-b', role: 'operator' }] }]);
  });
});

describe('governance proxy: approval votes', () => {
  const root = token('root', ['admin']);

  it('the vote is recorded under the verified caller, never under a name or role from the body', async () => {
    await call('POST', '/approvals/r1/vote', { decision: 'approve', comment: 'ok' }, root);
    expect(calls).toEqual([{ service: 'approval', method: 'recordApproval', args: ['r1', 'root', 'system_admin', 'approve', 'ok'] }]);

    calls = [];
    const forged = await call('POST', '/approvals/r1/vote', { decision: 'approve', approver_id: 'second-approver', approver_role: 'system_admin' }, root);
    expect(forged).toEqual({ status: 400, json: expect.objectContaining({ error: 'Validation error' }) });
    expect(calls).toEqual([]);
  });

  it('the Slack callback records nothing: its sender cannot be verified here', async () => {
    const res = await call('POST', '/approvals/webhook/slack', ROUTES.find(([, p]) => p === '/approvals/webhook/slack')![2]);
    expect(res).toEqual({ status: 403, json: { error: 'webhook_not_verified', message: 'This proxy cannot verify that a callback comes from Slack, so it records no vote from one. Vote with POST /approvals/:requestId/vote as an installation operator.' } });
    expect(calls).toEqual([]);
    expect((await call('POST', '/approvals/webhook/slack', {}, root)).status).toBe(403);
  });
});

describe('governance proxy: how an operator\'s token is verified', () => {
  const config = () => { resetConfig(); return getConfig(); };

  it('does not start on the built-in development secret', () => {
    expect(() => operatorAuthSettings(config(), {})).toThrow(/needs a way to verify operators/);
    expect(() => operatorAuthSettings(config(), { JWT_SECRET: '' })).toThrow(/needs a way to verify operators/);
  });

  it('takes the operator settings separately from the agent token settings that share their names', () => {
    // The proxy's JWT_ISSUER and JWT_AUDIENCE describe the agent tokens it issues.
    const settings = operatorAuthSettings({ ...config(), jwtAlgorithm: 'RS256', jwtIssuer: 'aegis-t2a', jwtAudience: 'aegis-agents' }, {
      OPERATOR_JWT_ALGORITHM: 'HS256', OPERATOR_JWT_SECRET: SECRET, OPERATOR_JWT_ISSUER: auth.issuer, OPERATOR_JWT_AUDIENCE: auth.audience,
    });
    expect([settings.algorithm, settings.issuer, settings.audience]).toEqual(['HS256', auth.issuer, auth.audience]);
    const fromMain = operatorAuthSettings(config(), { JWT_SECRET: SECRET });
    expect([fromMain.algorithm, fromMain.key]).toEqual(['HS256', SECRET]);
  });
});

describe('governance proxy: a body that is not what a route expects', () => {
  /** [status, the service calls made] for a body, sent by an installation operator. */
  const sent = async (method: string, path: string, body: unknown) => {
    calls = [];
    const res = await call(method, path, body, token('root', ['admin']));
    return [res.status, calls.map((c) => `${c.service}.${c.method}`).join(',')];
  };
  const wrongTypes = (good: unknown) => Object.fromEntries(Object.keys((good ?? {}) as object).map((k) => [k, { not: 'expected' }]));

  it('no route hands a list, or values of the wrong kind, to a service', async () => {
    const reached: string[] = [];
    for (const [method, path, good] of ROUTES.filter(([m, , body]) => m === 'POST' && Object.keys((body ?? {}) as object).length > 0)) {
      for (const body of [[], wrongTypes(good)]) {
        const [status, made] = await sent(method, path, body);
        if (made) reached.push(`${key(method, path)} ${status} ${made}`);
      }
    }
    expect(reached).toEqual([]);
  });

  it('a token that is not text is refused with the answer a missing one gets, and is not looked up', async () => {
    for (const [path, field, error] of [['/tokens/validate', 'token', 'Token required'], ['/tokens/refresh', 'refresh_token', 'Refresh token required']] as const) {
      for (const value of [{ not: 'expected' }, 5, ['x'], true, '', null]) {
        calls = [];
        const res = await call('POST', path, { [field]: value }, token('root', ['admin']));
        expect([res.status, res.json, calls], `${path} ${JSON.stringify(value)}`).toEqual([400, { error }, []]);
      }
      expect((await sent('POST', path, { [field]: 'some-text' }))[1]).not.toBe('');
    }
  });

  it('an estimate needs a tool and an action by name', async () => {
    for (const body of [[], {}, { tool: 't' }, { action: 'a' }, { tool: '', action: 'a' }, { tool: { a: 1 }, action: [1] }, { tool: 't', action: 'a', parameters: [1, 2] }, { tool: 't', action: 'a', parameters: 'x' }]) {
      expect(await sent('POST', '/budgets/estimate', body), JSON.stringify(body)).toEqual([400, '']);
    }
    expect(await sent('POST', '/budgets/estimate', { tool: 't', action: 'a' })).toEqual([200, 'budget.estimateCost']);
    expect(await sent('POST', '/budgets/estimate', { tool: 't', action: 'a', parameters: { size: 3 } })).toEqual([200, 'budget.estimateCost']);
  });

  it('the routes that read no body answer the same whatever is sent', async () => {
    for (const [path, made] of [['/tokens/j1/revoke', 'token.revokeToken'], ['/approvals/r1/cancel', 'approval.cancelRequest'], ['/policies/reload', 'policy.loadPolicies,policy.getVersion,policy.getStats']] as const) {
      for (const body of [[], {}, { anything: { at: 'all' } }]) expect(await sent('POST', path, body), path).toEqual([200, made]);
    }
  });

  it('a budget is passed on as validated, with the defaults filled in and nothing else', async () => {
    calls = [];
    await call('POST', '/budgets', { id: 'b1', tenant_id: 'tenant-b', period: 'daily', limit_units: 1, not_a_field: 'x' }, token('root', ['admin']));
    expect(calls.map((c) => c.args[0])).toEqual([{ id: 'b1', tenant_id: 'tenant-b', period: 'daily', limit_units: 1, warning_threshold: 80, hard_limit: true }]);
  });
});

describe('governance proxy: query values that are not what a read route expects', () => {
  const asked = async (path: string) => {
    calls = [];
    const res = await call('GET', path, undefined, token('root', ['admin']));
    return { status: res.status, made: calls.map((c) => `${c.service}.${c.method}`).join(','), args: calls[0]?.args };
  };

  it('a name given twice, a count that is not digits and a time that is not a time are refused before any service is called', async () => {
    const refused = [
      '/approvals?tenant_id=a&tenant_id=b', '/approvals?status[x]=pending', '/approvals?limit=ten', '/approvals?limit=-1', '/approvals?offset=1.5', '/approvals?limit=10abc',
      '/audit/events?tenant_id=a&tenant_id=b', '/audit/events?start_time=yesterday', '/audit/events?end_time=1&end_time=2', '/audit/events?limit=many', '/audit/events?tool[a]=b',
      '/audit/stats?tenant_id=a&tenant_id=b&start_time=2026-01-01&end_time=2026-01-02', '/audit/stats?tenant_id=a&start_time=soon&end_time=2026-01-02',
      '/audit/export?tenant_id=a&tenant_id=b', '/audit/export?start_time=never', '/audit/export?format=cef&format=jsonl',
      '/budgets?tenant_id=a&tenant_id=b', '/budgets/tenant-b/a1/history?limit=all', '/budgets/tenant-b/a1/history?limit=5&limit=6',
      '/rate-limits?tenant_id=a&tenant_id=b',
    ];
    const got: Record<string, string> = {};
    for (const path of refused) { const r = await asked(path); if (r.status !== 400 || r.made) got[path] = `${r.status} ${r.made}`; }
    expect(got).toEqual({});
  });

  it('values that are what the route expects reach the service as they did', async () => {
    expect((await asked('/approvals?tenant_id=tenant-b&status=pending&limit=5&offset=0')).args).toEqual([{ status: 'pending', agent_id: undefined, tenant_id: 'tenant-b', limit: 5, offset: 0 }]);
    expect((await asked('/approvals')).args).toEqual([{ status: undefined, agent_id: undefined, tenant_id: undefined, limit: undefined, offset: undefined }]);
    expect((await asked('/audit/events?tenant_id=tenant-b&start_time=2026-01-01T00:00:00Z&limit=')).args).toEqual([{
      start_time: new Date('2026-01-01T00:00:00Z'), end_time: undefined, agent_id: undefined, tenant_id: 'tenant-b', event_type: undefined, decision: undefined,
      tool: undefined, action: undefined, correlation_id: undefined, limit: 100, offset: 0,
    }]);
    expect((await asked('/audit/stats?tenant_id=tenant-b&start_time=2026-01-01&end_time=2026-01-02')).args).toEqual(['tenant-b', new Date('2026-01-01'), new Date('2026-01-02')]);
    expect((await asked('/audit/stats?tenant_id=tenant-b')).status).toBe(400);
    expect((await asked('/audit/export?tenant_id=tenant-b&format=cef')).made).toBe('audit.exportCEF');
    expect((await asked('/budgets?tenant_id=tenant-b')).args).toEqual(['tenant-b']);
    expect((await asked('/budgets')).status).toBe(400);
    expect((await asked('/budgets/tenant-b/a1/history')).args).toEqual(['tenant-b', 'a1', 100]);
    expect((await asked('/budgets/tenant-b/a1/history?limit=0')).args).toEqual(['tenant-b', 'a1', 0]);
    expect((await asked('/rate-limits?tenant_id=tenant-b')).args).toEqual(['tenant-b']);
  });
});
