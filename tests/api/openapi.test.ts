/**
 * Enterprise M8: the API reference is generated from the router and cannot
 * drift from it. It holds only what the router states, and says so.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { resolveAuthSettings } from '../../src/api/auth.js';
import { NOT_DESCRIBED, buildOpenApi, renderOpenApi, routeFacts } from '../../src/api/openapi.js';
import { createRouter } from '../../src/api/routes.js';

const auth = resolveAuthSettings({ nodeEnv: 'test', jwtSecret: 'openapi-test-secret-that-is-at-least-32-chars', jwtAlgorithm: 'HS256', jwtPublicKeyFile: undefined, jwtIssuer: undefined, jwtAudience: undefined });
const router = createRouter(auth);
const version = (JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }).version;
const FILE = 'docs/api/openapi.json';

describe('the generated API reference', () => {
  it('the checked-in document is what the router generates; regenerate with: npm run api:reference', () => {
    expect(readFileSync(FILE, 'utf8')).toBe(renderOpenApi(router, version));
  });

  it('holds every route once, routes of mounted routers included, and nothing the router does not have', () => {
    const facts = routeFacts(router);
    expect(facts.length).toBeGreaterThan(100);
    expect(new Set(facts.map((f) => `${f.method} ${f.path}`)).size).toBe(facts.length);
    // One from the main router, one from the release router mounted inside it.
    expect(facts).toContainEqual({ method: 'GET', path: '/tenant/graph/workflows', needsToken: true, roles: ['operator', 'approver', 'assessor'] });
    expect(facts).toContainEqual({ method: 'GET', path: '/operations/:operationId/options', needsToken: true, roles: ['operator', 'approver', 'assessor'] });
    const doc = buildOpenApi(router, version) as { paths: Record<string, Record<string, { operationId: string }>> };
    const documented = Object.entries(doc.paths).flatMap(([path, methods]) => Object.keys(methods).map((m) => `${m.toUpperCase()} ${path.replace(/\{([^}]+)\}/g, ':$1')}`));
    expect(documented.sort()).toEqual(facts.map((f) => `${f.method} ${f.path}`).sort());
    const ids = Object.values(doc.paths).flatMap((methods) => Object.values(methods).map((o) => o.operationId));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('says a token is needed everywhere but the health check, and names the roles of every guarded route', () => {
    const facts = routeFacts(router);
    expect(facts.filter((f) => !f.needsToken).map((f) => `${f.method} ${f.path}`)).toEqual(['GET /health']);
    const doc = buildOpenApi(router, version) as { paths: Record<string, Record<string, { security: unknown[]; 'x-required-roles'?: string[]; parameters?: { name: string; in: string; required: boolean }[]; responses: Record<string, unknown> }>> };
    expect(doc.paths['/health']!['get']!.security).toEqual([]);
    const one = doc.paths['/workflows/{workflowId}/model-cost']!['get']!;
    expect(one).toMatchObject({ security: [{ bearer: [] }], 'x-required-roles': ['operator', 'approver', 'assessor'], parameters: [{ name: 'workflowId', in: 'path', required: true }] });
    expect(Object.keys(one.responses).sort()).toEqual(['401', '403', 'default']);
    for (const f of facts.filter((x) => x.needsToken)) {
      const op = doc.paths[f.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}')]![f.method.toLowerCase()]!;
      expect(op.security, `${f.method} ${f.path}`).toEqual([{ bearer: [] }]);
      expect(op['x-required-roles'] ?? null, `${f.method} ${f.path}`).toEqual(f.roles);
    }
  });

  it('is a well-formed OpenAPI 3 document that does not claim to describe bodies', () => {
    const doc = buildOpenApi(router, version) as { openapi: string; info: { description: string; version: string }; servers: { url: string }[]; components: { securitySchemes: Record<string, unknown> } };
    expect(doc.openapi).toBe('3.0.3');
    expect(doc.info.version).toBe(version);
    expect(doc.info.description).toContain(NOT_DESCRIBED);
    expect(doc.servers).toEqual([{ url: '/api/v1' }]);
    expect(doc.components.securitySchemes).toEqual({ bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } });
    const text = JSON.stringify(doc);
    expect(text).not.toMatch(/requestBody|"schema":\{"\$ref/);
    expect(text).not.toContain('openapi-test-secret');
  });
});
