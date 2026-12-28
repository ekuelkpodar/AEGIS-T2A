import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { parseIntent, parseIntentHeuristic, IntentParserUnavailableError } from '../../src/gateway/intent-parser.js';
import { TypedIntentSchema } from '../../src/core/types.js';
import { resetConfig } from '../../src/core/config.js';
import { randomUUID } from 'crypto';
import { tmpdir } from 'os';
import { join } from 'path';
import { closeDatabase, runMigrations } from '../../src/core/database.js';
import { resetPolicyDecisionPoint, setPolicyDecisionPoint } from '../../src/core/pdp.js';
import { stubPdp } from '../helpers/stub-pdp.js';
import {
  getLLMProvider,
  initializeLLMProvider,
  setActiveProvider,
  type LLMCompletionOptions,
  type LLMProvider,
} from '../../src/providers/llm/index.js';

const llmResponse = {
  actionType: 'query',
  description: 'List storage buckets',
  targetResources: ['s3'],
  requiredCapabilities: ['storage:read'],
  parameters: {},
  hasSideEffects: false,
  estimatedRisk: 'low',
  estimatedCost: 0,
  confidence: 0.9,
};

const ENV_KEYS = [
  'LLM_PROVIDER', 'LLM_MODEL', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY',
  'GEMINI_API_KEY', 'OLLAMA_BASE_URL', 'PROMPT_CACHE_ENABLED',
];
const saved: Record<string, string | undefined> = {};
let original: LLMProvider;

function stub(reply: string | Error): LLMProvider & { calls: LLMCompletionOptions[] } {
  const calls: LLMCompletionOptions[] = [];
  return {
    name: 'stub',
    calls,
    complete: async (options) => {
      calls.push(options);
      if (reply instanceof Error) throw reply;
      return { content: reply, model: 'stub-model' };
    },
    testConnection: async () => true,
  };
}

beforeAll(() => {
  for (const key of [...ENV_KEYS, 'DATABASE_PATH']) saved[key] = process.env[key];
  process.env['PROMPT_CACHE_ENABLED'] = 'false';
  // Every model call is put to the model call policy and recorded; here the policy allows them all.
  process.env['DATABASE_PATH'] = join(tmpdir(), `aegis-intent-parser-${randomUUID()}.db`);
  resetConfig();
  runMigrations();
  setPolicyDecisionPoint(stubPdp(() => ({ outcome: 'ALLOW', policyId: 'aegis.model' })));
  original = getLLMProvider();
});

afterEach(() => {
  vi.unstubAllGlobals();
  setActiveProvider(original);
});

afterAll(() => {
  resetPolicyDecisionPoint();
  closeDatabase();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfig();
});

describe('parseIntent through the provider layer', () => {
  // Regression: TypedIntentSchema required UUIDs, so the int_<uuid> intent ID
  // and non-UUID user IDs were rejected and every parsed intent failed.
  it.each(['anonymous', 'user-123'])('returns a valid intent for a well-formed reply (userId %j)', async (userId) => {
    setActiveProvider(stub(JSON.stringify(llmResponse)));
    const result = await parseIntent(userId, 'list all S3 buckets');
    expect(result.success).toBe(true);
    expect(result.intent?.intentId).toMatch(/^int_/);
    expect(result.intent?.userId).toBe(userId);
    expect(TypedIntentSchema.safeParse(result.intent).success).toBe(true);
  });

  it('passes the routed model to the provider', async () => {
    process.env['LLM_MODEL'] = 'routed-model';
    resetConfig();
    const provider = stub(JSON.stringify(llmResponse));
    setActiveProvider(provider);
    await parseIntent('u', 'list all S3 buckets');
    expect(provider.calls[0]?.model).toBe('routed-model');
    delete process.env['LLM_MODEL'];
    resetConfig();
  });

  it('asks for clarification on low confidence rather than failing', async () => {
    setActiveProvider(stub(JSON.stringify({ ...llmResponse, confidence: 0.4 })));
    const result = await parseIntent('u', 'do the thing');
    expect(result).toMatchObject({ success: false, clarificationNeeded: true });
  });

  it.each([
    ['the provider throws', new Error('connect ECONNREFUSED')],
    ['the reply has no JSON', 'Sorry, I cannot help with that.'],
    ['the JSON is the wrong shape', JSON.stringify({ actionType: 'query' })],
  ])('throws IntentParserUnavailableError when %s', async (_label, reply) => {
    setActiveProvider(stub(reply));
    await expect(parseIntent('u', 'list buckets')).rejects.toBeInstanceOf(IntentParserUnavailableError);
  });
});

describe('provider selection per LLM_PROVIDER', () => {
  it.each([
    ['anthropic', 'ANTHROPIC_API_KEY', 'api.anthropic.com'],
    ['openai', 'OPENAI_API_KEY', 'api.openai.com'],
    ['openrouter', 'OPENROUTER_API_KEY', 'openrouter.ai'],
    ['gemini', 'GEMINI_API_KEY', 'generativelanguage.googleapis.com'],
    ['ollama', null, '127.0.0.1:9'],
  ] as const)('LLM_PROVIDER=%s sends the parse request to its API', async (name, keyVar, host) => {
    process.env['LLM_PROVIDER'] = name;
    if (keyVar) process.env[keyVar] = 'test-key-not-used';
    process.env['OLLAMA_BASE_URL'] = 'http://127.0.0.1:9';
    resetConfig();
    initializeLLMProvider();

    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string | URL) => {
      urls.push(String(url));
      return new Response('{"error":"unavailable"}', { status: 503, headers: { 'content-type': 'application/json' } });
    });

    const error = await parseIntent('u', 'list buckets').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IntentParserUnavailableError);
    expect((error as Error).message).toContain(`(${name})`);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain(host);
  });

  it('parses end to end with Ollama and no API key at all', async () => {
    const server: Server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        expect(req.url).toBe('/api/chat');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ model: 'llama3.2', message: { role: 'assistant', content: JSON.stringify(llmResponse) }, done: true }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      process.env['LLM_PROVIDER'] = 'ollama';
      process.env['OLLAMA_BASE_URL'] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      delete process.env['ANTHROPIC_API_KEY'];
      resetConfig();
      initializeLLMProvider();
      const result = await parseIntent('u', 'list all S3 buckets');
      expect(result.success).toBe(true);
      expect(result.intent?.actionType).toBe('query');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('parseIntentHeuristic', () => {
  it('always requires approval, whatever risk the keywords suggest', () => {
    for (const text of ['purge all buckets', 'list buckets', 'delete the vpc']) {
      const result = parseIntentHeuristic('u', text, 'model down');
      expect(result.intent?.approvalRequired).toBe(true);
      expect(result.intent?.confidence).toBe(0.5);
      expect(result.intent?.metadata).toMatchObject({ parsingMethod: 'heuristic', fallbackReason: 'model down' });
    }
  });
});
