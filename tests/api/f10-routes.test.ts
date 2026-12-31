/**
 * F10: the Ollama routes use only OLLAMA_BASE_URL, and the app builder is
 * off unless the `builder` feature flag is on.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { createServer as createHttpServer, type Server } from 'http';
import { existsSync, readdirSync, readFileSync, rmdirSync, rmSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { AddressInfo } from 'net';
import { createServer } from '../../src/api/server.js';
import { issueDevToken, resolveAuthSettings, type AuthSettings } from '../../src/api/auth.js';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, queryAll, runMigrations } from '../../src/core/database.js';
import { getAuditLedger } from '../../src/audit/index.js';
import { getFeatureFlags } from '../../src/deployment/feature-flags.js';
import { setPolicyDecisionPoint } from '../../src/core/pdp.js';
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

describe('POST /settings/ollama/pull reads its body as before', () => {
  it('needs a model, and asks only the configured Ollama for it', async () => {
    for (const body of [{}, [], { model: '' }, { model: null }, { model: 0 }, { model: false }, { name: 'llama3.2' }]) {
      ollamaHits.length = 0;
      const res = await call('POST', '/settings/ollama/pull', body);
      expect([JSON.stringify(body), res.status, res.json, ollamaHits]).toEqual([JSON.stringify(body), 400, { error: 'Model name is required' }, []]);
    }
    ollamaHits.length = 0;
    expect(await call('POST', '/settings/ollama/pull', { model: 'llama3.2', extra: 1 })).toEqual({ status: 200, json: { success: true, message: 'Model llama3.2 pulled successfully' } });
    expect(ollamaHits).toEqual(['POST /api/pull']);
    // Recorded, not endorsed: a model that is not text is passed on as it was sent (open question 10).
    ollamaHits.length = 0;
    expect((await call('POST', '/settings/ollama/pull', { model: 7 })).json).toEqual({ success: true, message: 'Model 7 pulled successfully' });
    expect((await call('POST', '/settings/ollama/pull', { model: { a: 1 } })).json).toEqual({ success: true, message: 'Model [object Object] pulled successfully' });
    expect(ollamaHits).toEqual(['POST /api/pull', 'POST /api/pull']);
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

describe('POST /settings/test-llm and an address the request names', () => {
  const KEY = 'CANARY-installation-key-55aa';
  const withEnv = async (env: Record<string, string>, run: () => Promise<void>): Promise<void> => {
    for (const [name, value] of Object.entries(env)) setEnv(name, value);
    resetConfig();
    try {
      await run();
    } finally {
      for (const name of Object.keys(env)) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
      }
      resetConfig();
    }
  };

  it('does not send the installation\'s own key there: the key is the one the request carries, or none', async () => {
    const seen: string[] = [];
    const listener = createHttpServer((req, res) => {
      seen.push(`${req.url} ${JSON.stringify(req.headers)}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ candidates: [] }));
    });
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    const geminiUrl = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
    try {
      await withEnv({ GEMINI_API_KEY: KEY, ANTHROPIC_API_KEY: KEY, OPENAI_API_KEY: KEY }, async () => {
        const none = await call('POST', '/settings/test-llm', { provider: 'gemini', geminiUrl });
        const own = await call('POST', '/settings/test-llm', { provider: 'gemini', geminiUrl, apiKey: 'CANARY-callers-own-key' });
        expect([none.status, own.status]).toEqual([200, 200]);
        expect(seen).toHaveLength(2);
        expect(seen.some((s) => s.includes(KEY))).toBe(false);
        expect(seen[1]).toContain('CANARY-callers-own-key');
        // Neither key is in an answer.
        expect(JSON.stringify([none.json, own.json])).not.toContain('CANARY');
      });
    } finally {
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
  });

  it.each([
    ['offline mode', { AEGIS_OFFLINE: 'true' }],
    ['an allowlist that does not have the host', { AEGIS_ALLOWED_HOSTS: 'models.example.mil' }],
  ])('%s: a host that is not loopback is not contacted, and loopback still is', async (_name, env) => {
    await withEnv(env, async () => {
      // The network guard of these tests fails a test that tries a host that is not loopback, so passing shows no attempt.
      for (const body of [{ provider: 'ollama', ollamaUrl: 'http://not-allowed.example.org:9' }, { provider: 'gemini', geminiUrl: 'http://not-allowed.example.org:9', apiKey: 'k' }]) {
        expect((await call('POST', '/settings/test-llm', body)).json).toMatchObject({ success: false, message: 'Connection failed' });
      }
      ollamaHits.length = 0;
      expect((await call('POST', '/settings/test-llm', { provider: 'ollama', ollamaUrl })).json).toMatchObject({ success: true });
      expect(ollamaHits.length).toBeGreaterThan(0);
    });
  });
});

describe('GET /settings/models', () => {
  it('lists the models of the provider named, or of the configured one, and an unknown name has none', async () => {
    const list = async (query: string) => {
      const res = await call('GET', `/settings/models?${query}`);
      expect([query, res.status, Array.isArray(res.json.models)]).toEqual([query, 200, true]);
      return [res.json.provider, res.json.models.length];
    };
    expect(await list('')).toEqual(['anthropic', 5]);
    expect(await list('provider=')).toEqual(['anthropic', 5]);
    expect(await list('unknown=1')).toEqual(['anthropic', 5]);
    expect(await list('provider=openai')).toEqual(['openai', 6]);
    expect(await list('provider=ollama')).toEqual(['ollama', 0]);
    // Names are matched exactly; one that is not a provider is echoed with no models, as before.
    expect(await list('provider=OpenAI')).toEqual(['OpenAI', 0]);
    expect(await list('provider=nope')).toEqual(['nope', 0]);
    // Recorded, not endorsed: what is not one name is echoed as it was sent, with no models (open question 11).
    expect(await list('provider=a&provider=b')).toEqual([['a', 'b'], 0]);
    expect(await list('provider[x]=openai')).toEqual([{ x: 'openai' }, 0]);
    // These three answered with no list at all, or an empty object, before: a name every object has is not a provider.
    for (const name of ['toString', '__proto__', 'constructor']) expect(await list(`provider=${name}`)).toEqual([name, 0]);
  });
});

describe('POST /settings/test-llm reads its body', () => {
  it('a provider it does not know is refused, where it failed before; nothing is contacted', async () => {
    for (const provider of ['nope', 'OLLAMA', 'toString', ['ollama'], { a: 1 }, 7]) {
      ollamaHits.length = 0;
      const res = await call('POST', '/settings/test-llm', { provider, ollamaUrl });
      expect([JSON.stringify(provider), res.status, res.json.code, res.json.error, ollamaHits.length])
        .toEqual([JSON.stringify(provider), 400, 'validation_error', 'provider must be one of gemini, anthropic, openai, openrouter, ollama', 0]);
    }
  });

  it('the other fields are passed on as they were sent, as before: an address that is not one fails the test and is not a refusal', async () => {
    const failed = { status: 200, json: { success: false, provider: 'ollama', message: 'Connection failed' } };
    for (const address of [7, { a: 1 }, 'not a url']) {
      ollamaHits.length = 0;
      expect([JSON.stringify(address), await call('POST', '/settings/test-llm', { provider: 'ollama', ollamaUrl: address }), ollamaHits.length]).toEqual([JSON.stringify(address), failed, 0]);
    }
    ollamaHits.length = 0;
    expect((await call('POST', '/settings/test-llm', { provider: 'ollama', ollamaUrl, model: 7, apiKey: { a: 1 }, extra: 1 })).json).toEqual({ success: true, provider: 'ollama', message: 'Connection successful' });
    expect(ollamaHits.length).toBe(1);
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

describe('pulling or deleting a model on the installation\'s Ollama is on record before Ollama is asked', () => {
  const events = () => queryAll<{ actor_id: string; action: string; target_resource: string; success: number; error_code: string | null }>(
    "SELECT actor_id, action, target_resource, success, error_code FROM audit_events WHERE event_type = 'local_model_changed' ORDER BY rowid");

  it('a pull and a delete each leave one event, with who and which model', async () => {
    const before = events().length;
    ollamaHits.length = 0;
    expect((await call('POST', '/settings/ollama/pull', { model: 'llama3.2:latest' })).status).toBe(200);
    expect((await call('DELETE', '/settings/ollama/models/llama3.2')).status).toBe(200);
    expect(ollamaHits).toEqual(['POST /api/pull', 'DELETE /api/delete']);
    expect(events().slice(before)).toEqual([
      { actor_id: 'root', action: 'pull_model', target_resource: 'ollama_model:llama3.2:latest', success: 1, error_code: null },
      { actor_id: 'root', action: 'delete_model', target_resource: 'ollama_model:llama3.2', success: 1, error_code: null },
    ]);
    expect((await getAuditLedger().verifyChain()).valid).toBe(true);
  });

  it('a name that is not a plain model name is recorded by its hash', async () => {
    const before = events().length;
    await call('POST', '/settings/ollama/pull', { model: 'a model with CANARY words 6c1e' });
    expect(events().slice(before)).toEqual([{ actor_id: 'root', action: 'pull_model', target_resource: expect.stringMatching(/^ollama_model:sha256:[0-9a-f]{16}$/), success: 1, error_code: null }]);
    expect(JSON.stringify(queryAll("SELECT * FROM audit_events WHERE event_type = 'local_model_changed'"))).not.toContain('CANARY');
  });

  it('with no record, Ollama is not asked', async () => {
    const before = events().length;
    ollamaHits.length = 0;
    const spy = vi.spyOn(getAuditLedger(), 'record').mockRejectedValue(new Error('disk full'));
    let pulled; let deleted;
    try {
      pulled = await call('POST', '/settings/ollama/pull', { model: 'llama3.2' });
      deleted = await call('DELETE', '/settings/ollama/models/llama3.2');
    } finally {
      spy.mockRestore();
    }
    expect([pulled.status, pulled.json.code, deleted.status, deleted.json.code]).toEqual([503, 'audit_unavailable', 503, 'audit_unavailable']);
    expect([ollamaHits, events().length]).toEqual([[], before]);
  });

  it('a request refused before Ollama is asked leaves no event', async () => {
    const before = events().length;
    expect((await call('POST', '/settings/ollama/pull', {})).status).toBe(400);
    expect((await call('POST', '/settings/ollama/pull', { model: 'llama3.2', url: 'http://169.254.169.254/' })).status).toBe(400);
    expect(events().length).toBe(before);
  });
});
