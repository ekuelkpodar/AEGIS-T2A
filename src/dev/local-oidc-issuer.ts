/**
 * A local OpenID Connect issuer for tests and demonstrations.
 *
 * It listens on loopback only, publishes a discovery document and a key set,
 * and signs tokens with a key it generates in memory at start; nothing is
 * written to disk. It is not an identity provider: it signs whatever claims
 * it is asked to, so it refuses to start in production, and AEGIS in
 * production refuses its http address.
 */
import { generateKeyPairSync, randomUUID, type KeyObject } from 'crypto';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import jwt from 'jsonwebtoken';

export interface LocalIssuer {
  issuer: string;
  /** Sign a token. `audience` is whatever AEGIS has as JWT_AUDIENCE. */
  issue(claims: { sub: string; roles?: string[]; audience: string; ttlSeconds?: number; extra?: Record<string, unknown> }): string;
  /** Start signing with a new key. The old key stays published unless `retireOld`. */
  rotate(options?: { retireOld?: boolean }): string;
  /** How many times the key set has been fetched. */
  keySetRequests(): number;
  close(): Promise<void>;
}

interface SigningKey { kid: string; privateKey: KeyObject; jwk: Record<string, unknown> }

function newKey(): SigningKey {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const kid = `local-${randomUUID()}`;
  return { kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'ES256' } };
}

export async function startLocalIssuer(options: { port?: number } = {}): Promise<LocalIssuer> {
  if (process.env['NODE_ENV'] === 'production') throw new Error('The local OIDC issuer does not run in production');
  let current = newKey();
  let published = [current];
  let requests = 0;
  let issuer = '';
  const server: Server = createServer((req, res) => {
    const send = (body: unknown) => {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && req.url === '/.well-known/openid-configuration') {
      send({ issuer, jwks_uri: `${issuer}/jwks`, id_token_signing_alg_values_supported: ['ES256'] });
    } else if (req.method === 'GET' && req.url === '/jwks') {
      requests += 1;
      send({ keys: published.map((k) => k.jwk) });
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', resolve);
  });
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    issuer,
    issue: ({ sub, roles = [], audience, ttlSeconds = 3600, extra = {} }) =>
      jwt.sign({ roles, ...extra }, current.privateKey, { algorithm: 'ES256', keyid: current.kid, subject: sub, issuer, audience, expiresIn: ttlSeconds }),
    rotate: ({ retireOld = false } = {}) => {
      current = newKey();
      published = retireOld ? [current] : [...published, current];
      return current.kid;
    },
    keySetRequests: () => requests,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
  };
}
