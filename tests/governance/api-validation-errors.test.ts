/**
 * Governance API error handler: a request that fails schema validation gets
 * 400 with the validation issues in `details`. Guards the zod 4 upgrade,
 * where ZodError.errors no longer exists (details would silently be absent).
 */
import { describe, it, expect, afterAll } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createGovernanceRoutes } from '../../src/governance/api/routes';

let server: Server | undefined;

afterAll(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

describe('governance API validation errors', () => {
  it('returns 400 with the zod issues in details', async () => {
    const issued: unknown[] = [];
    const tokenService = { issueToken: async (b: unknown) => (issued.push(b), {}) };
    // Only the token service is reached before validation fails; the rest are unused.
    const unused = {} as never;
    const app = express();
    app.use(express.json());
    // The access check is tested in proxy-access.test.ts; here every caller is let through.
    app.use(createGovernanceRoutes(tokenService as never, unused, unused, unused, unused, unused, { operator: (_req, _res, next) => next() }));
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as AddressInfo).port;

    const res = await fetch(`http://127.0.0.1:${port}/tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'not-a-role' }),
    });
    const body = (await res.json()) as { error: string; details: Array<{ path: unknown[]; message: string }> };

    expect(res.status).toBe(400);
    expect(body.error).toBe('Validation error');
    expect(Array.isArray(body.details)).toBe(true);
    expect(body.details.length).toBeGreaterThan(0);
    expect(body.details.some((i) => i.path.includes('role'))).toBe(true);
    expect(issued).toHaveLength(0);
  });
});
