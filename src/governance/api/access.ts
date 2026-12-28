/**
 * Who may reach the governance proxy's routes (Enterprise M2).
 *
 * The proxy keeps its own state for every tenant in one process and has no tenant registry of its own,
 * so managing it is an installation duty: a bearer token verified the way the main application verifies
 * one, with the `admin` role, for a principal the installation names as an operator
 * (AEGIS_HOST_OPERATORS). A tenant's own administrator is not one. A route is open without that only if
 * it is in OPEN_ROUTES; a route added later is closed until it is put there.
 */

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { authenticate, principalOf, resolveAuthSettings, type AuthSettings } from '../../api/auth.js';
import type { Config } from '../../core/config.js';

export interface GovernanceAccess {
  /** Lets an installation operator through and answers 401 or 403 to anyone else. */
  operator: RequestHandler;
}

/**
 * Routes that do not need an operator. Each authenticates by what it is given, or gives nothing away:
 * health and readiness; the public keys; `/evaluate`, which checks the agent token in its Authorization
 * header; token validation and refresh, which act only on the token presented; and the Slack callback,
 * which is answered with a refusal.
 */
export const OPEN_ROUTES: ReadonlyArray<readonly [method: string, path: string]> = [
  ['GET', '/health'],
  ['GET', '/ready'],
  ['GET', '/.well-known/jwks.json'],
  ['POST', '/evaluate'],
  ['POST', '/tokens/validate'],
  ['POST', '/tokens/refresh'],
  ['POST', '/approvals/webhook/slack'],
];

export function isOpenRoute(method: string, path: string): boolean {
  return OPEN_ROUTES.some(([m, p]) => m === method && p === path);
}

/** The operator check: the main application's bearer verification, the admin role, and the operator list. */
export function operatorAccess(settings: AuthSettings, hostOperators: () => readonly string[]): RequestHandler {
  const verify = authenticate(settings);
  return (req: Request, res: Response, next: NextFunction): void => {
    verify(req, res, (error?: unknown) => {
      if (error) { next(error); return; }
      const principal = principalOf(res);
      if (!principal.roles.includes('admin') || !hostOperators().includes(principal.sub)) {
        res.status(403).json({ error: 'Forbidden', reason: 'Only an installation operator with the admin role may manage the governance proxy' });
        return;
      }
      next();
    });
  };
}

/** The verified operator of a request that passed `operatorAccess`. */
export function operatorOf(res: Response): string {
  return principalOf(res).sub;
}

/**
 * How the proxy verifies an operator's token. It is the main application's verification (OIDC_*, or
 * JWT_*), but the proxy's own JWT_ALGORITHM, JWT_ISSUER and JWT_AUDIENCE describe the agent tokens it
 * issues, so each can be given separately for operators as OPERATOR_JWT_ALGORITHM, OPERATOR_JWT_SECRET,
 * OPERATOR_JWT_PUBLIC_KEY_FILE, OPERATOR_JWT_ISSUER and OPERATOR_JWT_AUDIENCE. Throws, so the proxy does
 * not start, when a shared secret would be the built-in development one.
 */
export function operatorAuthSettings(config: Config, env: NodeJS.ProcessEnv = process.env): AuthSettings {
  const set = (name: string): string | undefined => (env[name] !== undefined && env[name] !== '' ? env[name] : undefined);
  const algorithm = (set('OPERATOR_JWT_ALGORITHM') ?? config.jwtAlgorithm) as Config['jwtAlgorithm'];
  const secret = set('OPERATOR_JWT_SECRET') ?? set('JWT_SECRET');
  if (!config.oidcIssuerUrl && algorithm === 'HS256' && !secret) {
    throw new Error('The governance proxy needs a way to verify operators: set OPERATOR_JWT_SECRET (or JWT_SECRET), a public key, or OIDC_ISSUER_URL');
  }
  return resolveAuthSettings({
    ...config,
    jwtAlgorithm: algorithm,
    jwtSecret: secret ?? config.jwtSecret,
    jwtPublicKeyFile: set('OPERATOR_JWT_PUBLIC_KEY_FILE') ?? config.jwtPublicKeyFile,
    jwtIssuer: set('OPERATOR_JWT_ISSUER') ?? config.jwtIssuer,
    jwtAudience: set('OPERATOR_JWT_AUDIENCE') ?? config.jwtAudience,
  });
}
