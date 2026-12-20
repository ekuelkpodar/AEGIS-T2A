import { describe, it, expect, vi } from 'vitest';
import type { Span } from '@opentelemetry/api';
import { setSpanAttributes, withSpan } from '../../src/observability/index.js';

function fakeSpan(): { span: Span; setAttributes: ReturnType<typeof vi.fn> } {
  const setAttributes = vi.fn();
  return { span: { setAttributes } as unknown as Span, setAttributes };
}

describe('setSpanAttributes', () => {
  it('passes through primitives and redacts secrets in strings', () => {
    const { span, setAttributes } = fakeSpan();

    setSpanAttributes(span, {
      'aegis.count': 3,
      'aegis.flag': true,
      'aegis.note': 'contact admin@example.com',
    });

    expect(setAttributes).toHaveBeenCalledWith({
      'aegis.count': 3,
      'aegis.flag': true,
      'aegis.note': 'contact [REDACTED:email]',
    });
  });

  it('drops values OpenTelemetry cannot record', () => {
    const { span, setAttributes } = fakeSpan();

    setSpanAttributes(span, {
      'aegis.missing': undefined,
      'aegis.null': null,
      'aegis.object': { nested: 'x' },
      'aegis.mixed': [1, 'a'],
      'aegis.kept': 'ok',
    });

    expect(setAttributes).toHaveBeenCalledWith({ 'aegis.kept': 'ok' });
  });

  it('redacts secrets inside string arrays', () => {
    const { span, setAttributes } = fakeSpan();

    setSpanAttributes(span, { 'aegis.recipients': ['a@example.com', 'ops'], 'aegis.ids': [1, 2] });

    expect(setAttributes).toHaveBeenCalledWith({
      'aegis.recipients': ['[REDACTED:email]', 'ops'],
      'aegis.ids': [1, 2],
    });
  });
});

describe('withSpan', () => {
  it('returns the callback result and rethrows its errors', async () => {
    await expect(withSpan('test.ok', { 'aegis.x': 1 }, async () => 42)).resolves.toBe(42);
    await expect(
      withSpan('test.fail', {}, async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
  });
});
