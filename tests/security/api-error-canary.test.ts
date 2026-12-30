/**
 * Enterprise M5: redaction across "errors", verified with synthetic canary
 * strings. Whatever kind of error a route ends with, the HTTP answer does
 * not carry a secret that was in the error's text.
 */
import { describe, expect, it } from 'vitest';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { ApiError, errorHandler } from '../../src/api/server.js';
import { TenancyError } from '../../src/api/tenancy.js';

const CANARY = 'CANARY-api-3e7c41';
const SECRETS = [`password=${CANARY}`, `Authorization: Bearer ${CANARY}xxxx`, `token: ${CANARY}`];

/** The answer the handler gives for an error: status and body. */
const answer = (error: Error): { status: number; body: Record<string, unknown> } => {
  const out = { status: 0, body: {} as Record<string, unknown> };
  const res = { status(code: number) { out.status = code; return this; }, json(body: Record<string, unknown>) { out.body = body; return this; } };
  errorHandler(error, { headers: { 'x-request-id': 'req-1' } } as unknown as Request, res as unknown as Response, () => undefined);
  return out;
};
const zodError = (): Error => {
  const parsed = z.object({ level: z.enum(['low', 'high']) }).strict().safeParse({ level: SECRETS[0], [SECRETS[2]!]: 1 });
  if (parsed.success) throw new Error('expected a validation error');
  return parsed.error;
};

describe('a secret in an error\'s text does not reach the HTTP answer', () => {
  it.each([
    ['an error a route raised on purpose', () => new ApiError(502, `The upstream service answered: ${SECRETS.join(' ')}`, 'upstream_failed'), 502],
    ['a refusal of tenant scope', () => new TenancyError('forbidden', `Refused for ${SECRETS.join(' ')}`), 403],
    ['a validation error that quotes what was sent', zodError, 400],
    ['an unexpected error', () => new Error(`ECONNREFUSED ${SECRETS.join(' ')}`), 500],
  ] as [string, () => Error, number][])('%s', (_name, make, status) => {
    const got = answer(make());
    expect(got.status).toBe(status);
    expect(JSON.stringify(got.body).includes(CANARY)).toBe(false);
    expect(got.body['requestId']).toBe('req-1');
  });

  it('an unexpected error\'s text is not in the answer at all, and a deliberate one keeps the words around the secret', () => {
    expect(answer(new Error('anything at all')).body).toEqual({ error: 'Internal server error', requestId: 'req-1' });
    expect(answer(new ApiError(404, 'Plan not found', 'not_found')).body).toEqual({ error: 'Plan not found', code: 'not_found', requestId: 'req-1' });
    // A validation error says so in a code a program can read, beside the words it always had.
    expect(answer(zodError()).body).toMatchObject({ error: 'Validation error', code: 'validation_error', requestId: 'req-1' });
    expect(Object.keys(answer(zodError()).body).sort()).toEqual(['code', 'details', 'error', 'requestId']);
    expect(answer(new ApiError(502, `The upstream service answered: ${SECRETS[0]} and closed`, 'upstream_failed')).body['error']).toBe('The upstream service answered: [REDACTED] and closed');
  });
});
