/**
 * Offline mode and the AEGIS_ALLOWED_HOSTS check (F12).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { getConfig, resetConfig } from '../../src/core/config.js';
import {
  assertNetworkConfig,
  assertOnline,
  hostMatches,
  hostOf,
  isLoopbackHost,
  networkConfigProblems,
  OfflineModeError,
} from '../../src/core/offline.js';

const KEYS = [
  'AEGIS_OFFLINE',
  'AEGIS_ALLOWED_HOSTS',
  'LLM_PROVIDER',
  'OLLAMA_BASE_URL',
  'OPENAI_BASE_URL',
  'GEMINI_BASE_URL',
  'OPA_URL',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'ZAPIER_MCP_ENDPOINT',
  'TEMPORAL_ENABLED',
  'TEMPORAL_ADDRESS',
  'SANDBOX_ALLOWED_DOMAINS',
  'SANDBOX_ENFORCE_EGRESS_ALLOWLIST',
];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

function withEnv(env: Record<string, string>) {
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, env);
  resetConfig();
  return getConfig();
}

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetConfig();
});

describe('host helpers', () => {
  it('recognises loopback', () => {
    for (const h of ['localhost', '127.0.0.1', '127.1.2.3', '::1', '[::1]', 'opa.localhost']) {
      expect(isLoopbackHost(h), h).toBe(true);
    }
    for (const h of ['localhost.attacker.io', '10.0.0.5', '0.0.0.0', '169.254.169.254']) {
      expect(isLoopbackHost(h), h).toBe(false);
    }
  });

  it('matches exact hosts and wildcards', () => {
    expect(hostMatches('opa.corp.mil', 'opa.corp.mil')).toBe(true);
    expect(hostMatches('OPA.corp.mil.', 'opa.corp.mil')).toBe(true);
    expect(hostMatches('a.corp.mil', '*.corp.mil')).toBe(true);
    expect(hostMatches('corp.mil', '*.corp.mil')).toBe(true);
    expect(hostMatches('evilcorp.mil', '*.corp.mil')).toBe(false);
    expect(hostMatches('opa.corp.mil.evil.io', 'opa.corp.mil')).toBe(false);
  });

  it('parses hosts from URLs and host:port', () => {
    expect(hostOf('http://opa.corp.mil:8181/v1')).toBe('opa.corp.mil');
    expect(hostOf('temporal.corp.mil:7233')).toBe('temporal.corp.mil');
    expect(hostOf('[::1]:7233')).toBe('::1');
    expect(hostOf('localhost:7233')).toBe('localhost');
  });
});

describe('networkConfigProblems', () => {
  it('checks nothing when neither offline mode nor the list is set', () => {
    const c = withEnv({ OPA_URL: 'https://opa.example.com', LLM_PROVIDER: 'anthropic' });
    expect(networkConfigProblems(c)).toEqual([]);
  });

  it('offline mode refuses an identity provider elsewhere unless its keys are on disk', () => {
    const base = { AEGIS_OFFLINE: 'true', LLM_PROVIDER: 'ollama', OLLAMA_BASE_URL: 'http://127.0.0.1:11434', OIDC_ISSUER_URL: 'https://login.example.com' };
    expect(networkConfigProblems(withEnv(base))).toEqual([expect.stringContaining('OIDC_ISSUER_URL points at login.example.com')]);
    expect(networkConfigProblems(withEnv({ ...base, OIDC_JWKS_FILE: '/etc/aegis/jwks.json' }))).toEqual([]);
    expect(networkConfigProblems(withEnv({ ...base, AEGIS_ALLOWED_HOSTS: 'login.example.com' }))).toEqual([]);
  });

  it('accepts an all-loopback offline configuration', () => {
    const c = withEnv({ AEGIS_OFFLINE: 'true', LLM_PROVIDER: 'ollama', OLLAMA_BASE_URL: 'http://127.0.0.1:11434' });
    expect(networkConfigProblems(c)).toEqual([]);
    expect(() => assertNetworkConfig(c)).not.toThrow();
  });

  it.each(['anthropic', 'openrouter'])('refuses the SaaS-only provider %s offline', (provider) => {
    const c = withEnv({ AEGIS_OFFLINE: 'true', LLM_PROVIDER: provider });
    expect(networkConfigProblems(c)).toEqual([expect.stringContaining(`LLM_PROVIDER=${provider}`)]);
  });

  it('needs an internal base URL for openai and gemini offline', () => {
    expect(networkConfigProblems(withEnv({ AEGIS_OFFLINE: 'true', LLM_PROVIDER: 'openai' }))).toEqual([
      expect.stringContaining('OPENAI_BASE_URL'),
    ]);
    expect(networkConfigProblems(withEnv({ AEGIS_OFFLINE: 'true', LLM_PROVIDER: 'gemini' }))).toEqual([
      expect.stringContaining('GEMINI_BASE_URL'),
    ]);
    const ok = withEnv({
      AEGIS_OFFLINE: 'true',
      AEGIS_ALLOWED_HOSTS: 'vllm.corp.mil',
      LLM_PROVIDER: 'openai',
      OPENAI_BASE_URL: 'https://vllm.corp.mil/v1',
    });
    expect(networkConfigProblems(ok)).toEqual([]);
  });

  it('names every configured URL outside the list', () => {
    const c = withEnv({
      AEGIS_OFFLINE: 'true',
      AEGIS_ALLOWED_HOSTS: 'opa.corp.mil,*.svc.corp.mil',
      LLM_PROVIDER: 'ollama',
      OLLAMA_BASE_URL: 'http://ollama.svc.corp.mil:11434',
      OPA_URL: 'http://opa.corp.mil:8181',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.vendor.io/v1/traces',
      ZAPIER_MCP_ENDPOINT: 'https://mcp.zapier.com/x',
      TEMPORAL_ENABLED: 'true',
      TEMPORAL_ADDRESS: 'temporal.cloud.io:7233',
    });
    const problems = networkConfigProblems(c);
    expect(problems).toHaveLength(3);
    expect(problems.join('\n')).toMatch(/OTEL_EXPORTER_OTLP_ENDPOINT points at otlp\.vendor\.io/);
    expect(problems.join('\n')).toMatch(/ZAPIER_MCP_ENDPOINT points at mcp\.zapier\.com/);
    expect(problems.join('\n')).toMatch(/TEMPORAL_ADDRESS points at temporal\.cloud\.io/);
    expect(() => assertNetworkConfig(c)).toThrow(/Network configuration refused/);
  });

  it('enforces the list without offline mode too', () => {
    const c = withEnv({ AEGIS_ALLOWED_HOSTS: 'opa.corp.mil', OPA_URL: 'https://opa.other.mil' });
    expect(networkConfigProblems(c)).toEqual([expect.stringContaining('OPA_URL points at opa.other.mil')]);
    // Without offline mode a SaaS provider is still allowed.
    const saas = withEnv({ AEGIS_ALLOWED_HOSTS: 'opa.corp.mil', LLM_PROVIDER: 'anthropic', OPA_URL: 'http://opa.corp.mil' });
    expect(networkConfigProblems(saas)).toEqual([]);
  });

  it('refuses disabling the tool egress allowlist offline', () => {
    const c = withEnv({ AEGIS_OFFLINE: 'true', LLM_PROVIDER: 'ollama', SANDBOX_ENFORCE_EGRESS_ALLOWLIST: 'false' });
    expect(networkConfigProblems(c)).toEqual([expect.stringContaining('SANDBOX_ENFORCE_EGRESS_ALLOWLIST=false')]);
  });

  it('requires sandbox domains to be covered, wildcards by a wildcard', () => {
    const c = withEnv({
      AEGIS_ALLOWED_HOSTS: 'api.corp.mil,*.data.corp.mil',
      SANDBOX_ALLOWED_DOMAINS: 'api.corp.mil,x.data.corp.mil,*.data.corp.mil,*.corp.mil,github.com',
    });
    const problems = networkConfigProblems(c);
    expect(problems).toEqual([
      expect.stringContaining('*.corp.mil'),
      expect.stringContaining('github.com'),
    ]);
  });
});

describe('assertOnline', () => {
  it('throws OfflineModeError only in offline mode', () => {
    expect(() => assertOnline('Slack channel', withEnv({}))).not.toThrow();
    const err = (() => {
      try {
        assertOnline('Slack channel', withEnv({ AEGIS_OFFLINE: 'true', LLM_PROVIDER: 'ollama' }));
      } catch (e) {
        return e;
      }
      return null;
    })();
    expect(err).toBeInstanceOf(OfflineModeError);
    expect((err as OfflineModeError).feature).toBe('Slack channel');
  });
});
