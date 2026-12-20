import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { envBool, getConfig, resetConfig } from '../src/core/config.js';

describe('envBool', () => {
  const schema = envBool(false);

  it.each(['true', 'TRUE', 'True', '1', 'yes', 'YES', 'on', ' true '])(
    'parses %j as true',
    (value) => {
      expect(schema.parse(value)).toBe(true);
    }
  );

  it.each(['false', 'FALSE', 'False', '0', 'no', 'NO', 'off', ' false '])(
    'parses %j as false',
    (value) => {
      expect(schema.parse(value)).toBe(false);
    }
  );

  it('uses the default when unset or empty', () => {
    expect(envBool(false).parse(undefined)).toBe(false);
    expect(envBool(true).parse(undefined)).toBe(true);
    expect(envBool(false).parse('')).toBe(false);
    expect(envBool(true).parse('   ')).toBe(true);
  });

  it('passes real booleans through', () => {
    expect(schema.parse(true)).toBe(true);
    expect(schema.parse(false)).toBe(false);
  });

  it.each(['enabled', 'tru', '2', 'nope', 'null'])('rejects %j', (value) => {
    expect(schema.safeParse(value).success).toBe(false);
  });
});

describe('getConfig boolean env vars', () => {
  const keys = [
    'TEMPORAL_ENABLED',
    'OTEL_ENABLED',
    'PROMPT_CACHE_ENABLED',
    'SANDBOX_ENFORCE_EGRESS_ALLOWLIST',
    'SANDBOX_ALLOW_LOCALHOST',
    'LLM_GUARDRAILS_ENABLED',
  ];
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of keys) saved[key] = process.env[key];
    resetConfig();
  });

  afterEach(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    resetConfig();
  });

  it('treats "false" as false (regression: z.coerce.boolean made it true)', () => {
    for (const key of keys) process.env[key] = 'false';
    const config = getConfig();
    expect(config.temporalEnabled).toBe(false);
    expect(config.otelEnabled).toBe(false);
    expect(config.promptCacheEnabled).toBe(false);
    expect(config.sandboxEnforceEgressAllowlist).toBe(false);
    expect(config.sandboxAllowLocalhost).toBe(false);
    expect(config.llmGuardrailsEnabled).toBe(false);
  });

  it('treats "true" as true', () => {
    for (const key of keys) process.env[key] = 'true';
    const config = getConfig();
    expect(config.temporalEnabled).toBe(true);
    expect(config.otelEnabled).toBe(true);
    expect(config.promptCacheEnabled).toBe(true);
    expect(config.sandboxEnforceEgressAllowlist).toBe(true);
    expect(config.sandboxAllowLocalhost).toBe(true);
    expect(config.llmGuardrailsEnabled).toBe(true);
  });

  it('keeps LLM guardrails on by default when unset', () => {
    for (const key of keys) delete process.env[key];
    expect(getConfig().llmGuardrailsEnabled).toBe(true);
  });

  it('rejects an unrecognised value instead of guessing', () => {
    process.env['TEMPORAL_ENABLED'] = 'enabled';
    expect(() => getConfig()).toThrow('Invalid configuration');
  });
});
