/**
 * Enterprise M5: redaction across "traces", verified with synthetic canary
 * strings. Everything a span is given is recorded here in place of a
 * tracer (nothing is sent anywhere) and searched for the secrets.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { trace, type Span, type Tracer } from '@opentelemetry/api';
import { setSpanAttributes, withSpan } from '../../src/observability/index.js';

const CANARY = 'CANARY-trace-8b21f0';
const SECRETS = [`password=${CANARY}`, `Authorization: Bearer ${CANARY}xxxx`, `token: ${CANARY}`, `api_key=${CANARY}-0123456789abcdef`];

/** A tracer whose one span keeps everything it is given. */
function recording(): { given: unknown[] } {
  const given: unknown[] = [];
  const keep = (...args: unknown[]) => { given.push(args); return span; };
  const span = { setAttributes: keep, setAttribute: keep, recordException: keep, setStatus: keep, addEvent: keep, updateName: keep, end: () => undefined } as unknown as Span;
  const tracer = { startActiveSpan: (name: string, options: unknown, fn: (s: Span) => unknown) => { given.push([name, options]); return fn(span); } } as unknown as Tracer;
  vi.spyOn(trace, 'getTracer').mockReturnValue(tracer);
  return { given };
}
afterEach(() => vi.restoreAllMocks());

describe('secrets do not reach a span', () => {
  it('not by the attributes a span starts with or is given later', async () => {
    const { given } = recording();
    await withSpan('step.run', { 'aegis.note': SECRETS.join(' '), 'aegis.list': SECRETS, 'aegis.count': 3 }, async (span) => {
      setSpanAttributes(span, { 'aegis.later': `said ${SECRETS[1]}` });
    });
    const text = JSON.stringify(given);
    expect(text.includes(CANARY)).toBe(false);
    expect(text).toContain('"aegis.count":3');
    expect(text).toContain('REDACTED');
  });

  it('not by an error thrown inside it: the exception event, its stack and the status message', async () => {
    const { given } = recording();
    const error = new TypeError(`upstream refused: ${SECRETS.join(' ')}`);
    await expect(withSpan('step.run', {}, async () => { throw error; })).rejects.toBe(error); // the caller still gets the error itself
    const text = JSON.stringify(given);
    expect(text.includes(CANARY)).toBe(false);
    const [exception] = given.find((g) => Array.isArray(g) && typeof (g[0] as { name?: string })?.name === 'string' && 'message' in (g[0] as object)) as [{ name: string; message: string; stack: string }];
    expect(exception.name).toBe('TypeError');
    expect(exception.message).toMatch(/^upstream refused: \[REDACTED/);
    expect(exception.stack).toContain('trace-canary.test.ts');
  });

  it('something thrown that is not an Error is recorded as text, redacted', async () => {
    const { given } = recording();
    await expect(withSpan('step.run', {}, async () => { throw `failed with ${SECRETS[0]}`; })).rejects.toBe(`failed with ${SECRETS[0]}`);
    expect(JSON.stringify(given).includes(CANARY)).toBe(false);
  });
});
