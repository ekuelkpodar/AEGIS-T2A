/**
 * Enterprise M8: the API reference is generated from the router and cannot
 * drift from it. It holds only what the router states, and says so.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { resolveAuthSettings } from '../../src/api/auth.js';
import { NOT_DESCRIBED, buildOpenApi, renderOpenApi, routeFacts } from '../../src/api/openapi.js';
import { createRouter } from '../../src/api/routes.js';
import { ReleaseRequestSchema } from '../../src/release/types.js';
import { ChangeSchema } from '../../src/release/tenant-policy.js';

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
    expect(facts).toContainEqual(expect.objectContaining({ method: 'GET', path: '/workflows/:workflowId/model-cost', needsToken: true, roles: ['operator', 'approver', 'assessor'], schemas: { nothing: true } }));
    // This one also says what it answers, so the fact carries that schema too.
    expect(facts).toContainEqual(expect.objectContaining({ method: 'GET', path: '/operations/:operationId/options', needsToken: true, roles: ['operator', 'approver', 'assessor'], schemas: { nothing: true } }));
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
    expect(Object.keys(one.responses).sort()).toEqual(['200', '401', '403', 'default']);
    for (const f of facts.filter((x) => x.needsToken)) {
      const op = doc.paths[f.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}')]![f.method.toLowerCase()]!;
      expect(op.security, `${f.method} ${f.path}`).toEqual([{ bearer: [] }]);
      expect(op['x-required-roles'] ?? null, `${f.method} ${f.path}`).toEqual(f.roles);
    }
  });

  it('a route that says it reads nothing has no handler that reads a body or a query, and the reference says so', () => {
    const router = createRouter(auth);
    const nothing = routeFacts(router).filter((f) => f.schemas?.nothing).map((f) => `${f.method} ${f.path}`);
    expect(nothing).toHaveLength(63);
    expect(nothing.filter((r) => !r.startsWith('GET ') && !r.startsWith('DELETE ')).sort()).toEqual(['POST /intents/:intentId/plan', 'POST /plans/:planId/simulate', 'POST /plans/:planId/execute', 'POST /workflows/:workflowId/resume',
      'POST /workflows/:workflowId/cancel', 'POST /audit/holds/:holdId/release', 'POST /build/:buildId/stop', 'POST /tenant/policy/changes/:changeId/approve', 'POST /tenant/proposals/:proposalId/confirm'].sort());
    // Every function on the route as it runs, but the role guard (which reads the token) and the marker itself.
    // A handler made by a wrapper keeps the function it wraps as `inner`, and that is what is read. None of them
    // names the body or the query, and none hands the whole request to something else: `req` appears once, as
    // the parameter, and otherwise only as `req.params` or `req.headers`.
    type Fn = ((...args: unknown[]) => unknown) & { inner?: (...args: unknown[]) => unknown; requiredRoles?: unknown; requestSchemas?: { refuses?: readonly string[] }; refusesOnly?: readonly string[] };
    interface Layer { route?: { path: string; methods: Record<string, boolean>; stack: { handle: Fn }[] }; handle?: { stack?: Layer[] } }
    // Routes of a router mounted inside this one are found too.
    const layers = (list: Layer[]): Layer[] => list.flatMap((layer) => (layer.route ? [layer] : layers(layer.handle?.stack ?? [])));
    const problems: string[] = [];
    const refusing: string[] = [];
    let routes = 0;
    let read = 0;
    for (const layer of layers((router as unknown as { stack: Layer[] }).stack)) {
      for (const method of Object.keys(layer.route!.methods)) {
        const name = `${method.toUpperCase()} ${layer.route!.path}`;
        // A guard that only refuses certain names says which, and the route's mark must say the same, on any route.
        const refusedByGuards = layer.route!.stack.flatMap((part) => part.handle.refusesOnly ?? []);
        const declared = layer.route!.stack.flatMap((part) => part.handle.requestSchemas?.refuses ?? []);
        expect([name, declared], name).toEqual([name, refusedByGuards]);
        if (refusedByGuards.length) refusing.push(name);
        if (!nothing.includes(name)) continue;
        routes += 1;
        const own = layer.route!.stack.filter((part) => !part.handle.requiredRoles && !part.handle.requestSchemas && !part.handle.refusesOnly);
        expect(own.length, name).toBeGreaterThan(0);
        for (const part of own) {
          const source = (part.handle.inner ?? part.handle).toString();
          read += 1;
          if (source.includes('fn(req')) problems.push(`${name}: a wrapper that does not show what it wraps`);
          if (/\.(body|query)\b/.test(source)) problems.push(`${name}: names the body or the query`);
          if ([...source.matchAll(/\breq\b(?!\.(params|headers)\b)/g)].length > 1) problems.push(`${name}: hands the request to something else`);
        }
      }
    }
    expect(problems).toEqual([]);
    expect(refusing).toEqual(['GET /settings/ollama/models', 'GET /settings/ollama/discover', 'GET /settings/ollama/models/:modelName', 'POST /settings/ollama/pull', 'DELETE /settings/ollama/models/:modelName']);
    expect([routes, read >= routes]).toEqual([nothing.length, true]);
    const doc = buildOpenApi(router, '0.0.0-test') as { paths: Record<string, Record<string, { 'x-request'?: string; requestBody?: unknown; parameters?: { in: string }[]; responses: Record<string, unknown> }>> };
    const op = doc.paths['/workflows/{workflowId}/cancel']!['post']!;
    expect([op['x-request'], op.requestBody, '400' in op.responses]).toEqual(['none', undefined, false]);
    // No operation is both: one that reads nothing shows no body and no query parameter.
    for (const ops of Object.values(doc.paths)) {
      for (const o of Object.values(ops)) if (o['x-request'] === 'none') expect([o.requestBody, (o.parameters ?? []).filter((p) => p.in === 'query')]).toEqual([undefined, []]);
    }
    // A route that says nothing about its request still shows nothing, which proves nothing.
    expect(doc.paths['/audit/events']!['get']!['x-request']).toBeUndefined();
    const ollama = doc.paths['/settings/ollama/models']!['get']! as unknown as { 'x-request': string; 'x-refuses': string[]; responses: Record<string, { description: string }> };
    expect([ollama['x-request'], ollama['x-refuses'], ollama.responses['400']!.description]).toEqual(['none', ['url'], 'Refused when the query or the body names: url.']);
    // A route that has a body and a refusing guard says both.
    expect((doc.paths['/settings/ollama/pull']!['post']! as unknown as typeof ollama).responses['400']!.description).toBe('The request does not fit the schema shown. Refused when the query or the body names: url.');
    expect(doc.paths['/settings/models']!['get']!['x-request']).toBeUndefined();
  });

  it('a route that names the schema it validates with has its body and query generated from that schema', () => {
    const doc = buildOpenApi(router, version) as { paths: Record<string, Record<string, { requestBody?: { required: boolean; content: { 'application/json': { schema: { required?: string[]; additionalProperties?: boolean; properties: Record<string, { pattern?: string; enum?: string[] }> } } } }; parameters?: { name: string; in: string; required: boolean; schema: Record<string, unknown> }[]; responses: Record<string, unknown> }>> };
    const release = doc.paths['/operations/releases']!['post']!;
    const schema = release.requestBody!.content['application/json'].schema;
    // Straight from ReleaseRequestSchema: what is required, that nothing else is taken, and a pattern.
    expect(schema.required).toEqual(['service', 'environment', 'artifact', 'agentId', 'idempotencyKey']);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties['environment']!.enum).toEqual(['development', 'staging', 'production']);
    expect(ReleaseRequestSchema.safeParse({ service: 'billing-api', environment: 'staging', artifact: { version: '1', digest: `sha256:${'a'.repeat(64)}` }, agentId: 'a', idempotencyKey: 'key-12345678' }).success).toBe(true);
    expect(Object.keys(release.responses)).toContain('400');
    expect(doc.paths['/operations']!['get']!.parameters).toEqual([
      { name: 'state', in: 'query', required: false, schema: { type: 'string' } },
      { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 200 } },
    ]);
    expect(doc.paths['/operations/{operationId}/decision']!['post']!.requestBody!.content['application/json'].schema.required).toEqual(['decision', 'planDigest']);
    expect(doc.paths['/operations/{operationId}/execute']!['post']!.requestBody!.content['application/json'].schema).toEqual({ type: 'object', properties: {}, additionalProperties: false });
    // A route that names no schema shows none, and the document says that proves nothing.
    expect(doc.paths['/intents/{intentId}/plan']!['post']!.requestBody).toBeUndefined();
    const named = routeFacts(router).filter((f) => f.schemas);
    expect(named.filter((f) => f.schemas!.body)).toHaveLength(32);
    expect(named.filter((f) => f.schemas!.query).map((f) => `${f.method} ${f.path}`)).toEqual(['GET /operations', 'GET /operations/outcomes/cost', 'GET /tenant/model-calls', 'GET /audit/verify', 'GET /integrations/search', 'GET /compliance/controls', 'GET /compliance/gaps', 'GET /tenant/graph/ownership', 'GET /tenant/graph/workflows', 'GET /tenant/graph/observations', 'GET /tenant/graph/governance', 'GET /tenant/graph/services/:service/reach', 'GET /tenant/compliance/evidence', 'GET /compliance/ropa', 'GET /settings/models']);
    expect(doc.paths['/tenant/model-calls']!['get']!.parameters!.find((p) => p.name === 'maxCalls')).toEqual({ name: 'maxCalls', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 500 } });
    // A rule a schema states outside its shape is not in the document: the policy change needs at least one change.
    const change = doc.paths['/tenant/policy/changes']!['post']!.requestBody!.content['application/json'].schema;
    expect(change.required).toEqual(['reason']);
    expect(ChangeSchema.safeParse({ reason: 'nothing to change' }).success).toBe(false);
    // The credential an agent is issued is in no request schema; only how long it lasts can be asked for.
    expect(Object.keys(doc.paths['/tenant/agents/{agentId}/credentials']!['post']!.requestBody!.content['application/json'].schema.properties)).toEqual(['ttlMinutes']);
  });

  it('every example in the reference fits the schema of its own route, and holds no credential', () => {
    const withExample = routeFacts(router).filter((f) => f.schemas?.example !== undefined);
    expect(withExample.map((f) => `${f.method} ${f.path}`).sort()).toEqual([
      'POST /delegations', 'POST /delegations/:grantId/revoke', 'POST /operations/:operationId/decision', 'POST /operations/:operationId/execute',
      'POST /operations/:operationId/reconcile', 'POST /operations/releases',
      'POST /tenant/agents/:agentId/activate', 'POST /tenant/agents/:agentId/approve', 'POST /tenant/agents/:agentId/credentials',
      'POST /tenant/agents/:agentId/credentials/:credentialId/revoke', 'POST /tenant/policy/changes', 'POST /tenant/policy/changes/:changeId/reject',
      'POST /tenant/principals/:principalId/reactivate', 'POST /tenant/principals/:principalId/retire', 'POST /tenant/principals/:principalId/suspend',
      'POST /tenant/proposals/:proposalId/reject', 'POST /tenant/users', 'POST /workflows/:workflowId/approve', 'POST /workflows/:workflowId/resolve-step',
      'PUT /tenant/agents', 'PUT /tenant/principals/:principalId/roles', 'PUT /tenant/targets',
    ]);
    // The bodies that still show no example, by name, so that a new one cannot be added without one unnoticed.
    expect(routeFacts(router).filter((f) => f.schemas?.body && f.schemas.example === undefined).map((f) => `${f.method} ${f.path}`).sort()).toEqual([
      'POST /audit/checkpoint/check', 'POST /audit/holds', 'POST /build', 'POST /channels/test', 'POST /cloud/test', 'POST /compliance/ropa',
      'POST /feature-flags', 'POST /intents', 'POST /settings/ollama/pull', 'POST /settings/test-llm',
    ]);
    for (const f of withExample) {
      const parsed = f.schemas!.body!.safeParse(f.schemas!.example);
      expect(parsed.success, `${f.method} ${f.path}: ${parsed.success ? '' : JSON.stringify(parsed.error.issues)}`).toBe(true);
      expect(JSON.stringify(f.schemas!.example)).not.toMatch(/credential|secret|token|password|Bearer|tenantId/i);
    }
    const doc = buildOpenApi(router, version) as { paths: Record<string, Record<string, { requestBody?: { content: { 'application/json': { example?: Record<string, unknown> } } } }>> };
    expect(doc.paths['/operations/releases']!['post']!.requestBody!.content['application/json'].example).toMatchObject({ service: 'billing-api', environment: 'staging', agentId: 'release-agent' });
    // A route that takes an empty object says so, and a route with a schema and no example shows none.
    expect(doc.paths['/operations/{operationId}/execute']!['post']!.requestBody!.content['application/json'].example).toEqual({});
    expect(doc.paths['/intents']!['post']!.requestBody!.content['application/json'].example).toBeUndefined();
  });

  it('is a well-formed OpenAPI 3 document that claims no answer it does not show', () => {
    const doc = buildOpenApi(router, version) as { openapi: string; info: { description: string; version: string }; servers: { url: string }[]; components: { securitySchemes: Record<string, unknown> } };
    expect(doc.openapi).toBe('3.0.3');
    expect(doc.info.version).toBe(version);
    expect(doc.info.description).toContain(NOT_DESCRIBED);
    expect(doc.servers).toEqual([{ url: '/api/v1' }]);
    expect(doc.components.securitySchemes).toEqual({ bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } });
    const text = JSON.stringify(doc);
    expect(text).not.toMatch(/"schema":\{"\$ref/);
    expect(doc.info.description).toContain('An answer is described only for a route that shows a 200 response; every other answer is not described yet.');
    expect(text).not.toContain('openapi-test-secret');
  });
});
