/**
 * An API reference generated from the routes themselves (Enterprise M8).
 *
 * It holds only what the router states: each path and method, whether a
 * bearer token is needed, and the roles the route's guard names. Request and
 * response bodies are not in the router, so they are not described, and the
 * document says so. `tests/api/openapi.test.ts` fails when the checked-in
 * document (docs/api/openapi.json) and the router differ.
 */
import type { Router } from 'express';

interface Handle { requiredRoles?: readonly string[]; stack?: Layer[] }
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
}

/** Every route of the router, in the order registered, with routers mounted inside it. */
export function routeFacts(router: Router): RouteFact[] {
  const facts: RouteFact[] = [];
  let needsToken = false;
  const walk = (stack: Layer[]): void => {
    for (const layer of stack) {
      if (layer.route) {
        const guard = layer.route.stack.find((s) => Array.isArray(s.handle.requiredRoles));
        for (const method of Object.keys(layer.route.methods)) {
          facts.push({ method: method.toUpperCase(), path: layer.route.path, needsToken, roles: guard ? [...guard.handle.requiredRoles!] : null });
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

export const NOT_DESCRIBED = 'Request and response bodies are not described in this document yet. It is generated from the router and holds what the router states: the path, the method, whether a bearer token is needed and which roles may call.';

export function buildOpenApi(router: Router, version: string): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  const facts = [...routeFacts(router)].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  for (const fact of facts) {
    const parameters = [...fact.path.matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => ({ name: m[1]!, in: 'path', required: true, schema: { type: 'string' } }));
    const path = fact.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
    const responses: Record<string, { description: string }> = { default: { description: 'Not described yet.' } };
    if (fact.needsToken) responses['401'] = { description: 'No bearer token, or one that was not accepted.' };
    if (fact.roles) responses['403'] = { description: 'The token carries none of the roles this route names, or the caller is registered in no tenant.' };
    (paths[path] ??= {})[fact.method.toLowerCase()] = {
      operationId: `${fact.method.toLowerCase()}${path.replace(/[{}]/g, '').replace(/[^A-Za-z0-9]+/g, '_')}`.replace(/_$/, ''),
      tags: [path.split('/')[1] ?? 'root'],
      ...(parameters.length ? { parameters } : {}),
      security: fact.needsToken ? [{ bearer: [] }] : [],
      ...(fact.roles ? { 'x-required-roles': fact.roles } : {}),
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
