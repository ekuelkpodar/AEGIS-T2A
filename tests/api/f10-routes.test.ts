/**
 * F10: the Ollama routes use only OLLAMA_BASE_URL, and the app builder is
 * off unless the `builder` feature flag is on.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { randomUUID } from 'crypto';
import { createServer as createHttpServer, type Server } from 'http';
import { existsSync, readdirSync, readFileSync, rmdirSync, rmSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { AddressInfo } from 'net';
import { createServer } from '../../src/api/server.js';
import { issueDevToken, resolveAuthSettings, type AuthSettings } from '../../src/api/auth.js';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, runMigrations } from '../../src/core/database.js';
import { getFeatureFlags } from '../../src/deployment/feature-flags.js';
import { resetPolicyDecisionPoint, setPolicyDecisionPoint } from '../../src/core/pdp.js';
import { stubPdp } from '../helpers/stub-pdp.js';
import { getLLMProvider, setActiveProvider } from '../../src/providers/llm/index.js';
import type { LLMProvider } from '../../src/providers/llm/index.js';

const SECRET = 'f10-test-secret-that-is-at-least-32-chars';
const dbPath = join(tmpdir(), `aegis-f10-${randomUUID()}.db`);

let app: Server;
let ollama: Server;
let base: string;
let ollamaUrl: string;
let admin: string;
const ollamaHits: string[] = [];
const saved: Record<string, string | undefined> = {};

function setEnv(name: string, value: string): void {
  saved[name] = process.env[name];
  process.env[name] = value;
}

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

beforeAll(async () => {
  ollama = createHttpServer((req, res) => {
    ollamaHits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ models: [{ name: 'llama3.2:latest', size: 1, digest: 'abc', modified_at: '2026-01-01T00:00:00Z' }] }));
  });
  await new Promise<void>((resolve) => ollama.listen(0, '127.0.0.1', resolve));
  ollamaUrl = `http://127.0.0.1:${(ollama.address() as AddressInfo).port}`;

  setEnv('DATABASE_PATH', dbPath);
  setEnv('OLLAMA_BASE_URL', ollamaUrl);
  setEnv('RATE_LIMIT_MAX_REQUESTS', '100000');
  resetConfig();
  runMigrations();
  const auth: AuthSettings = resolveAuthSettings({
    nodeEnv: 'test', jwtSecret: SECRET, jwtAlgorithm: 'HS256',
    jwtPublicKeyFile: undefined, jwtIssuer: undefined, jwtAudience: undefined,
  });
  admin = issueDevToken(auth, 'test', { sub: 'root', roles: ['admin'] });
  app = createServer(auth).listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => app.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => app.close(() => resolve()));
  await new Promise<void>((resolve) => ollama.close(() => resolve()));
  closeDatabase();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  resetConfig();
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
  }
});

describe('Ollama routes', () => {
  it('talk to OLLAMA_BASE_URL', async () => {
    ollamaHits.length = 0;
    const res = await call('GET', '/settings/ollama/models');
    expect(res.status).toBe(200);
    expect(res.json.url).toBe(ollamaUrl);
    expect(ollamaHits).toContain('GET /api/tags');
  });

  it.each([
    ['GET', '/settings/ollama/models?url=http://169.254.169.254/latest/meta-data/'],
    ['GET', '/settings/ollama/discover?url=http://10.0.0.1:2375'],
    ['GET', '/settings/ollama/models/llama3.2?url=http://internal.example'],
    ['DELETE', '/settings/ollama/models/llama3.2?url=http://internal.example'],
  ])('refuse a caller-supplied url on %s %s', async (method, path) => {
    ollamaHits.length = 0;
    const res = await call(method, path);
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/url is not accepted/);
    expect(ollamaHits).toEqual([]);
  });

  it('refuse a url in the pull body', async () => {
    ollamaHits.length = 0;
    const res = await call('POST', '/settings/ollama/pull', { model: 'llama3.2', url: 'http://169.254.169.254/' });
    expect(res.status).toBe(400);
    expect(ollamaHits).toEqual([]);
  });
});

describe('POST /settings/test-llm', () => {
  it('tries the endpoint it is given and leaves the active provider as it was', async () => {
    const active = { name: 'active-stub', complete: async () => ({ content: '', model: 'stub' }), testConnection: async () => true } as unknown as LLMProvider;
    const original = getLLMProvider();
    setActiveProvider(active);
    try {
      ollamaHits.length = 0;
      const res = await call('POST', '/settings/test-llm', { provider: 'ollama', ollamaUrl });
      expect(res.status).toBe(200);
      expect(res.json).toMatchObject({ success: true, provider: 'ollama' });
      expect(ollamaHits.length).toBeGreaterThan(0);
      // It used to make the tried provider, with the key and URL from the request, the one every later prompt went to.
      expect(getLLMProvider()).toBe(active);
    } finally {
      setActiveProvider(original);
    }
  });
});

describe('app builder', () => {
  afterEach(() => {
    getFeatureFlags().setFlag('builder', false);
  });

  it('is off by default, even for admins', async () => {
    for (const [method, path] of [
      ['POST', '/build'],
      ['GET', '/builds'],
      ['GET', '/build/build-1'],
      ['POST', '/build/build-1/stop'],
    ] as const) {
      const res = await call(method, path, method === 'POST' ? { type: 'landing', name: 'x', description: 'y' } : undefined);
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(res.json.flag).toBe('builder');
    }
  });

  it('answers once the builder flag is on', async () => {
    getFeatureFlags().setFlag('builder', true);
    const res = await call('GET', '/builds');
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ builds: [], count: 0 });
  });

  it('never writes a generated file outside the build directory', async () => {
    getFeatureFlags().setFlag('builder', true);
    const tag = randomUUID();
    const outside = [join(process.cwd(), `escape-${tag}.txt`), join(tmpdir(), `abs-${tag}.txt`)];
    const original = getLLMProvider();
    const stub = {
      name: 'stub',
      complete: async () => ({
        content: [
          `=== ../../escape-${tag}.txt ===`, 'pwned', '=== end ===',
          `=== ${outside[1]} ===`, 'pwned', '=== end ===',
          '=== index.html ===', '<h1>ok</h1>', '=== end ===',
        ].join('\n'),
      }),
    } as unknown as LLMProvider;
    setActiveProvider(stub);
    // The build's model call is put to the model call policy; here it allows it.
    setPolicyDecisionPoint(stubPdp(() => ({ outcome: 'ALLOW', policyId: 'aegis.model' })));
    let buildId = '';
    try {
      const started = await call('POST', '/build', { type: 'landing', name: '$(touch /tmp/pwned) --privileged', description: 'test' });
      expect(started.status).toBe(202);
      buildId = started.json.buildId;
      expect(buildId).toMatch(/^build-\d+-[0-9a-f]{12}$/);

      let build: { status: string; logs: string[] } = { status: 'pending', logs: [] };
      for (let i = 0; i < 100 && !['completed', 'failed'].includes(build.status); i++) {
        await new Promise((r) => setTimeout(r, 100));
        build = (await call('GET', `/build/${buildId}`)).json.build;
      }
      expect(build.status).toBe('completed');
      for (const path of outside) expect(existsSync(path), path).toBe(false);
      expect(build.logs.filter((l) => l.startsWith('Skipped: Refused'))).toHaveLength(2);
      expect(readFileSync(join(process.cwd(), 'builds', buildId, 'index.html'), 'utf8')).toBeTruthy();
    } finally {
      setActiveProvider(original);
      for (const path of outside) rmSync(path, { force: true });
      if (buildId) rmSync(join(process.cwd(), 'builds', buildId), { recursive: true, force: true });
      const buildsDir = join(process.cwd(), 'builds');
      if (existsSync(buildsDir) && readdirSync(buildsDir).length === 0) rmdirSync(buildsDir);
    }
  }, 20_000);
});
