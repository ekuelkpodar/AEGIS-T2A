/**
 * Enterprise M3: the cloud connection tests are behind a policy decision and leave an audit event.
 * Nothing here leaves the machine: outbound tests go to a listener on loopback or are refused first.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import { createServer as createTcpServer, type Server as TcpServer } from 'net';
import { createServer as createHttpServer, type Server, type Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { createServer } from '../../src/api/server.js';
import { issueDevToken, resolveAuthSettings } from '../../src/api/auth.js';
import { CONNECT_POLICY_PATH, describeCloudTest } from '../../src/api/connection-tests.js';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, queryAll, runMigrations } from '../../src/core/database.js';
import { OpaPdp, resetPolicyDecisionPoint, setPolicyDecisionPoint } from '../../src/core/pdp.js';
import { closedPort } from '../helpers/fake-opa.js';
import { stubPdp, type StubDecision } from '../helpers/stub-pdp.js';

const SECRET = 'cloud-routes-secret-at-least-32-characters';
const CANARY = 'synthetic-connection-secret-91c4';
const KEYS = ['DATABASE_PATH', 'AEGIS_OFFLINE', 'LLM_PROVIDER', 'RATE_LIMIT_MAX_REQUESTS', 'SANDBOX_ALLOWED_DOMAINS', 'SANDBOX_ALLOW_LOCALHOST', 'GCP_PROJECT_ID',
  'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'GOOGLE_APPLICATION_CREDENTIALS'];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
let app: Server;
let base: string;
let admin: string;
let target: TcpServer;
let targetPort: number;
let connections = 0;

beforeAll(async () => {
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, { DATABASE_PATH: join(tmpdir(), `aegis-cloud-${randomUUID()}.db`), AEGIS_OFFLINE: 'false', LLM_PROVIDER: 'ollama', RATE_LIMIT_MAX_REQUESTS: '100000', SANDBOX_ALLOW_LOCALHOST: 'true' });
  resetConfig();
  runMigrations();
  const auth = resolveAuthSettings({ nodeEnv: 'test', jwtSecret: SECRET, jwtAlgorithm: 'HS256', jwtPublicKeyFile: undefined, jwtIssuer: undefined, jwtAudience: undefined });
  admin = issueDevToken(auth, 'test', { sub: 'root', roles: ['admin'] });
  app = createServer(auth).listen(0, '127.0.0.1');
  await new Promise<void>((r) => app.once('listening', () => r()));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}/api/v1`;
  // Stands in for an SSH port: it only counts who connects.
  target = createTcpServer((socket) => { connections += 1; socket.destroy(); }).listen(0, '127.0.0.1');
  await new Promise<void>((r) => target.once('listening', () => r()));
  targetPort = (target.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((r) => app.close(() => r()));
  await new Promise<void>((r) => target.close(() => r()));
  closeDatabase();
  resetPolicyDecisionPoint();
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetConfig();
});

beforeEach(() => { connections = 0; });
afterEach(() => { resetPolicyDecisionPoint(); });

const post = async (body: unknown) => {
  const res = await fetch(`${base}/cloud/test`, { method: 'POST', headers: { Authorization: `Bearer ${admin}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json() as Record<string, unknown> };
};
const events = () => queryAll<{ actor_id: string; action: string; policy_decision: string; success: number }>(
  "SELECT actor_id, action, policy_decision, success FROM audit_events WHERE event_type = 'connection_tested' ORDER BY rowid");
const allow: StubDecision = { outcome: 'ALLOW', policyId: 'aegis.connect', policyRevision: 'r1', ruleId: 'stub-allow' };
const deny: StubDecision = { outcome: 'DENY', policyId: 'aegis.connect', policyRevision: 'r1', ruleId: 'stub-deny', reason: 'not this one' };
const SSH = { provider: 'onprem', config: { type: 'ssh', host: '127.0.0.1', get port() { return targetPort; } } };

describe('describeCloudTest: what the server says a test would do', () => {
  it('names the kind and the destination, and where the destination came from; no configuration value is in it', () => {
    expect(describeCloudTest('aws', { accessKeyId: 'AKIA', secretAccessKey: CANARY }, 'request')).toEqual({ provider: 'aws', kind: 'aws_format', outbound: false, server_path_from_caller: false });
    expect(describeCloudTest('azure', { tenantId: 't', clientId: 'c', clientSecret: CANARY }, 'request')).toEqual({
      provider: 'azure', kind: 'azure_token', outbound: true, server_path_from_caller: false, destination: { host: 'login.microsoftonline.com', named_by: 'fixed', allowlisted: false },
    });
    expect(describeCloudTest('onprem', { type: 'ssh', host: 'Build.Example.Test', port: 22 }, 'request')!.destination).toEqual({ host: 'build.example.test', named_by: 'caller', allowlisted: false });
    expect(describeCloudTest('onprem', { type: 'docker' }, 'installation')!.destination).toEqual({ host: 'localhost', named_by: 'installation', allowlisted: false });
    expect(describeCloudTest('onprem', { type: 'kubernetes', apiServer: 'https://k8s.example.test:6443', token: CANARY }, 'request')).toMatchObject({ kind: 'kubernetes_api', destination: { host: 'k8s.example.test', named_by: 'caller' } });
    for (const provider of ['aws', 'azure', 'gcp', 'onprem']) {
      for (const config of [{ clientSecret: CANARY, secretAccessKey: CANARY, token: CANARY, type: 'kubernetes', apiServer: 'https://k.example.test' }]) {
        expect(JSON.stringify(describeCloudTest(provider, config, 'request')), provider).not.toContain(CANARY);
      }
    }
  });

  it('marks a path on the server that the request names, and not one from the installation', () => {
    expect(describeCloudTest('gcp', { projectId: 'p', keyFile: '/etc/passwd' }, 'request')!.server_path_from_caller).toBe(true);
    expect(describeCloudTest('gcp', { projectId: 'p', keyFile: '/srv/key.json' }, 'installation')!.server_path_from_caller).toBe(false);
    expect(describeCloudTest('gcp', { projectId: 'p' }, 'request')!.server_path_from_caller).toBe(false);
    expect(describeCloudTest('onprem', { type: 'kubernetes', kubeconfig: '/tmp/k' }, 'request')).toEqual({ provider: 'onprem', kind: 'kubernetes_kubeconfig', outbound: false, server_path_from_caller: true });
  });

  it('is null when nothing to test is named, and an API server that is not a URL has no host', () => {
    for (const config of [undefined, null, {}, { type: 'ftp' }, { type: 'ssh' }, { type: 'kubernetes' }, { type: 'kubernetes', apiServer: 'https://k' }]) {
      expect(describeCloudTest('onprem', config, 'request'), JSON.stringify(config)).toBeNull();
    }
    expect(describeCloudTest('mainframe', {}, 'request')).toBeNull();
    expect(describeCloudTest('onprem', { type: 'kubernetes', apiServer: 'not a url', token: 't' }, 'request')!.destination!.host).toBe('');
  });
});

describe('POST /cloud/test', () => {
  it('still answers as before where nothing is attempted: an unknown provider, and a request that names nothing to test', async () => {
    const pdp = stubPdp(() => allow);
    setPolicyDecisionPoint(pdp);
    const before = events().length;
    expect(await post({ provider: 'mainframe', config: {} })).toEqual({ status: 400, json: { success: false, error: 'Invalid cloud provider' } });
    expect(await post({ provider: 'onprem', config: {} })).toEqual({ status: 200, json: { success: false, message: 'Missing on-premises type (ssh, docker, kubernetes)' } });
    expect(await post({ provider: 'onprem' })).toMatchObject({ status: 200, json: { success: false } });
    expect(await post({ provider: 'onprem', config: { type: 'ssh' } })).toEqual({ status: 200, json: { success: false, message: 'Missing SSH host' } });
    expect([pdp.calls.length, events().length - before]).toEqual([0, 0]);
  });

  it('reads the body as before: a provider that is not one of the four is refused, and a configuration of any shape goes to the policy first', async () => {
    const pdp = stubPdp(() => deny);
    setPolicyDecisionPoint(pdp);
    const raw = async (body: string | undefined) => {
      const res = await fetch(`${base}/cloud/test`, { method: 'POST', headers: { Authorization: `Bearer ${admin}`, 'Content-Type': 'application/json' }, body });
      return { status: res.status, json: await res.json() as Record<string, unknown> };
    };
    for (const body of [undefined, '{}', '[]', '{"provider":"AWS"}', '{"provider":["aws"]}', '{"provider":null}', '{"provider":"toString"}', '{"config":{"type":"ssh"}}']) {
      expect([body, await raw(body)]).toEqual([body, { status: 400, json: { success: false, error: 'Invalid cloud provider' } }]);
    }
    expect(pdp.calls.length).toBe(0);
    // Whatever the configuration is, the policy is asked before anything else; here it says no, so nothing is sent.
    const asked = ['{"provider":"aws"}', '{"provider":"aws","config":null}', '{"provider":"aws","config":"text"}', '{"provider":"aws","config":[]}', '{"provider":"aws","config":7}',
      '{"provider":"gcp","config":{},"extra":1}', '{"provider":"azure","config":{"tenantId":7}}'];
    for (const body of asked) expect([body, await raw(body)]).toEqual([body, { status: 403, json: { success: false, error: 'policy_denied', message: 'not this one', ruleId: 'stub-deny' } }]);
    expect(pdp.calls.length).toBe(asked.length);
    expect(await raw('{"provider":"onprem","config":{"type":"moon"}}')).toEqual({ status: 200, json: { success: false, message: 'Unknown on-premises type: moon' } });
    expect(connections).toBe(0);
  });

  it('puts the test to the policy as the server describes it, makes it on an ALLOW, and records it', async () => {
    const pdp = stubPdp(() => allow);
    setPolicyDecisionPoint(pdp);
    const before = events().length;
    const aws = await post({ provider: 'aws', config: { accessKeyId: 'AKIAEXAMPLE000000001', secretAccessKey: `${CANARY}-long-enough` } });
    expect(aws).toMatchObject({ status: 200, json: { success: true, message: 'AWS credentials format validated' } });
    const ssh = await post(SSH);
    expect(ssh).toMatchObject({ status: 200, json: { success: true, details: { host: '127.0.0.1', port: targetPort } } });
    expect(connections).toBe(1);

    expect(pdp.calls).toEqual([
      { path: CONNECT_POLICY_PATH, input: { test: { provider: 'aws', kind: 'aws_format', outbound: false, server_path_from_caller: false } } },
      { path: CONNECT_POLICY_PATH, input: { test: { provider: 'onprem', kind: 'ssh_port', outbound: true, server_path_from_caller: false, destination: { host: '127.0.0.1', named_by: 'caller', allowlisted: false } } } },
    ]);
    expect(events().slice(before)).toEqual([
      { actor_id: 'root', action: 'connection_test', policy_decision: 'aegis.connect@r1/stub-allow/ALLOW', success: 1 },
      { actor_id: 'root', action: 'connection_test', policy_decision: 'aegis.connect@r1/stub-allow/ALLOW', success: 1 },
    ]);
  });

  it('a denial is a 403 with the rule, nothing is sent, and the refusal is recorded', async () => {
    setPolicyDecisionPoint(stubPdp(() => deny));
    const before = events().length;
    expect(await post(SSH)).toEqual({ status: 403, json: { success: false, error: 'policy_denied', message: 'not this one', ruleId: 'stub-deny' } });
    // Azure and GCP would leave the machine: under a denial they do not.
    expect((await post({ provider: 'azure', config: { tenantId: 't', clientId: 'c', clientSecret: CANARY } })).status).toBe(403);
    expect((await post({ provider: 'gcp', config: { projectId: 'p' } })).status).toBe(403);
    expect(connections).toBe(0);
    expect(events().slice(before).map((e) => [e.policy_decision, e.success])).toEqual(Array(3).fill(['aegis.connect@r1/stub-deny/DENY', 0]));
  });

  it('no answer from the policy engine is a 503 and no test; so is anything that is not an ALLOW', async () => {
    setPolicyDecisionPoint(new OpaPdp({ url: `http://127.0.0.1:${await closedPort()}`, timeoutMs: 300 }));
    const before = events().length;
    expect(await post(SSH)).toEqual({ status: 503, json: { success: false, error: 'policy_unavailable', message: 'The policy engine gave no decision, so the test was not made' } });
    expect(connections).toBe(0);
    expect(events().slice(before)).toMatchObject([{ success: 0, policy_decision: expect.stringMatching(/\/UNAVAILABLE$/) }]);

    setPolicyDecisionPoint(stubPdp(() => ({ outcome: 'AWAIT_APPROVAL', policyId: 'aegis.connect', ruleId: 'stub-hold', reason: 'held' })));
    expect((await post(SSH)).status).toBe(403);
    expect(connections).toBe(0);
  });

  it('a test that fails is recorded as made and unsuccessful; no configuration value reaches the audit trail', async () => {
    setPolicyDecisionPoint(stubPdp(() => allow));
    const before = events().length;
    const unreachable = await post({ provider: 'onprem', config: { type: 'ssh', host: '127.0.0.1', port: await closedPort() } });
    expect(unreachable).toMatchObject({ status: 200, json: { success: false } });
    await post({ provider: 'aws', config: { accessKeyId: 'AKIAEXAMPLE000000001', secretAccessKey: `${CANARY}-long-enough` } });
    await post({ provider: 'azure', config: { tenantId: 'not/a tenant', clientId: 'c', clientSecret: CANARY } }); // refused before anything is sent
    expect(events().slice(before).map((e) => e.success)).toEqual([0, 1, 0]);
    expect(JSON.stringify(queryAll('SELECT * FROM audit_events'))).not.toContain(CANARY);
  });

  it('an Azure tenant id that is not one is refused before a request is built', async () => {
    setPolicyDecisionPoint(stubPdp(() => allow));
    for (const tenantId of ['../evil', 't/../../x', 'a b', 'x'.repeat(129), 42]) {
      expect(await post({ provider: 'azure', config: { tenantId, clientId: 'c', clientSecret: 's' } }), String(tenantId)).toEqual({ status: 200, json: { success: false, message: 'Invalid Azure tenant id' } });
    }
  });
});

describe('the SSH port test keeps the address rules of a workflow step\'s outbound request', () => {
  it('never reaches link-local or metadata addresses, and loopback only when the installation allows it', async () => {
    setPolicyDecisionPoint(stubPdp(() => allow));
    for (const host of ['169.254.169.254', '0.0.0.0', 'fe80::1', '::ffff:169.254.169.254']) {
      const res = await post({ provider: 'onprem', config: { type: 'ssh', host, port: targetPort } });
      expect(res.json, host).toMatchObject({ success: false, message: expect.stringMatching(/^Not tested: address .* never allowed$/) });
    }
    process.env['SANDBOX_ALLOW_LOCALHOST'] = 'false';
    resetConfig();
    try {
      expect((await post(SSH)).json).toEqual({ success: false, message: 'Not tested: address 127.0.0.1 is loopback (SANDBOX_ALLOW_LOCALHOST is off)' });
      // A name is checked by what it resolves to.
      const named = await post({ provider: 'onprem', config: { type: 'ssh', host: 'localhost', port: targetPort } });
      expect(named.json).toMatchObject({ success: false, message: expect.stringMatching(/^Not tested: Egress blocked: localhost resolves to address .* is loopback/) });
      expect(connections).toBe(0);
    } finally {
      process.env['SANDBOX_ALLOW_LOCALHOST'] = 'true';
      resetConfig();
    }
    expect((await post({ provider: 'onprem', config: { type: 'ssh', host: 'localhost', port: targetPort } })).json).toMatchObject({ success: true });
    expect(connections).toBe(1);
  });

  it('refuses a port that is not one', async () => {
    setPolicyDecisionPoint(stubPdp(() => allow));
    for (const port of [0, 70000, 22.5, '22; id', -1]) {
      expect((await post({ provider: 'onprem', config: { type: 'ssh', host: '127.0.0.1', port } })).json, String(port)).toEqual({ success: false, message: 'Invalid SSH host or port' });
    }
    expect(connections).toBe(0);
  });
});

describe('the Docker API and Kubernetes API tests go through the egress guard', () => {
  let api: HttpServer;
  let apiPort: number;
  let bouncer: HttpServer;
  let bouncerPort: number;
  let hits: { url: string; authorization?: string }[] = [];
  let versionBody = JSON.stringify({ Version: '27.0.1', ApiVersion: '1.46', Os: 'linux', Arch: 'amd64' });

  beforeAll(async () => {
    api = createHttpServer((req, res) => {
      hits.push({ url: req.url ?? '', authorization: req.headers.authorization });
      if (req.url === '/version') { res.writeHead(200, { 'Content-Type': 'application/json' }).end(versionBody); return; }
      if (req.url === '/api/v1/namespaces') {
        const ok = req.headers.authorization === `Bearer ${CANARY}`;
        res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ items: [] }));
        return;
      }
      res.writeHead(404).end();
    }).listen(0, '127.0.0.1');
    await new Promise<void>((r) => api.once('listening', () => r()));
    apiPort = (api.address() as AddressInfo).port;
    // Answers every request by pointing at the other listener.
    bouncer = createHttpServer((req, res) => { res.writeHead(302, { Location: `http://127.0.0.1:${apiPort}${req.url}` }).end(); }).listen(0, '127.0.0.1');
    await new Promise<void>((r) => bouncer.once('listening', () => r()));
    bouncerPort = (bouncer.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise<void>((r) => api.close(() => r()));
    await new Promise<void>((r) => bouncer.close(() => r()));
  });
  beforeEach(() => { hits = []; setPolicyDecisionPoint(stubPdp(() => allow)); });

  const docker = (config: Record<string, unknown>) => post({ provider: 'onprem', config: { type: 'docker', ...config } });
  const kube = (config: Record<string, unknown>) => post({ provider: 'onprem', config: { type: 'kubernetes', ...config } });

  it('a Docker API on an allowed address answers as before', async () => {
    expect((await docker({ host: '127.0.0.1', port: apiPort })).json).toEqual({
      success: true, message: 'Docker API accessible', details: { host: '127.0.0.1', port: apiPort, version: '27.0.1', apiVersion: '1.46', os: 'linux', arch: 'amd64' },
    });
    expect(hits.map((h) => h.url)).toEqual(['/version']);
  });

  it('an answer that is not a version document is not a success, and a redirect is not followed', async () => {
    const good = versionBody;
    try {
      for (const body of ['<html>login</html>', 'null', '{"Version":7}', '[]']) {
        versionBody = body;
        expect((await docker({ host: '127.0.0.1', port: apiPort })).json, body).toEqual({ success: false, message: 'The answer is not a Docker API version document' });
      }
    } finally { versionBody = good; }
    hits = [];
    expect((await docker({ host: '127.0.0.1', port: bouncerPort })).json).toEqual({ success: false, message: 'Docker API returned status 302' });
    expect((await kube({ apiServer: `http://127.0.0.1:${bouncerPort}`, token: CANARY })).json).toEqual({ success: false, message: 'Kubernetes API returned status 302' });
    expect(hits).toEqual([]); // the token did not travel on to where the redirect pointed
  });

  it('the guard refuses what the address rules or the allowlist refuse, even when the policy allowed the test', async () => {
    expect((await docker({ host: '169.254.169.254', port: 80 })).json).toMatchObject({ success: false, message: expect.stringMatching(/^Not tested: Egress blocked: address 169\.254\.169\.254 is link-local, metadata/) });
    expect((await docker({ host: 'unlisted.example.test' })).json).toEqual({ success: false, message: 'Not tested: Egress blocked (no allowlist configured): unlisted.example.test' });
    expect((await kube({ apiServer: 'https://unlisted.example.test:6443', token: CANARY })).json).toEqual({ success: false, message: 'Not tested: Egress blocked (no allowlist configured): unlisted.example.test' });
    expect((await kube({ apiServer: 'ftp://127.0.0.1', token: CANARY })).json).toEqual({ success: false, message: 'Not tested: Egress blocked: scheme ftp: is not allowed' });
    process.env['SANDBOX_ALLOW_LOCALHOST'] = 'false';
    resetConfig();
    try {
      expect((await docker({ host: '127.0.0.1', port: apiPort })).json).toMatchObject({ success: false, message: expect.stringMatching(/^Not tested: Egress blocked: address 127\.0\.0\.1 is loopback/) });
    } finally {
      process.env['SANDBOX_ALLOW_LOCALHOST'] = 'true';
      resetConfig();
    }
    expect(hits).toEqual([]);
  });

  it('a Kubernetes API is asked with the token, which appears in no answer or audit event', async () => {
    const ok = await kube({ apiServer: `http://127.0.0.1:${apiPort}/`, token: CANARY });
    expect(ok.json).toEqual({ success: true, message: 'Kubernetes API accessible', details: { apiServer: `http://127.0.0.1:${apiPort}/` } });
    expect(hits).toEqual([{ url: '/api/v1/namespaces', authorization: `Bearer ${CANARY}` }]);
    expect((await kube({ apiServer: `http://127.0.0.1:${apiPort}`, token: 'wrong' })).json).toEqual({ success: false, message: 'Kubernetes API returned status 401' });
    for (const token of [`a\r\nX-Injected: 1`, 42]) {
      expect((await kube({ apiServer: `http://127.0.0.1:${apiPort}`, token })).json, String(token)).toEqual({ success: false, message: 'Invalid Kubernetes API server or token' });
    }
    expect(JSON.stringify(queryAll('SELECT * FROM audit_events'))).not.toContain(CANARY);
  });
});

describe('POST /channels/test', () => {
  const test = async (body: unknown) => {
    const res = await fetch(`${base}/channels/test`, { method: 'POST', headers: { Authorization: `Bearer ${admin}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json() as Record<string, unknown> };
  };

  it('contacts no channel, so it never reports a credential as verified', async () => {
    for (const [channel, config, what] of [
      ['telegram', { botToken: CANARY }, 'Telegram bot token'],
      ['slack', { botToken: CANARY, signingSecret: CANARY }, 'Slack credentials'],
      ['whatsapp', { phoneNumberId: '1', accessToken: CANARY }, 'WhatsApp credentials'],
    ] as const) {
      const res = await test({ channel, config });
      expect(res, channel).toEqual({ status: 200, json: {
        success: false, verified: false, error: 'not_verified',
        message: `${what} present. Not verified: this installation does not check channel credentials against the provider.`,
      } });
      expect(JSON.stringify(res.json)).not.toContain(CANARY);
    }
  });

  it('says what is missing, and refuses a channel it does not know', async () => {
    expect(await test({ channel: 'slack', config: { botToken: 'x' } })).toEqual({ status: 200, json: { success: false, verified: false, error: 'missing_configuration', message: 'Missing Slack credentials' } });
    expect((await test({ channel: 'telegram', config: { botToken: '   ' } })).json).toMatchObject({ error: 'missing_configuration', message: 'Missing Telegram bot token' });
    expect((await test({ channel: 'whatsapp', config: { phoneNumberId: 7, accessToken: true } })).json).toMatchObject({ error: 'missing_configuration' });
    expect((await test({ channel: 'telegram' })).json).toMatchObject({ error: 'missing_configuration' });
    expect(await test({ channel: 'pager', config: {} })).toEqual({ status: 400, json: { success: false, error: 'Invalid channel' } });
  });

  it('reads the body as before: a channel that is not one of the three is refused, and a configuration of any shape is only missing fields', async () => {
    const invalid = { status: 400, json: { success: false, error: 'Invalid channel' } };
    for (const body of [{}, [], { channel: 'Slack' }, { channel: ['slack'] }, { channel: null }, { channel: 'toString' }, { config: { botToken: 'x' } }]) expect([JSON.stringify(body), await test(body)]).toEqual([JSON.stringify(body), invalid]);
    for (const config of [null, 'text', [], 7, { botToken: ['x'] }]) {
      expect([JSON.stringify(config), await test({ channel: 'telegram', config, extra: 1 })])
        .toEqual([JSON.stringify(config), { status: 200, json: { success: false, verified: false, error: 'missing_configuration', message: 'Missing Telegram bot token' } }]);
    }
    expect((await test({ channel: 'telegram', config: { botToken: 'synthetic-token' }, extra: 1 })).json).toMatchObject({ success: false, verified: false, error: 'not_verified' });
  });
});

describe('GET /cloud/status', () => {
  const status = async () => {
    const res = await fetch(`${base}/cloud/status`, { headers: { Authorization: `Bearer ${admin}` } });
    return (await res.json() as { providers: Record<string, { configured: boolean; connected?: boolean; error?: string }> }).providers;
  };

  it('tests each configured provider through the same gate, as the installation\'s own configuration', async () => {
    process.env['GCP_PROJECT_ID'] = 'synthetic-project';
    process.env['AWS_ACCESS_KEY_ID'] = 'AKIAEXAMPLE000000001';
    process.env['AWS_SECRET_ACCESS_KEY'] = `${CANARY}-long-enough`;
    try {
      const pdp = stubPdp((_p, input) => (input.test.kind === 'aws_format' ? allow : deny));
      setPolicyDecisionPoint(pdp);
      const before = events().length;
      const providers = await status();
      expect(providers['aws']).toEqual({ configured: true, connected: true });
      expect(providers['gcp']).toEqual({ configured: true, connected: false, error: 'Not tested: not this one' });
      expect(providers['azure']).toEqual({ configured: false });
      expect(providers['onprem']).toEqual({ configured: false }); // the check of local Docker was refused too
      expect(pdp.calls.map((c) => c.input.test.kind)).toEqual(['aws_format', 'gcp_project', 'docker_local']);
      expect(events().length - before).toBe(3);

      setPolicyDecisionPoint(new OpaPdp({ url: `http://127.0.0.1:${await closedPort()}`, timeoutMs: 300 }));
      expect((await status())['aws']).toEqual({ configured: true, connected: false, error: 'Not tested: the policy engine gave no decision' });
      expect(JSON.stringify(queryAll('SELECT * FROM audit_events'))).not.toContain(CANARY);
    } finally {
      for (const k of ['GCP_PROJECT_ID', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY']) delete process.env[k];
    }
  });
});

const opaBin = process.env['AEGIS_OPA_BIN'] ?? 'opa';
const haveOpa = spawnSync(opaBin, ['version'], { encoding: 'utf8' }).status === 0;
describe.skipIf(!haveOpa)('with a real OPA and the shipped policy', () => {
  let opa: ChildProcess;
  let pdp: OpaPdp;
  beforeAll(async () => {
    const port = await closedPort();
    opa = spawn(opaBin, ['run', '--server', '--addr', `127.0.0.1:${port}`, 'src/governance/policy/opa'], { stdio: 'ignore' });
    pdp = new OpaPdp({ url: `http://127.0.0.1:${port}`, timeoutMs: 2000 });
    const deadline = Date.now() + 10_000;
    while (!(await pdp.checkHealth()).ok) {
      if (Date.now() > deadline) throw new Error('OPA did not become healthy');
      await new Promise((r) => setTimeout(r, 100));
    }
  }, 15_000);
  afterAll(() => { opa?.kill(); });
  beforeEach(() => { setPolicyDecisionPoint(pdp); });

  it('a host the request names is reached only when the installation\'s allowlist has it', async () => {
    expect(await post(SSH)).toMatchObject({ status: 403, json: { error: 'policy_denied', ruleId: 'connect-deny-unlisted-destination' } });
    expect(connections).toBe(0);
    process.env['SANDBOX_ALLOWED_DOMAINS'] = 'other.example.test,127.0.0.1';
    resetConfig();
    try {
      expect(await post(SSH)).toMatchObject({ status: 200, json: { success: true } });
      expect(connections).toBe(1);
      expect(events().at(-1)!.policy_decision).toMatch(/^aegis\.connect@[0-9.-]+\/connect-allow-listed-destination\/ALLOW$/);
    } finally {
      delete process.env['SANDBOX_ALLOWED_DOMAINS'];
      resetConfig();
    }
  });

  it('a file on the server that the request names is not read or handed to a program; a test that sends nothing is allowed', async () => {
    expect(await post({ provider: 'onprem', config: { type: 'kubernetes', kubeconfig: '/etc/hostname' } })).toMatchObject({ status: 403, json: { ruleId: 'connect-deny-caller-path' } });
    // Before this gate, the answer told the caller whether the file exists.
    expect(await post({ provider: 'gcp', config: { projectId: 'p', keyFile: '/etc/hostname' } })).toMatchObject({ status: 403, json: { ruleId: 'connect-deny-caller-path' } });
    expect(await post({ provider: 'onprem', config: { type: 'kubernetes', apiServer: 'not a url', token: 't' } })).toMatchObject({ status: 403, json: { ruleId: 'connect-deny-malformed' } });
    expect(await post({ provider: 'aws', config: { accessKeyId: 'AKIAEXAMPLE000000001', secretAccessKey: 'x'.repeat(24) } })).toMatchObject({ status: 200, json: { success: true } });
    expect(events().at(-1)!.policy_decision).toMatch(/\/connect-allow-no-outbound\/ALLOW$/);
  });
});
