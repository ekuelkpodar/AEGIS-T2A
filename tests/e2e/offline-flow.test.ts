/**
 * F12 / WS5 G1: the real app, started with AEGIS_OFFLINE=true, serves a full
 * intent -> policy -> plan -> execution -> audit flow using only loopback:
 * a stub local LLM (Ollama protocol), real OPA and a stub internal service
 * that the plan's http step calls. The app runs with the network guard
 * preloaded, so any non-loopback connection it tries is refused and
 * reported; the test requires none. Needs an `opa` binary (AEGIS_OPA_BIN or
 * PATH), like the PDP integration test.
 *
 * The intent is a low-risk read, so no approval is needed. (When this was
 * written an approved workflow paused again at its first approval step and
 * never ran; since Enterprise M3 a recorded approval covers its steps, tested
 * in tests/executor/authorized-step.test.ts.) The container run with
 * --network none, and evidence export, come with WS5 G3 (images) and
 * WS1 (evidence engine).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { issueDevToken, resolveAuthSettings } from '../../src/api/auth.js';
import { closedPort } from '../helpers/fake-opa.js';
import { startRealOpa, type RealOpa } from '../helpers/real-opa.js';
import { fetchSoon, startOnFreePort, waitFor as waitForChild } from '../../src/demo/start-on-port.js';

const opaBin = process.env['AEGIS_OPA_BIN'] ?? 'opa';
const haveOpa = spawnSync(opaBin, ['version'], { encoding: 'utf8' }).status === 0;
const SECRET = 'offline-e2e-secret-at-least-32-characters!';
const MARKER = 'NETWORK_GUARD_VIOLATION';

function body(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
  });
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function waitFor(check: () => Promise<boolean>, what: string | (() => string), ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check().catch(() => false))) {
    // `what` may be a function so a failure message can include output gathered while waiting.
    if (Date.now() > deadline) throw new Error(`${typeof what === 'function' ? what() : what} did not become ready`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

describe.skipIf(!haveOpa)('offline intent -> execution flow (real app, AEGIS_OFFLINE=true)', () => {
  let opa: RealOpa;
  let app: ChildProcess;
  let llm: Server;
  let internal: Server;
  let base: string;
  let internalUrl: string;
  let stderr = '';
  const llmCalls: string[] = [];
  const internalCalls: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'aegis-offline-e2e-'));
  const auth = resolveAuthSettings({
    nodeEnv: 'test', jwtSecret: SECRET, jwtAlgorithm: 'HS256',
    jwtPublicKeyFile: undefined, jwtIssuer: undefined, jwtAudience: undefined,
  });
  const operator = issueDevToken(auth, 'test', { sub: 'alice', roles: ['operator'] });
  const assessor = issueDevToken(auth, 'test', { sub: 'carol', roles: ['assessor'] });

  async function api(token: string, method: string, path: string, payload?: unknown) {
    const res = await fetch(`${base}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  }

  beforeAll(async () => {
    internal = createServer((req, res) => {
      internalCalls.push(`${req.method} ${req.url}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', inventory: 3 }));
    });
    internalUrl = await listen(internal);

    // Stub local LLM speaking the Ollama chat API.
    llm = createServer(async (req, res) => {
      const raw = await body(req);
      llmCalls.push(`${req.method} ${req.url}`);
      const prompt = raw ? JSON.stringify(JSON.parse(raw).messages ?? []) : '';
      let content = '';
      if (prompt.includes('toolAdapter')) {
        content = JSON.stringify([
          {
            action: 'refresh_inventory_report',
            description: 'Refresh the inventory report',
            toolAdapter: 'http:request',
            parameters: { url: `${internalUrl}/inventory`, method: 'GET' },
            hasSideEffects: false,
            estimatedCost: 0,
            estimatedDurationSeconds: 1,
            riskLevel: 'low',
            dependencies: [],
          },
        ]);
      } else if (prompt.includes('estimatedRisk')) {
        content = JSON.stringify({
          actionType: 'http_request',
          description: 'Refresh the inventory report from the internal service',
          targetResources: ['inventory-service'],
          requiredCapabilities: ['http:request'],
          parameters: { url: `${internalUrl}/inventory` },
          hasSideEffects: false,
          estimatedRisk: 'low',
          estimatedCost: 0,
          confidence: 0.95,
        });
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'stub-local', message: { role: 'assistant', content }, done: true, prompt_eval_count: 10, eval_count: 10 }));
    });
    const llmUrl = await listen(llm);

    opa = await startRealOpa(opaBin);
    const opaPort = opa.port;

    const environment = (port: number): NodeJS.ProcessEnv => ({
      PATH: process.env['PATH'],
      HOME: process.env['HOME'],
      NODE_ENV: 'development',
      LOG_LEVEL: 'warn',
      PORT: String(port),
      AEGIS_LISTEN_HOST: '127.0.0.1',
      DATABASE_PATH: join(dir, 'aegis.db'),
      AEGIS_KEYSTORE_DIR: join(dir, 'keys'),
      JWT_SECRET: SECRET,
      AEGIS_OFFLINE: 'true',
      LLM_PROVIDER: 'ollama',
      OLLAMA_BASE_URL: llmUrl,
      OPA_URL: `http://127.0.0.1:${opaPort}`,
      SANDBOX_ALLOW_LOCALHOST: 'true',
      RATE_LIMIT_MAX_REQUESTS: '100000',
      PROMPT_CACHE_ENABLED: 'false',
    });
    // A picked port can be taken before the app listens on it, so a start that does not become ready is made again.
    const started = await startOnFreePort<ChildProcess>({
      attempts: 4,
      start: (port) => {
        stderr = '';
        const child = spawn(
          process.execPath,
          ['--import', 'tsx', '--import', './tests/setup/network-guard-preload.mjs', 'src/index.ts'],
          { env: environment(port), stdio: ['ignore', 'ignore', 'pipe'] },
        );
        child.stderr?.on('data', (c) => (stderr += String(c)));
        return child;
      },
      ready: (port, child) => waitForChild(async () => (await fetchSoon(`http://127.0.0.1:${port}/api/v1/health`)).ok, () => `the app (stderr: ${stderr.slice(-2000)})`, 60_000, () => child.exitCode !== null),
      stop: async (child) => { if (child.exitCode === null) child.kill('SIGKILL'); },
    });
    app = started.child;
    base = `http://127.0.0.1:${started.port}`;
  }, 90_000);

  afterAll(async () => {
    app?.kill();
    opa?.stop();
    await Promise.all([llm, internal].filter(Boolean).map((s) => new Promise<void>((r) => s.close(() => r()))));
    rmSync(dir, { recursive: true, force: true });
  });

  it('runs intent -> policy -> plan -> execution -> audit with no non-loopback connection', async () => {
    const intent = await api(operator, 'POST', '/intents', { text: 'Refresh the inventory report' });
    expect(intent.status, JSON.stringify(intent.json)).toBe(201);
    expect(intent.json.intent.metadata?.parsingMethod).not.toBe('heuristic');
    // Decided by the real OPA gateway policy.
    expect(intent.json.policyResult).toMatchObject({ policyId: 'aegis.gateway', ruleId: 'allow-low-risk-read' });
    const intentId = intent.json.intent.intentId as string;

    const plan = await api(operator, 'POST', `/intents/${intentId}/plan`);
    expect(plan.status, JSON.stringify(plan.json)).toBe(201);
    const planId = plan.json.plan.planId as string;
    expect(plan.json.plan.steps).toHaveLength(1);
    expect(plan.json.plan.approvalRequired).toBe(false);

    const started = await api(operator, 'POST', `/plans/${planId}/execute`);
    expect(started.status, JSON.stringify(started.json)).toBe(201);
    const workflowId = started.json.workflow.workflowId as string;

    await waitFor(async () => {
      const wf = await api(operator, 'GET', `/workflows/${workflowId}`);
      return ['completed', 'COMPLETED'].includes(wf.json.workflow.status);
    }, 'workflow completion', 20_000);
    expect(internalCalls).toEqual(['GET /inventory']);
    expect(llmCalls.filter((c) => c === 'POST /api/chat')).toHaveLength(2);

    const events = await api(assessor, 'GET', '/audit/events?limit=200');
    expect(events.status).toBe(200);
    const types = (events.json.events as Array<{ eventType: string }>).map((e) => e.eventType);
    for (const t of ['INTENT_CREATED', 'PLAN_GENERATED', 'WORKFLOW_STARTED', 'STEP_COMPLETED']) {
      expect(types.map((x) => x.toUpperCase()), t).toContain(t);
    }
    // The step was put to the step policy just before it ran, and its audit event says which rule let it run (Enterprise M3).
    const stepEvent = (events.json.events as Array<{ eventType: string; policyDecision?: string }>).find((e) => e.eventType.toUpperCase() === 'STEP_COMPLETED');
    expect(stepEvent?.policyDecision).toMatch(/^aegis\.step@[0-9.-]+\/step-allow-read\/ALLOW\+max_output_bytes$/); // a read, allowed with a bound on what it may keep
    const listed = await api(assessor, 'GET', '/policy/rules');
    expect(listed.status).toBe(200);
    expect((listed.json.policies as Array<{ policyId: string; count: number }>).map((p) => [p.policyId, p.count])).toEqual([['aegis.gateway', 11], ['aegis.step', 12]]);
    expect(listed.json.policyId).toBe('aegis.gateway'); // the earlier fields are unchanged
    expect(listed.json.count).toBe(11);

    const verify = await api(assessor, 'GET', '/audit/verify');
    expect(verify.status).toBe(200);

    expect(stderr).not.toContain(MARKER);
  }, 60_000);

  it('refuses a SaaS provider at startup in offline mode', async () => {
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', '--import', './tests/setup/network-guard-preload.mjs', 'src/index.ts'],
      {
        env: {
          PATH: process.env['PATH'],
          HOME: process.env['HOME'],
          NODE_ENV: 'development',
          PORT: String(await closedPort()),
          DATABASE_PATH: join(dir, 'refused.db'),
          AEGIS_KEYSTORE_DIR: join(dir, 'keys2'),
          AEGIS_OFFLINE: 'true',
          LLM_PROVIDER: 'anthropic',
        },
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain('LLM_PROVIDER=anthropic is a SaaS-only provider');
    expect(result.stderr).not.toContain(MARKER);
  }, 40_000);
});
