/**
 * Offline mode and the host allowlist (F12 / WS5 G1).
 *
 * AEGIS_OFFLINE=true is for air-gapped deployments. The app makes no call to a
 * SaaS LLM, a cloud metadata service, a messaging channel or a CDN, and every
 * URL it is configured with must point at loopback or at a host listed in
 * AEGIS_ALLOWED_HOSTS. The list is also enforced when it is set without
 * offline mode. Startup refuses a configuration that breaks either rule.
 */
import type { Config } from './config.js';
import { getConfig } from './config.js';

/** LLM providers that only exist as public SaaS endpoints. */
const SAAS_ONLY_PROVIDERS = new Set(['anthropic', 'openrouter']);

export class OfflineModeError extends Error {
  readonly feature: string;
  constructor(feature: string, detail?: string) {
    super(`${feature} is disabled in offline mode (AEGIS_OFFLINE=true)${detail ? `: ${detail}` : ''}`);
    this.name = 'OfflineModeError';
    this.feature = feature;
  }
}

export interface ConfiguredUrl {
  setting: string;
  value: string;
}

export function isOffline(config: Config = getConfig()): boolean {
  return config.offline;
}

/** True when configured URLs must be checked against the allowlist. */
export function allowlistEnforced(config: Config = getConfig()): boolean {
  return config.offline || config.allowedHosts.length > 0;
}

/** Throw OfflineModeError when offline mode is on. */
export function assertOnline(feature: string, config: Config = getConfig()): void {
  if (config.offline) throw new OfflineModeError(feature);
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

export function isLoopbackHost(host: string): boolean {
  const h = normalizeHost(host);
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1') return true;
  const v4 = h.startsWith('::ffff:') ? h.slice(7) : h;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

/** Exact host, or `*.example.mil` for the domain and its subdomains. */
export function hostMatches(host: string, entry: string): boolean {
  const h = normalizeHost(host);
  const e = normalizeHost(entry);
  if (e.startsWith('*.')) {
    const base = e.slice(2);
    return h === base || h.endsWith(`.${base}`);
  }
  return h === e;
}

export function isHostAllowed(host: string, config: Config = getConfig()): boolean {
  return isLoopbackHost(host) || config.allowedHosts.some((entry) => hostMatches(host, entry));
}

/** Host of a URL, or of a bare `host:port` (Temporal's address). */
export function hostOf(value: string): string | null {
  // Only scheme URLs go through URL: `host:7233` would parse with `host:` as the scheme.
  if (value.includes('://')) {
    try {
      const host = normalizeHost(new URL(value).hostname);
      return host || null;
    } catch {
      return null;
    }
  }
  // host:port, [v6]:port or a bare host
  const m = /^\[?([^\]/]+?)\]?(?::\d+)?$/.exec(value.trim());
  return m?.[1] ? normalizeHost(m[1]) : null;
}

/** Every outbound target the configuration names. */
export function configuredUrls(config: Config = getConfig()): ConfiguredUrl[] {
  const urls: ConfiguredUrl[] = [{ setting: 'OPA_URL', value: config.opaUrl }];
  const optional: Array<[string, string | undefined]> = [
    ['OLLAMA_BASE_URL', config.ollamaBaseUrl],
    ['OPENAI_BASE_URL', config.openaiBaseUrl],
    ['GEMINI_BASE_URL', config.geminiBaseUrl],
    ['OTEL_EXPORTER_OTLP_ENDPOINT', config.otelEndpoint],
    ['ZAPIER_MCP_ENDPOINT', config.zapierMcpEndpoint],
  ];
  for (const [setting, value] of optional) if (value) urls.push({ setting, value });
  if (config.temporalEnabled) urls.push({ setting: 'TEMPORAL_ADDRESS', value: config.temporalAddress });
  for (const domain of config.sandboxAllowedDomains) {
    urls.push({ setting: 'SANDBOX_ALLOWED_DOMAINS', value: domain });
  }
  return urls;
}

function domainAllowed(entry: string, config: Config): boolean {
  // A sandbox entry is allowed if every host it can match is allowed: a
  // wildcard needs an equal or wider wildcard in the list.
  const e = normalizeHost(entry);
  if (!e.startsWith('*.')) return isHostAllowed(e, config);
  const base = e.slice(2);
  return config.allowedHosts.some((a) => {
    const n = normalizeHost(a);
    return n.startsWith('*.') && hostMatches(base, n);
  });
}

/**
 * Problems that must stop startup. Empty when the configuration is fine or
 * neither offline mode nor the allowlist is on.
 */
export function networkConfigProblems(config: Config = getConfig()): string[] {
  const problems: string[] = [];
  if (config.offline) {
    if (SAAS_ONLY_PROVIDERS.has(config.llmProvider)) {
      problems.push(
        `LLM_PROVIDER=${config.llmProvider} is a SaaS-only provider; offline mode allows ollama, or openai/gemini with OPENAI_BASE_URL/GEMINI_BASE_URL on an allowed host`,
      );
    }
    if (config.llmProvider === 'openai' && !config.openaiBaseUrl) {
      problems.push('LLM_PROVIDER=openai needs OPENAI_BASE_URL in offline mode (api.openai.com is not reachable)');
    }
    if (config.llmProvider === 'gemini' && !config.geminiBaseUrl) {
      problems.push('LLM_PROVIDER=gemini needs GEMINI_BASE_URL in offline mode (the public Gemini API is not reachable)');
    }
  }
  if (!allowlistEnforced(config)) return problems;

  for (const { setting, value } of configuredUrls(config)) {
    if (setting === 'SANDBOX_ALLOWED_DOMAINS') {
      if (!domainAllowed(value, config)) {
        problems.push(`SANDBOX_ALLOWED_DOMAINS entry ${value} is not covered by AEGIS_ALLOWED_HOSTS`);
      }
      continue;
    }
    const host = hostOf(value);
    if (!host) {
      problems.push(`${setting}=${value} has no parseable host`);
    } else if (!isHostAllowed(host, config)) {
      problems.push(`${setting} points at ${host}, which is not loopback or in AEGIS_ALLOWED_HOSTS`);
    }
  }
  return problems;
}

/** Throw at startup if the network configuration breaks offline mode or the allowlist. */
export function assertNetworkConfig(config: Config = getConfig()): void {
  const problems = networkConfigProblems(config);
  if (problems.length > 0) {
    throw new Error(`Network configuration refused:\n  - ${problems.join('\n  - ')}`);
  }
}
