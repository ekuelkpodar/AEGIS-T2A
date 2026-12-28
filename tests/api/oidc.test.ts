/**
 * Enterprise M2: sign-in through an OpenID Connect provider, against the
 * local test issuer. The provider's published keys decide who signed a
 * token; nothing in the token can choose its own key or algorithm.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { generateKeyPairSync } from 'crypto';
import { createServer as createHttpServer, type Server } from 'http';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import express from 'express';
import jwt from 'jsonwebtoken';
import { AuthConfigError, ROLES, authenticate, principalOf, requireRole, resolveAuthSettings } from '../../src/api/auth.js';
import { OidcVerifier } from '../../src/api/oidc.js';
import { startLocalIssuer, type LocalIssuer } from '../../src/dev/local-oidc-issuer.js';

const AUD = 'aegis-test';
const SECRET = 'test-secret-that-is-at-least-32-characters-long';
let idp: LocalIssuer;
let clock: number;
let dir: string;

beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'aegis-oidc-')); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
beforeEach(async () => { idp = await startLocalIssuer(); clock = Date.now(); });
afterEach(async () => { await idp.close(); });

const verifier = (overrides: Partial<ConstructorParameters<typeof OidcVerifier>[0]> = {}) =>
  new OidcVerifier({ issuer: idp.issuer, audience: AUD, production: false, roles: ROLES, now: () => clock, ...overrides });
const reason = async (p: Promise<unknown>): Promise<string> => p.then(() => 'accepted', (e: Error) => e.message);
const token = (extra: Partial<Parameters<LocalIssuer['issue']>[0]> = {}) => idp.issue({ sub: 'alice', roles: ['operator'], audience: AUD, ...extra });

describe('verifying a provider token', () => {
  it('accepts a token the provider signed and reads who it names and their roles', async () => {
    const v = verifier();
    expect(await v.verify(token({ roles: ['operator', 'superuser', 'approver'] }))).toEqual({ sub: 'alice', roles: ['operator', 'approver'] });
    expect(await v.verify(token({ roles: undefined }))).toEqual({ sub: 'alice', roles: [] });
    await v.verify(token());
    expect(idp.keySetRequests()).toBe(1); // keys are fetched once, then remembered
  });

  it('refuses a token for another audience, from another issuer, expired, or without an expiry', async () => {
    const v = verifier();
    expect(await reason(v.verify(token({ audience: 'another-service' })))).toMatch(/audience/);
    expect(await reason(v.verify(token({ ttlSeconds: -120 })))).toMatch(/expired/);
    const other = await startLocalIssuer();
    try {
      // Signed by a different provider, even one that claims our issuer's name inside the token.
      expect(await reason(v.verify(other.issue({ sub: 'alice', audience: AUD })))).toMatch(/does not publish/);
    } finally { await other.close(); }
    expect(await reason(v.verify('not-a-token'))).toMatch(/not a signed JWT/);
    expect(await reason(v.verify(token({ sub: 'bad\nid' })))).toMatch(/no valid sub/);
  });

  it('the key decides the algorithm: forged, unsigned and shared-secret tokens are refused', async () => {
    const v = verifier();
    const good = token();
    const kid = (jwt.decode(good, { complete: true })!.header.kid)!;
    const claims = { sub: 'alice', roles: ['admin'], iss: idp.issuer, aud: AUD, exp: Math.floor(Date.now() / 1000) + 600 };
    // A token signed with a secret, naming the provider's key id.
    expect(await reason(v.verify(jwt.sign(claims, SECRET, { algorithm: 'HS256', keyid: kid })))).toMatch(/algorithm is not accepted/);
    // An unsigned token.
    const none = `${Buffer.from(JSON.stringify({ alg: 'none', kid })).toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.`;
    expect(await reason(v.verify(none))).not.toBe('accepted');
    // The attacker's own key, under the provider's key id, or under a key id of their own.
    const mine = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
    expect(await reason(v.verify(jwt.sign(claims, mine, { algorithm: 'ES256', keyid: kid })))).toMatch(/invalid signature/);
    expect(await reason(v.verify(jwt.sign(claims, mine, { algorithm: 'ES256', keyid: 'mine' })))).toMatch(/does not publish/);
    expect(await reason(v.verify(jwt.sign(claims, mine, { algorithm: 'ES256' })))).toMatch(/no key id/);
    // An RSA-signed token naming an EC key.
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    expect(await reason(v.verify(jwt.sign(claims, rsa, { algorithm: 'RS256', keyid: kid })))).toMatch(/does not match its key/);
    // A token that carries its own key in the header is not trusted either.
    const jwk = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const selfKeyed = jwt.sign(claims, jwk.privateKey, { algorithm: 'ES256', keyid: 'self', header: { alg: 'ES256', jwk: jwk.publicKey.export({ format: 'jwk' }) } as jwt.JwtHeader });
    expect(await reason(v.verify(selfKeyed))).toMatch(/does not publish/);
    expect(await v.verify(good)).toMatchObject({ sub: 'alice' });
  });

  it('follows a key rotation, and stops accepting a retired key within the hour', async () => {
    const v = verifier();
    const old = token();
    await v.verify(old);
    idp.rotate({ retireOld: true });
    clock += 31_000; // refreshes are spaced at least 30 seconds apart
    expect(await v.verify(token())).toMatchObject({ sub: 'alice' }); // unknown key id: the key set is fetched again
    expect(await reason(v.verify(old))).toMatch(/does not publish/);
    expect(idp.keySetRequests()).toBe(2);
  });

  it('an unknown key id cannot make it hammer the provider', async () => {
    const v = verifier();
    await v.verify(token());
    const mine = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
    for (let i = 0; i < 20; i += 1) {
      await reason(v.verify(jwt.sign({ sub: 'alice', iss: idp.issuer, aud: AUD }, mine, { algorithm: 'ES256', keyid: `guess-${i}`, expiresIn: 60 })));
    }
    expect(idp.keySetRequests()).toBeLessThanOrEqual(2);
  });

  it('keeps working on the keys it has when the provider goes away, and refuses everyone when it has none', async () => {
    const v = verifier();
    const t = token();
    await v.verify(t);
    await idp.close();
    clock += 2 * 60 * 60 * 1000; // keys are stale and the provider is gone
    expect(await v.verify(t)).toMatchObject({ sub: 'alice' });
    expect(await reason(verifier().verify(t))).toMatch(/keys cannot be loaded/);
    idp = await startLocalIssuer(); // for afterEach
  });

  it('reads roles and the principal id from the claims it is told to', async () => {
    const v = verifier({ rolesClaim: 'realm_access.roles', subjectClaim: 'preferred_username' });
    const t = token({ sub: 'f3b1c2d4-not-used', roles: ['admin'], extra: { preferred_username: 'alice', realm_access: { roles: ['approver'] } } });
    expect(await v.verify(t)).toEqual({ sub: 'alice', roles: ['approver'] }); // the top-level roles claim is ignored
    expect(await reason(v.verify(token()))).toMatch(/no valid preferred_username/);
  });
});

describe('what it will fetch', () => {
  const serve = async (handler: (url: string, self: string) => unknown): Promise<{ url: string; server: Server }> => {
    let url = '';
    const server = createHttpServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(handler(req.url ?? '', url))); });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { url, server };
  };

  it('refuses a provider that describes itself as a different issuer, or sends keys from a plain-http host elsewhere', async () => {
    const liar = await serve(() => ({ issuer: 'https://login.example.com', jwks_uri: `${idp.issuer}/jwks` }));
    const elsewhere = await serve((_u, self) => ({ issuer: self, jwks_uri: 'http://keys.example.com/jwks' }));
    try {
      expect(await reason(verifier({ issuer: liar.url }).verify(token()))).toMatch(/different issuer/);
      expect(await reason(verifier({ issuer: elsewhere.url }).verify(token()))).toMatch(/must use https/);
    } finally {
      liar.server.close(); elsewhere.server.close();
    }
  });

  it('ignores private-key members, weak keys, encryption keys and keys without an id in a key set', async () => {
    const weak = generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ format: 'jwk' });
    const enc = { ...generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'jwk' }), kid: 'enc', use: 'enc' };
    const p384 = { ...generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).publicKey.export({ format: 'jwk' }), kid: 'p384' };
    const noKid = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'jwk' });
    const only = await serve((url, self) => url.endsWith('/jwks') ? { keys: [{ ...weak, kid: 'weak' }, enc, p384, noKid, 'junk'] } : { issuer: self, jwks_uri: `${self}/jwks` });
    try {
      expect(await reason(verifier({ issuer: only.url }).verify(token()))).toMatch(/no usable RS256 or ES256 signing key/);
    } finally { only.server.close(); }
  });

  it('goes through the fetch it is given (the host allowlist), and a refusal there refuses sign-in', async () => {
    const seen: string[] = [];
    const v = verifier({ fetch: async (url) => { seen.push(url); throw new Error('host is not in AEGIS_ALLOWED_HOSTS'); } });
    expect(await reason(v.verify(token()))).toMatch(/keys cannot be loaded: host is not in AEGIS_ALLOWED_HOSTS/);
    expect(seen).toEqual([`${idp.issuer}/.well-known/openid-configuration`]);
  });
});

describe('configuration', () => {
  const input = (overrides: Record<string, unknown> = {}) => ({
    nodeEnv: 'test' as const, jwtSecret: SECRET, jwtAlgorithm: 'HS256' as const, jwtPublicKeyFile: undefined, jwtIssuer: undefined,
    jwtAudience: AUD, oidcIssuerUrl: idp.issuer, ...overrides,
  });

  it('setting the issuer switches to provider sign-in, where development tokens are no longer accepted', async () => {
    const settings = resolveAuthSettings(input());
    expect(settings).toMatchObject({ algorithm: 'OIDC', issuer: idp.issuer, audience: AUD });
    expect(await settings.oidc!.warm()).toBe(1);
  });

  it('refuses unsafe or incomplete settings at startup', () => {
    expect(() => resolveAuthSettings(input({ jwtAudience: undefined }))).toThrow(/needs JWT_AUDIENCE/);
    expect(() => resolveAuthSettings(input({ nodeEnv: 'production' }))).toThrow(/must use https/); // the local issuer is http
    expect(() => resolveAuthSettings(input({ oidcIssuerUrl: 'http://login.example.com' }))).toThrow(/must use https/);
    expect(() => resolveAuthSettings(input({ oidcIssuerUrl: 'https://user:pw@login.example.com' }))).toThrow(/must not carry credentials/);
    expect(() => resolveAuthSettings(input({ oidcIssuerUrl: 'not a url' }))).toThrow(AuthConfigError);
    expect(() => resolveAuthSettings(input({ oidcIssuerUrl: undefined, oidcJwksFile: '/nowhere/keys.json' }))).toThrow(/needs OIDC_ISSUER_URL/);
    expect(() => resolveAuthSettings(input({ oidcJwksFile: '/nowhere/keys.json' }))).toThrow(/Cannot load OIDC_JWKS_FILE/);
    expect(() => resolveAuthSettings(input({ nodeEnv: 'production', oidcIssuerUrl: 'https://login.example.com' }))).not.toThrow(); // nothing is fetched yet
  });

  it('with a key set on disk nothing is fetched (air-gapped)', async () => {
    const res = await fetch(`${idp.issuer}/jwks`);
    const file = join(dir, 'jwks.json');
    writeFileSync(file, await res.text());
    const before = idp.keySetRequests();
    const settings = resolveAuthSettings(input({ nodeEnv: 'production', oidcIssuerUrl: 'https://login.example.com', oidcJwksFile: file }));
    // The token must still name the configured issuer: one from the local issuer's own address is refused.
    expect(await reason(settings.oidc!.verify(token()))).toMatch(/issuer invalid/);
    const offline = new OidcVerifier({ issuer: idp.issuer, audience: AUD, production: false, roles: ROLES, jwksFile: file, fetch: () => { throw new Error('no network'); } });
    expect(await offline.verify(token())).toMatchObject({ sub: 'alice' });
    expect(idp.keySetRequests()).toBe(before);
    writeFileSync(file, '{"keys":[]}');
    expect(() => resolveAuthSettings(input({ oidcJwksFile: file }))).toThrow(/no usable/);
  });
});

describe('the API with provider sign-in', () => {
  it('lets a provider token in with its roles, and turns away development and forged tokens', async () => {
    const settings = resolveAuthSettings({
      nodeEnv: 'test', jwtSecret: SECRET, jwtAlgorithm: 'HS256', jwtPublicKeyFile: undefined, jwtIssuer: undefined, jwtAudience: AUD, oidcIssuerUrl: idp.issuer,
    });
    const app = express();
    app.use(authenticate(settings));
    app.get('/whoami', (_req, res) => { res.json(principalOf(res)); });
    app.get('/approvals', requireRole('approver'), (_req, res) => { res.json({ ok: true }); });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const get = async (path: string, bearer?: string) => {
      const res = await fetch(base + path, bearer ? { headers: { authorization: `Bearer ${bearer}` } } : {});
      return { status: res.status, json: await res.json() as Record<string, unknown> };
    };
    try {
      expect(await get('/whoami', token())).toEqual({ status: 200, json: { sub: 'alice', roles: ['operator'] } });
      expect((await get('/approvals', token())).status).toBe(403);
      expect((await get('/approvals', token({ roles: ['approver'] }))).status).toBe(200);
      expect((await get('/whoami')).status).toBe(401);
      const dev = jwt.sign({ roles: ['admin'] }, SECRET, { algorithm: 'HS256', subject: 'alice', issuer: idp.issuer, audience: AUD, expiresIn: 600 });
      expect(await get('/whoami', dev)).toMatchObject({ status: 401, json: { reason: 'Token algorithm is not accepted' } });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('the local test issuer', () => {
  it('refuses to start in production and listens on loopback only', async () => {
    const saved = process.env['NODE_ENV'];
    process.env['NODE_ENV'] = 'production';
    try { await expect(startLocalIssuer()).rejects.toThrow(/does not run in production/); } finally { process.env['NODE_ENV'] = saved; }
    expect(idp.issuer).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const keys = await (await fetch(`${idp.issuer}/jwks`)).json() as { keys: Record<string, unknown>[] };
    expect(Object.keys(keys.keys[0]!).sort()).toEqual(['alg', 'crv', 'kid', 'kty', 'use', 'x', 'y']); // public parts only
  });
});
