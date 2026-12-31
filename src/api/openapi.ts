/**
 * An API reference generated from the routes themselves (Enterprise M8).
 *
 * It holds only what the router states: each path and method, whether a
 * bearer token is needed, the roles the route's guard names and, where a
 * route carries the schema it validates with (`accepts`), its request body
 * and query. Everything else is not in the router, so it is not described,
 * and the document says so. `tests/api/openapi.test.ts` fails when the checked-in
 * document (docs/api/openapi.json) and the router differ.
 */
import type { RequestHandler, Router } from 'express';
import { z } from 'zod';

export interface RequestSchemas {
  body?: z.ZodType;
  query?: z.ZodType;
  /** One request body the route accepts, with synthetic values only. A test parses it with `body`. */
  example?: unknown;
  /** The route reads no body and no query: the path says everything. A test reads the handlers to hold it to that. */
  nothing?: true;
  /** Names a guard on the route refuses when it finds them in the query or the body; it reads them for nothing else. */
  refuses?: readonly string[];
}

/**
 * Put on a route to say what its answer looks like when it succeeds. It checks nothing itself: a test calls every
 * route that carries one and parses the real answer with this same schema (`tests/api/openapi-responses.test.ts`).
 * An answer that is not JSON names its media type, and its schema then describes the whole body as text.
 */
export function answers(schema: z.ZodType, statuses: readonly number[] = [200], mediaType: string = 'application/json'): RequestHandler & { responseSchema: z.ZodType; responseStatuses: readonly number[]; responseMediaType: string } {
  const pass: RequestHandler = (_req, _res, next) => next();
  return Object.assign(pass, { responseSchema: schema, responseStatuses: statuses, responseMediaType: mediaType });
}

/**
 * Put on a route to say which schema its handler validates the body or query with. It checks nothing itself:
 * the handler still parses, with this same schema object, and answers as before. It only lets the reference
 * be generated from the schema the code checks (`tests/api/release-routes.test.ts` holds the two together).
 */
export function accepts(schemas: RequestSchemas): RequestHandler & { requestSchemas: RequestSchemas } {
  const pass: RequestHandler = (_req, _res, next) => next();
  return Object.assign(pass, { requestSchemas: schemas });
}

/**
 * Put on a route that reads no body and no query, so that the reference can say so instead of saying nothing.
 * `refuses` names what a guard on the route refuses when it is sent (a guard that carries the same names as
 * `refusesOnly`); the route still uses none of it.
 */
export function readsNothing(refuses?: readonly string[]): RequestHandler & { requestSchemas: RequestSchemas } {
  return accepts({ nothing: true, ...(refuses ? { refuses } : {}) });
}

interface Handle { requiredRoles?: readonly string[]; requestSchemas?: RequestSchemas; responseSchema?: z.ZodType; responseStatuses?: readonly number[]; responseMediaType?: string; stack?: Layer[] }
interface Layer {
  name?: string;
  handle: Handle;
  route?: { path: string; methods: Record<string, boolean>; stack: { handle: Handle }[] };
}

export interface RouteFact {
  method: string;
  path: string;
  /** False for a route registered before the router's authentication step. */
  needsToken: boolean;
  /** The roles the route's guard names, or null when it has no role guard. An admin passes every guard. */
  roles: readonly string[] | null;
  /** The schemas the route says it validates with, when it says so. */
  schemas?: RequestSchemas;
  /** What the route says a successful answer looks like, when it says so. */
  response?: z.ZodType;
  /** The statuses that answer comes with; 200 unless the route says otherwise. */
  responseStatuses?: readonly number[];
  /** The media type of that answer; JSON unless the route says otherwise. */
  responseMediaType?: string;
}

/** Every route of the router, in the order registered, with routers mounted inside it. */
export function routeFacts(router: Router): RouteFact[] {
  const facts: RouteFact[] = [];
  let needsToken = false;
  const walk = (stack: Layer[]): void => {
    for (const layer of stack) {
      if (layer.route) {
        const guard = layer.route.stack.find((s) => Array.isArray(s.handle.requiredRoles));
        const schemas = layer.route.stack.find((s) => s.handle.requestSchemas)?.handle.requestSchemas;
        const answering = layer.route.stack.find((s) => s.handle.responseSchema)?.handle;
        const response = answering?.responseSchema;
        for (const method of Object.keys(layer.route.methods)) {
          facts.push({ method: method.toUpperCase(), path: layer.route.path, needsToken, roles: guard ? [...guard.handle.requiredRoles!] : null, ...(schemas ? { schemas } : {}), ...(response ? { response, responseStatuses: answering!.responseStatuses ?? [200], responseMediaType: answering!.responseMediaType ?? 'application/json' } : {}) });
        }
      } else if (Array.isArray(layer.handle.stack)) {
        walk(layer.handle.stack); // a router mounted with use()
      } else {
        needsToken = true; // the first plain middleware of the API router is its authentication step
      }
    }
  };
  walk((router as unknown as { stack: Layer[] }).stack);
  return facts;
}

export const NOT_DESCRIBED = 'This document is generated from the router and holds what the router states: the path, the method, whether a bearer token is needed, which roles may call and, for the routes that carry their own schema, the request body and query. An answer is described only for a route that shows a 200 response; every other answer is not described yet. A route with no request body or query shown, and no x-request, may still take one.';

const jsonSchema = (schema: z.ZodType): Record<string, unknown> => z.toJSONSchema(schema, { target: 'openapi-3.0', io: 'input' }) as Record<string, unknown>;

/**
 * What a 400 answers. The routes do not share one body: every one says `error`, and some add a `code`, the
 * `details` of what did not fit (a list, or one sentence), the `requestId`, or `success: false`.
 */
export const BadRequestAnswerSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
  details: z.union([z.array(z.unknown()), z.string()]).optional(),
  requestId: z.string().optional(),
  success: z.literal(false).optional(),
}).passthrough();
/** What a 401 answers, on every route that needs a token: it comes from the one step that reads the token. */
export const UnauthorizedAnswerSchema = z.object({ error: z.literal('Unauthorized'), reason: z.string() }).strict();
/** A 403 for a token that carries none of the roles the route names. `requiredRoles` is the route's roles and then `admin`. */
export const RoleRefusalSchema = z.object({ error: z.literal('Forbidden'), requiredRoles: z.array(z.string()) }).strict();
/** A 403 from the tenancy check: who the caller is, or which tenant they belong to, does not allow it. */
export const TenancyRefusalSchema = z.object({
  error: z.string(),
  code: z.enum(['unknown_principal', 'forbidden', 'tenant_mismatch', 'role_missing', 'installation_operator_required']),
  requestId: z.string(),
}).strict();
/** What a 403 answers: one of the two above, or a route's own refusal, which says at least `error`. */
export const ForbiddenAnswerSchema = z.union([RoleRefusalSchema, TenancyRefusalSchema, z.object({ error: z.string() }).passthrough()]);

export function buildOpenApi(router: Router, version: string): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  const facts = [...routeFacts(router)].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  for (const fact of facts) {
    const path = fact.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
    const responses: Record<string, { description: string; content?: unknown }> = { default: { description: fact.response ? 'Any other answer: not described yet.' : 'Not described yet.' } };
    for (const status of fact.response ? fact.responseStatuses ?? [200] : []) {
      responses[String(status)] = { description: 'The answer when the request succeeds.', content: { [fact.responseMediaType ?? 'application/json']: { schema: jsonSchema(fact.response!) } } };
    }
    const parameters: Record<string, unknown>[] = [...fact.path.matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => ({ name: m[1]!, in: 'path', required: true, schema: { type: 'string' } }));
    if (fact.schemas?.query) {
      const q = jsonSchema(fact.schemas.query) as { properties?: Record<string, unknown>; required?: string[] };
      for (const [name, schema] of Object.entries(q.properties ?? {})) parameters.push({ name, in: 'query', required: (q.required ?? []).includes(name), schema });
    }
    if (fact.schemas && !fact.schemas.nothing) responses['400'] = { description: 'The request does not fit the schema shown.' };
    if (fact.schemas?.refuses) {
      const refused = `Refused when the query or the body names: ${fact.schemas.refuses.join(', ')}.`;
      responses['400'] = { description: responses['400'] ? `${responses['400'].description} ${refused}` : refused };
    }
    if (responses['400']) responses['400'].content = { 'application/json': { schema: jsonSchema(BadRequestAnswerSchema) } };
    if (fact.needsToken) responses['401'] = { description: 'No bearer token, or one that was not accepted.', content: { 'application/json': { schema: jsonSchema(UnauthorizedAnswerSchema) } } };
    if (fact.roles) responses['403'] = { description: 'The token carries none of the roles this route names, or the caller is registered in no tenant, or the route itself refuses.', content: { 'application/json': { schema: jsonSchema(ForbiddenAnswerSchema) } } };
    (paths[path] ??= {})[fact.method.toLowerCase()] = {
      operationId: `${fact.method.toLowerCase()}${path.replace(/[{}]/g, '').replace(/[^A-Za-z0-9]+/g, '_')}`.replace(/_$/, ''),
      tags: [path.split('/')[1] ?? 'root'],
      ...(parameters.length ? { parameters } : {}),
      ...(fact.schemas?.body ? { requestBody: { required: true, content: { 'application/json': { schema: jsonSchema(fact.schemas.body), ...(fact.schemas.example !== undefined ? { example: fact.schemas.example } : {}) } } } } : {}),
      security: fact.needsToken ? [{ bearer: [] }] : [],
      ...(fact.roles ? { 'x-required-roles': fact.roles } : {}),
      ...(fact.schemas?.nothing ? { 'x-request': 'none' } : {}),
      ...(fact.schemas?.refuses ? { 'x-refuses': [...fact.schemas.refuses] } : {}),
      responses,
    };
  }
  return {
    openapi: '3.0.3',
    info: {
      title: 'AEGIS-T2A API', version,
      description: `${NOT_DESCRIBED} A route's roles are in x-required-roles; a token with the admin role passes every role guard. Tenant, identity and permissions are taken from the token and the server's registry, never from a request body or query.`,
    },
    servers: [{ url: '/api/v1' }],
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    paths,
  };
}

/** The document as it is checked in: two-space JSON with a final newline. */
export function renderOpenApi(router: Router, version: string): string {
  return `${JSON.stringify(buildOpenApi(router, version), null, 2)}\n`;
}
