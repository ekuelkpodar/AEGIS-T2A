/**
 * The governance proxy run whole: `src/governance/server.ts` started as a
 * process on loopback with its real services, the way
 * deploy/docker/Dockerfile.proxy runs it. An installation operator issues an
 * agent token, the agent asks for a decision, and the operator reads the
 * audit events. Once with the repository's policies in a real OPA, and once
 * with no policy engine to reach.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { issueDevToken, resolveAuthSettings } from '../../src/api/auth.js';
import { fetchSoon, startOnFreePort, waitFor } from '../../src/demo/start-on-port.js';
import { startRealOpa, type RealOpa } from '../helpers/real-opa.js';

const SECRET = 'governance-proxy-whole-secret-0123456789abcdef';
const auth = resolveAuthSettings({ nodeEnv: 'development', jwtSecret: SECRET, jwtAlgorithm: 'HS256', jwtPublicKeyFile: undefined, jwtIssuer: undefined, jwtAudience: undefined });
const operator = issueDevToken(auth, 'development', { sub: 'root.operator', roles: ['admin'] });
const opaBin = process.env['AEGIS_OPA_BIN'] ?? 'opa';
const haveOpa = spawnSync(opaBin, ['version'], { encoding: 'utf8' }).status === 0;

const dir = mkdtempSync(join(tmpdir(), 'aegis-proxy-whole-'));
const children: ChildProcess[] = [];
afterAll(() => {
  for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

async function startProxy(name: string, opaUrl: string): Promise<string> {
  const started = await startOnFreePort<ChildProcess>({
    attempts: 4,
    start: (port) => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/governance/server.ts'], { stdio: 'ignore', env: {
        PATH: process.env['PATH'], HOME: process.env['HOME'], NODE_ENV: 'development', LOG_LEVEL: 'fatal', PORT: String(port), AEGIS_LISTEN_HOST: '127.0.0.1',
        JWT_SECRET: SECRET, AEGIS_HOST_OPERATORS: 'root.operator', OPA_URL: opaUrl, AEGIS_OFFLINE: 'true',
        DATABASE_PATH: join(dir, `${name}.db`), AEGIS_KEYSTORE_DIR: join(dir, `${name}-keys`),
      } });
      children.push(child);
      return child;
    },
    ready: (port, child) => waitFor(async () => (await fetchSoon(`http://127.0.0.1:${port}/health`)).ok, () => 'The proxy', 60_000, () => child.exitCode !== null),
    stop: async (child) => { if (child.exitCode === null) child.kill('SIGKILL'); },
  });
  return `http://127.0.0.1:${started.port}/api/v1/governance`;
}

const call = async (base: string, method: string, path: string, bearer?: string, body?: unknown) => {
  const res = await fetchSoon(base + path, { method, headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, 10_000);
  return { status: res.status, json: (await res.json().catch(() => null)) as Record<string, any> | null }; // eslint-disable-line @typescript-eslint/no-explicit-any
};
const agentToken = async (base: string): Promise<string> => {
  const issued = await call(base, 'POST', '/tokens', operator, { agent_id: 'agent-1', tenant_id: 'tenant-a', role: 'operator' });
  expect([issued.status, Object.keys(issued.json ?? {}).sort()]).toEqual([201, ['access_token', 'expires_in', 'refresh_token', 'scope', 'token_type']]);
  return issued.json!['access_token'] as string;
};

describe.skipIf(!haveOpa)('the governance proxy, whole, with the repository\'s policies in a real OPA', () => {
  let opa: RealOpa;
  let base: string;
  beforeAll(async () => { opa = await startRealOpa(opaBin); base = await startProxy('with-opa', opa.url); }, 120_000);
  afterAll(() => { opa?.stop(); });

  it('issues an agent token to an operator, decides for the agent, and keeps an audit event for each decision', async () => {
    expect((await call(base, 'POST', '/tokens', undefined, { agent_id: 'agent-1', tenant_id: 'tenant-a', role: 'operator' })).status).toBe(401);
    const agent = await agentToken(base);

    const read = await call(base, 'POST', '/evaluate', agent, { tool: 'aws', action: 'list-buckets', parameters: {} });
    expect([read.status, read.json?.['allowed']]).toEqual([200, true]);
    const destroy = await call(base, 'POST', '/evaluate', agent, { tool: 'aws', action: 'delete-bucket', parameters: { name: 'x' } });
    expect([destroy.status, destroy.json?.['allowed'], destroy.json?.['decision']]).toEqual([202, false, 'AWAIT_APPROVAL']);
    expect(destroy.json?.['approval_request_id']).toEqual(expect.any(String));

    const events = await call(base, 'GET', '/audit/events?tenant_id=tenant-a', operator);
    const byCorrelation = Object.fromEntries((events.json!['events'] as Array<Record<string, string>>).map((e) => [e['correlation_id'], [e['decision'], e['tool'], e['action'], e['agent_id'], e['tenant_id']]]));
    expect(byCorrelation[read.json!['correlation_id']]).toEqual(['ALLOW', 'aws', 'list-buckets', 'agent-1', 'tenant-a']);
    expect(byCorrelation[destroy.json!['correlation_id']]).toEqual(['AWAIT_APPROVAL', 'aws', 'delete-bucket', 'agent-1', 'tenant-a']);
    // Another tenant's read finds none of them, and the audit read needs the operator.
    expect((await call(base, 'GET', '/audit/events?tenant_id=tenant-b', operator)).json).toMatchObject({ events: [], total: 0 });
    expect((await call(base, 'GET', '/audit/events?tenant_id=tenant-a', agent)).status).toBe(401);
  }, 60_000);
});

describe('the governance proxy, whole, with no policy engine to reach', () => {
  let base: string;
  beforeAll(async () => { base = await startProxy('no-opa', 'http://127.0.0.1:9'); }, 120_000);

  it('allows nothing: every decision is a denial that says the policy decision is unavailable', async () => {
    const agent = await agentToken(base);
    for (const action of ['list-buckets', 'delete-bucket']) {
      const res = await call(base, 'POST', '/evaluate', agent, { tool: 'aws', action, parameters: {} });
      expect([res.status, res.json?.['allowed'], res.json?.['decision']], action).toEqual([403, false, 'DENY']);
      expect(res.json?.['message']).toMatch(/^Policy decision unavailable/);
    }
    const nobody = await call(base, 'POST', '/evaluate', undefined, { tool: 'aws', action: 'list-buckets' });
    expect([nobody.status, nobody.json?.['message']]).toEqual([403, 'No authorization header provided']);
  }, 60_000);

  it('keeps an audit event for each of those denials, with the reason, and none for a request with no token', async () => {
    const agent = await agentToken(base);
    const before = ((await call(base, 'GET', '/audit/events?tenant_id=tenant-a', operator)).json!['total']) as number;
    const denied = await call(base, 'POST', '/evaluate', agent, { tool: 'aws', action: 'list-buckets', parameters: {} });
    await call(base, 'POST', '/evaluate', undefined, { tool: 'aws', action: 'list-buckets' });
    const after = (await call(base, 'GET', '/audit/events?tenant_id=tenant-a', operator)).json!;
    expect(after['total']).toBe(before + 1);
    const event = (after['events'] as Array<Record<string, string>>).find((e) => e['correlation_id'] === denied.json!['correlation_id']);
    expect([event?.['event_type'], event?.['decision'], event?.['agent_id'], event?.['tenant_id'], event?.['tool'], event?.['action']]).toEqual(['action_denied', 'DENY', 'agent-1', 'tenant-a', 'aws', 'list-buckets']);
    expect(event?.['decision_reason']).toMatch(/^Policy decision unavailable/);
  }, 60_000);

  it('today says it is ready while it can decide nothing (pinned, not endorsed: open question 26)', async () => {
    expect((await call(base, 'GET', '/ready')).json).toMatchObject({ ready: true, opa_available: false, policy_bundles: 0 });
  }, 60_000);
});
