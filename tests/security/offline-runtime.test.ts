/**
 * F12: in offline mode / with AEGIS_ALLOWED_HOSTS, outbound calls are refused
 * before any connection is attempted, and loopback keeps working.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resetConfig } from '../../src/core/config.js';
import { guardedFetch, HostNotAllowedError, OfflineModeError, onlineOnlyFetch } from '../../src/core/offline.js';
import {
  AnthropicProvider,
  GeminiProvider,
  OllamaProvider,
  OpenAIProvider,
  OpenRouterProvider,
} from '../../src/providers/llm/index.js';
import { AWSAttestor } from '../../src/identity/attestors/aws-attestor.js';
import { GCPAttestor } from '../../src/identity/attestors/gcp-attestor.js';
import { AzureAttestor } from '../../src/identity/attestors/azure-attestor.js';
import { initializeWorkloadAttestation } from '../../src/identity/attestors/workload-attestation.js';
import { getNodeAttestationService } from '../../src/identity/attestors/node-attestation.js';
import { SlackBot } from '../../src/channels/slack.js';

const KEYS = ['AEGIS_OFFLINE', 'AEGIS_ALLOWED_HOSTS', 'LLM_PROVIDER'];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
let local: Server;
let localUrl: string;
const hits: string[] = [];

function env(values: Record<string, string>): void {
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, values);
  resetConfig();
}

beforeAll(async () => {
  local = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url?.startsWith('/v1/chat/completions')) {
      res.end(JSON.stringify({ model: 'local', choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    } else {
      res.end(JSON.stringify({ model: 'local', message: { content: 'hi' }, done: true, prompt_eval_count: 1, eval_count: 1 }));
    }
  });
  await new Promise<void>((r) => local.listen(0, '127.0.0.1', r));
  localUrl = `http://127.0.0.1:${(local.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => local.close(() => r()));
});

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetConfig();
  vi.restoreAllMocks();
});

const msg = { messages: [{ role: 'user' as const, content: 'hello' }] };

describe('LLM providers', () => {
  it.each([
    ['anthropic', () => new AnthropicProvider({ apiKey: 'k' }), 'api.anthropic.com'],
    ['openrouter', () => new OpenRouterProvider({ apiKey: 'k' }), 'openrouter.ai'],
    ['openai', () => new OpenAIProvider({ apiKey: 'k' }), 'api.openai.com'],
    ['gemini', () => new GeminiProvider({ apiKey: 'k' }), 'generativelanguage.googleapis.com'],
  ])('%s refuses its public endpoint before connecting', async (_name, make, host) => {
    env({ AEGIS_OFFLINE: 'true', LLM_PROVIDER: 'ollama' });
    const spy = vi.spyOn(globalThis, 'fetch');
    const err = await make().complete(msg).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HostNotAllowedError);
    expect((err as HostNotAllowedError).host).toBe(host);
    expect(spy).not.toHaveBeenCalled();
  });

  it('allows an OpenAI-compatible endpoint on loopback and on a listed host', async () => {
    env({ AEGIS_OFFLINE: 'true', LLM_PROVIDER: 'openai' });
    const result = await new OpenAIProvider({ apiKey: 'k', baseUrl: `${localUrl}/v1` }).complete(msg);
    expect(result.content).toBe('hi');

    env({ AEGIS_OFFLINE: 'true', AEGIS_ALLOWED_HOSTS: 'vllm.corp.mil', LLM_PROVIDER: 'openai' });
    const spy = vi.spyOn(globalThis, 'fetch');
    await expect(new OpenAIProvider({ apiKey: 'k', baseUrl: 'https://vllm.other.mil/v1' }).complete(msg)).rejects.toThrow(
      HostNotAllowedError,
    );
    expect(spy).not.toHaveBeenCalled();
  });

  it('allows Ollama on loopback', async () => {
    env({ AEGIS_OFFLINE: 'true', LLM_PROVIDER: 'ollama' });
    const result = await new OllamaProvider({ baseUrl: localUrl }).complete(msg);
    expect(result.content).toBe('hi');
    expect(hits).toContain('POST /api/chat');
  });

  it('does not restrict providers when neither offline mode nor the list is set', async () => {
    env({});
    const result = await new OpenAIProvider({ apiKey: 'k', baseUrl: `${localUrl}/v1` }).complete(msg);
    expect(result.content).toBe('hi');
  });
});

describe('cloud attestors', () => {
  it('never probe instance metadata offline', async () => {
    env({ AEGIS_OFFLINE: 'true', LLM_PROVIDER: 'ollama' });
    const spy = vi.spyOn(globalThis, 'fetch');
    for (const a of [new AWSAttestor(), new GCPAttestor(), new AzureAttestor()]) {
      expect(await a.canAttest(), a.name).toBe(false);
    }
    expect(await getNodeAttestationService().attestCurrentNode()).toBeNull();
    const result = await initializeWorkloadAttestation();
    expect(['aws', 'gcp', 'azure']).not.toContain(result?.attestorType);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('channels and other outbound calls', () => {
  it('channels are refused offline, whatever the host', async () => {
    env({ AEGIS_OFFLINE: 'true', LLM_PROVIDER: 'ollama' });
    const bot = new SlackBot({ botToken: 'xoxb-test' });
    const spy = vi.spyOn(globalThis, 'fetch');
    const err = await (bot as unknown as { request: (m: string, p: object) => Promise<unknown> })
      .request('chat.postMessage', {})
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OfflineModeError);
    await expect(onlineOnlyFetch('Telegram channel')(`${localUrl}/x`)).rejects.toThrow(OfflineModeError);
    expect(spy).not.toHaveBeenCalled();
  });

  it('guardedFetch refuses unlisted hosts and passes loopback', async () => {
    env({ AEGIS_ALLOWED_HOSTS: 'hooks.corp.mil' });
    const f = guardedFetch('Approval webhook');
    await expect(f('https://hooks.slack.com/services/x')).rejects.toThrow(/Approval webhook to hooks\.slack\.com refused/);
    const res = await f(`${localUrl}/ok`);
    expect(res.status).toBe(200);
  });
});
