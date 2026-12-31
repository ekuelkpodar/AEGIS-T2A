/**
 * AEGIS-T2A API authentication and authorization (F9)
 *
 * Every API route except GET /health needs a bearer JWT. AEGIS only verifies
 * tokens; it never holds a production signing key.
 *
 * - production: RS256 or ES256, verified with the public key in
 *   JWT_PUBLIC_KEY_FILE, and JWT_ISSUER and JWT_AUDIENCE must be set. HS256 is
 *   refused, so a shared or default secret cannot be used.
 * - development/test: HS256 with JWT_SECRET is allowed, and `aegis token
 *   issue` mints tokens for local use.
 * - any environment: with OIDC_ISSUER_URL set, tokens are verified against
 *   the keys that OpenID Connect provider publishes (see oidc.ts), and the
 *   settings above are not used.
 *
 * Token claims: `sub` (the principal id) and `roles`, a list drawn from
 * operator, approver, assessor, policy_author and admin. Unknown roles are ignored. `admin`
 * passes every role check.
 */

import { readFileSync } from 'fs';
import { createPublicKey, type KeyObject } from 'crypto';
import jwt from 'jsonwebtoken';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Config } from '../core/config.js';
import { PrincipalIdSchema } from '../core/types.js';
import { componentLogger } from '../core/logger.js';
import { guardedFetch } from '../core/offline.js';
import { OidcConfigError, OidcVerifier } from './oidc.js';
import { getMetricsRegistry } from '../observability/metrics.js';

/**
 * Counts a request turned away at the door, by reason. The reasons are a fixed few, set here and where the
 * tenancy refusals are answered; nothing a caller sends becomes a label.
 */
export function countTurnedAway(reason: string): void {
  getMetricsRegistry().incLabelled('aegis_requests_turned_away_total', { reason });
}

const logger = componentLogger('auth');

export const ROLES = ['operator', 'approver', 'assessor', 'policy_author', 'admin'] as const;
export type Role = (typeof ROLES)[number];

export type JwtAlgorithm = 'HS256' | 'RS256' | 'ES256';

/** The development default in config.ts; never accepted in production. */
export const DEFAULT_DEV_JWT_SECRET = 'development-secret-change-in-production-minimum-32-chars';

export interface Principal {
  sub: string;
  roles: Role[];
}

export interface AuthSettings {
  /** `OIDC` when tokens are verified against an OpenID Connect provider's published keys. */
  algorithm: JwtAlgorithm | 'OIDC';
  /** HS256 secret, or the public key for RS256/ES256. */
  key: string | KeyObject;
  issuer: string;
  audience: string;
  /** Set when `algorithm` is `OIDC`; `key` is then unused. */
  oidc?: OidcVerifier;
}

export class AuthConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthConfigError';
  }
}

type AuthConfigInput = Pick<
  Config,
  'nodeEnv' | 'jwtSecret' | 'jwtAlgorithm' | 'jwtPublicKeyFile' | 'jwtIssuer' | 'jwtAudience'
> & Partial<Pick<Config, 'oidcIssuerUrl' | 'oidcJwksFile' | 'oidcRolesClaim' | 'oidcSubjectClaim'>>;

/**
 * Build the verification settings from config, refusing unsafe production
 * setups. Called at startup so a bad setup stops the app before it serves.
 */
export function resolveAuthSettings(config: AuthConfigInput): AuthSettings {
  const production = config.nodeEnv === 'production';

  if (config.oidcIssuerUrl) {
    try {
      const oidc = new OidcVerifier({
        issuer: config.oidcIssuerUrl, audience: config.jwtAudience ?? '', jwksFile: config.oidcJwksFile,
        rolesClaim: config.oidcRolesClaim, subjectClaim: config.oidcSubjectClaim, production, roles: ROLES,
        fetch: (url, init) => guardedFetch('OIDC sign-in')(url, init),
      });
      return { algorithm: 'OIDC', key: '', issuer: oidc.issuer, audience: oidc.audience, oidc };
    } catch (error) {
      if (error instanceof OidcConfigError) throw new AuthConfigError(error.message);
      throw error;
    }
  }
  if (config.oidcJwksFile) throw new AuthConfigError('OIDC_JWKS_FILE needs OIDC_ISSUER_URL: the issuer your provider puts in its tokens');

  if (config.jwtAlgorithm === 'HS256') {
    if (production) {
      throw new AuthConfigError(
        'Production refuses HS256 tokens: set JWT_ALGORITHM to RS256 or ES256 and JWT_PUBLIC_KEY_FILE to your identity provider\'s public key'
      );
    }
    return {
      algorithm: 'HS256',
      key: config.jwtSecret,
      issuer: config.jwtIssuer ?? 'aegis-t2a-dev',
      audience: config.jwtAudience ?? 'aegis-t2a-dev',
    };
  }

  if (!config.jwtPublicKeyFile) {
    throw new AuthConfigError(`JWT_ALGORITHM=${config.jwtAlgorithm} needs JWT_PUBLIC_KEY_FILE`);
  }
  if (production && (!config.jwtIssuer || !config.jwtAudience)) {
    throw new AuthConfigError('Production needs JWT_ISSUER and JWT_AUDIENCE');
  }

  let key: KeyObject;
  try {
    key = createPublicKey(readFileSync(config.jwtPublicKeyFile, 'utf8'));
  } catch (error) {
    throw new AuthConfigError(
      `Cannot load JWT_PUBLIC_KEY_FILE ${config.jwtPublicKeyFile}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const type = key.asymmetricKeyType;
  const curve = key.asymmetricKeyDetails?.namedCurve;
  if (config.jwtAlgorithm === 'RS256' && type !== 'rsa') {
    throw new AuthConfigError(`JWT_ALGORITHM=RS256 needs an RSA public key, got ${type}`);
  }
  if (config.jwtAlgorithm === 'ES256' && !(type === 'ec' && curve === 'prime256v1')) {
    throw new AuthConfigError(`JWT_ALGORITHM=ES256 needs a P-256 public key, got ${type} ${curve ?? ''}`.trim());
  }

  return {
    algorithm: config.jwtAlgorithm,
    key,
    issuer: config.jwtIssuer ?? 'aegis-t2a-dev',
    audience: config.jwtAudience ?? 'aegis-t2a-dev',
  };
}

/** Verify a token and return its principal, or throw with a client-safe reason. */
export function verifyToken(token: string, settings: AuthSettings): Principal {
  if (settings.algorithm === 'OIDC') throw new Error('Tokens are verified against the identity provider');
  const payload = jwt.verify(token, settings.key, {
    algorithms: [settings.algorithm],
    issuer: settings.issuer,
    audience: settings.audience,
  });
  if (typeof payload !== 'object' || payload === null) {
    throw new Error('Token payload is not an object');
  }
  const sub = PrincipalIdSchema.safeParse(payload.sub);
  if (!sub.success) {
    throw new Error('Token has no valid sub claim');
  }
  const claimed = (payload as { roles?: unknown }).roles;
  const roles = Array.isArray(claimed)
    ? ROLES.filter((role) => claimed.includes(role))
    : [];
  return { sub: sub.data, roles };
}

/** The authenticated principal of a request (set by `authenticate`). */
export function principalOf(res: Response): Principal {
  const principal = res.locals['principal'] as Principal | undefined;
  if (!principal) {
    throw new Error('Route reached without authentication');
  }
  return principal;
}

function unauthorized(res: Response, reason: string): void {
  res.setHeader('WWW-Authenticate', 'Bearer realm="aegis-t2a"');
  res.status(401).json({ error: 'Unauthorized', reason });
}

/** Require a valid bearer token; puts the principal in res.locals. */
export function authenticate(settings: AuthSettings): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const header = req.headers.authorization;
    const match = header ? /^Bearer\s+(\S+)$/i.exec(header) : null;
    if (!match) {
      countTurnedAway('missing_token');
      unauthorized(res, 'Missing bearer token');
      return;
    }
    const reject = (error: unknown): void => {
      const reason = error instanceof Error ? error.message : 'Invalid token';
      countTurnedAway('invalid_token');
      logger.warn({ path: req.path, reason }, 'Rejected bearer token');
      unauthorized(res, reason);
    };
    if (settings.oidc) {
      settings.oidc.verify(match[1]!).then((who) => {
        res.locals['principal'] = { sub: who.sub, roles: who.roles as Role[] } satisfies Principal;
        next();
      }, reject);
      return;
    }
    try {
      res.locals['principal'] = verifyToken(match[1]!, settings);
      next();
    } catch (error) {
      reject(error);
    }
  };
}

/** Allow principals holding any of `roles`; admin is always allowed. */
export function requireRole(...roles: Role[]): RequestHandler & { requiredRoles: readonly Role[] } {
  const guard = (req: Request, res: Response, next: NextFunction): void => {
    const principal = principalOf(res);
    if (principal.roles.includes('admin') || roles.some((role) => principal.roles.includes(role))) {
      next();
      return;
    }
    countTurnedAway('role_not_in_token');
    logger.warn({ path: req.path, sub: principal.sub, roles: principal.roles, need: roles }, 'Forbidden');
    res.status(403).json({ error: 'Forbidden', requiredRoles: [...roles, 'admin'] });
  };
  // Exposed so tests can check every route's guard against the role matrix.
  return Object.assign(guard, { requiredRoles: roles });
}

/** Mint a development token (HS256 only; refused in production). */
export function issueDevToken(
  settings: AuthSettings,
  nodeEnv: Config['nodeEnv'],
  claims: { sub: string; roles: Role[]; ttl?: string }
): string {
  if (nodeEnv === 'production' || settings.algorithm !== 'HS256') {
    throw new AuthConfigError('Development tokens are only issued with HS256 outside production');
  }
  return jwt.sign({ roles: claims.roles }, settings.key as string, {
    algorithm: 'HS256',
    subject: claims.sub,
    issuer: settings.issuer,
    audience: settings.audience,
    expiresIn: (claims.ttl ?? '1h') as jwt.SignOptions['expiresIn'],
  });
}
