import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { generateKeyPairSync, randomUUID } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import jwt from 'jsonwebtoken';
import {
  AuthConfigError,
  issueDevToken,
  resolveAuthSettings,
  verifyToken,
  type AuthSettings,
} from '../../src/api/auth.js';

const SECRET = 'test-secret-that-is-at-least-32-characters-long';

type Input = Parameters<typeof resolveAuthSettings>[0];

function input(overrides: Partial<Input> = {}): Input {
  return {
    nodeEnv: 'test',
    jwtSecret: SECRET,
    jwtAlgorithm: 'HS256',
    jwtPublicKeyFile: undefined,
    jwtIssuer: undefined,
    jwtAudience: undefined,
    ...overrides,
  };
}

let dir: string;
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const ecWrongCurve = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
let rsaPub: string;
let ecPub: string;
let ec384Pub: string;
let rsaPubPem: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'aegis-auth-'));
  rsaPubPem = rsa.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  rsaPub = join(dir, 'rsa.pem');
  ecPub = join(dir, 'ec.pem');
  ec384Pub = join(dir, 'ec384.pem');
  writeFileSync(rsaPub, rsaPubPem);
  writeFileSync(ecPub, ec.publicKey.export({ type: 'spki', format: 'pem' }));
  writeFileSync(ec384Pub, ecWrongCurve.publicKey.export({ type: 'spki', format: 'pem' }));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('resolveAuthSettings', () => {
  it('allows HS256 outside production with dev issuer and audience', () => {
    const settings = resolveAuthSettings(input());
    expect(settings).toMatchObject({ algorithm: 'HS256', key: SECRET, issuer: 'aegis-t2a-dev', audience: 'aegis-t2a-dev' });
  });

  it('refuses HS256 in production, even with a custom secret', () => {
    expect(() => resolveAuthSettings(input({ nodeEnv: 'production', jwtSecret: randomUUID() + randomUUID() })))
      .toThrow(AuthConfigError);
    expect(() => resolveAuthSettings(input({ nodeEnv: 'production' }))).toThrow(/refuses HS256/);
  });

  it('needs a public key file for RS256 and ES256', () => {
    expect(() => resolveAuthSettings(input({ jwtAlgorithm: 'RS256' }))).toThrow(/needs JWT_PUBLIC_KEY_FILE/);
    expect(() => resolveAuthSettings(input({ jwtAlgorithm: 'ES256' }))).toThrow(/needs JWT_PUBLIC_KEY_FILE/);
  });

  it('reports an unreadable key file', () => {
    expect(() => resolveAuthSettings(input({ jwtAlgorithm: 'RS256', jwtPublicKeyFile: join(dir, 'missing.pem') })))
      .toThrow(/Cannot load JWT_PUBLIC_KEY_FILE/);
  });

  it('checks the key type against the algorithm', () => {
    expect(() => resolveAuthSettings(input({ jwtAlgorithm: 'RS256', jwtPublicKeyFile: ecPub }))).toThrow(/RSA public key/);
    expect(() => resolveAuthSettings(input({ jwtAlgorithm: 'ES256', jwtPublicKeyFile: rsaPub }))).toThrow(/P-256/);
    expect(() => resolveAuthSettings(input({ jwtAlgorithm: 'ES256', jwtPublicKeyFile: ec384Pub }))).toThrow(/P-256/);
  });

  it('needs issuer and audience in production', () => {
    const base = { nodeEnv: 'production' as const, jwtAlgorithm: 'RS256' as const, jwtPublicKeyFile: rsaPub };
    expect(() => resolveAuthSettings(input({ ...base }))).toThrow(/JWT_ISSUER and JWT_AUDIENCE/);
    expect(() => resolveAuthSettings(input({ ...base, jwtIssuer: 'idp' }))).toThrow(/JWT_ISSUER and JWT_AUDIENCE/);
    const ok = resolveAuthSettings(input({ ...base, jwtIssuer: 'idp', jwtAudience: 'aegis' }));
    expect(ok).toMatchObject({ algorithm: 'RS256', issuer: 'idp', audience: 'aegis' });
  });

  it('accepts ES256 with a P-256 key in production', () => {
    const settings = resolveAuthSettings(
      input({ nodeEnv: 'production', jwtAlgorithm: 'ES256', jwtPublicKeyFile: ecPub, jwtIssuer: 'idp', jwtAudience: 'aegis' })
    );
    expect(settings.algorithm).toBe('ES256');
  });
});

describe('verifyToken', () => {
  let hs: AuthSettings;
  let rs: AuthSettings;
  let es: AuthSettings;

  beforeAll(() => {
    hs = resolveAuthSettings(input());
    rs = resolveAuthSettings(input({ jwtAlgorithm: 'RS256', jwtPublicKeyFile: rsaPub, jwtIssuer: 'idp', jwtAudience: 'aegis' }));
    es = resolveAuthSettings(input({ jwtAlgorithm: 'ES256', jwtPublicKeyFile: ecPub, jwtIssuer: 'idp', jwtAudience: 'aegis' }));
  });

  const idp = { issuer: 'idp', audience: 'aegis', subject: 'alice' };

  it('accepts a valid dev token and returns its principal', () => {
    const token = issueDevToken(hs, 'test', { sub: 'alice', roles: ['operator', 'approver'] });
    expect(verifyToken(token, hs)).toEqual({ sub: 'alice', roles: ['operator', 'approver'] });
  });

  it('accepts RS256 and ES256 tokens signed by the identity provider', () => {
    const rsToken = jwt.sign({ roles: ['assessor'] }, rsa.privateKey, { algorithm: 'RS256', ...idp });
    const esToken = jwt.sign({ roles: ['admin'] }, ec.privateKey, { algorithm: 'ES256', ...idp });
    expect(verifyToken(rsToken, rs)).toEqual({ sub: 'alice', roles: ['assessor'] });
    expect(verifyToken(esToken, es)).toEqual({ sub: 'alice', roles: ['admin'] });
  });

  it('refuses an HS256 token signed with the RSA public key (algorithm confusion)', () => {
    const forged = jwt.sign({ roles: ['admin'] }, rsaPubPem, { algorithm: 'HS256', ...idp });
    expect(() => verifyToken(forged, rs)).toThrow();
  });

  it('refuses an unsigned alg=none token', () => {
    const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: 'alice', roles: ['admin'], iss: 'aegis-t2a-dev', aud: 'aegis-t2a-dev', iat: now, exp: now + 60 })}.`;
    expect(() => verifyToken(unsigned, hs)).toThrow();
  });

  it('refuses a token signed with another key', () => {
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const token = jwt.sign({ roles: ['admin'] }, other.privateKey, { algorithm: 'RS256', ...idp });
    expect(() => verifyToken(token, rs)).toThrow(/invalid signature/);
    const hsToken = jwt.sign({ roles: ['admin'] }, 'another-secret-that-is-also-32-characters', {
      algorithm: 'HS256', subject: 'alice', issuer: 'aegis-t2a-dev', audience: 'aegis-t2a-dev',
    });
    expect(() => verifyToken(hsToken, hs)).toThrow(/invalid signature/);
  });

  it('refuses an expired token', () => {
    const token = jwt.sign({ roles: ['operator'], exp: Math.floor(Date.now() / 1000) - 10 }, rsa.privateKey, {
      algorithm: 'RS256', ...idp,
    });
    expect(() => verifyToken(token, rs)).toThrow(/jwt expired/);
  });

  it('refuses the wrong issuer or audience', () => {
    const wrongIss = jwt.sign({ roles: ['operator'] }, rsa.privateKey, { algorithm: 'RS256', ...idp, issuer: 'evil' });
    const wrongAud = jwt.sign({ roles: ['operator'] }, rsa.privateKey, { algorithm: 'RS256', ...idp, audience: 'other' });
    expect(() => verifyToken(wrongIss, rs)).toThrow(/issuer invalid/);
    expect(() => verifyToken(wrongAud, rs)).toThrow(/audience invalid/);
  });

  it('refuses a token without a valid sub', () => {
    const noSub = jwt.sign({ roles: ['operator'] }, SECRET, { algorithm: 'HS256', issuer: 'aegis-t2a-dev', audience: 'aegis-t2a-dev' });
    expect(() => verifyToken(noSub, hs)).toThrow(/sub claim/);
    const emptySub = jwt.sign({ roles: ['operator'], sub: '' }, SECRET, { algorithm: 'HS256', issuer: 'aegis-t2a-dev', audience: 'aegis-t2a-dev' });
    expect(() => verifyToken(emptySub, hs)).toThrow(/sub claim/);
  });

  it('ignores unknown roles and a non-list roles claim', () => {
    const token = issueDevToken(hs, 'test', { sub: 'bob', roles: ['operator'] });
    expect(verifyToken(token, hs).roles).toEqual(['operator']);
    const odd = jwt.sign({ roles: ['root', 'superuser', 'assessor'] }, SECRET, {
      algorithm: 'HS256', subject: 'bob', issuer: 'aegis-t2a-dev', audience: 'aegis-t2a-dev',
    });
    expect(verifyToken(odd, hs).roles).toEqual(['assessor']);
    const notList = jwt.sign({ roles: 'admin' }, SECRET, {
      algorithm: 'HS256', subject: 'bob', issuer: 'aegis-t2a-dev', audience: 'aegis-t2a-dev',
    });
    expect(verifyToken(notList, hs).roles).toEqual([]);
  });
});

describe('issueDevToken', () => {
  it('refuses production and non-HS256 settings', () => {
    const hs = resolveAuthSettings(input());
    expect(() => issueDevToken(hs, 'production', { sub: 'a', roles: [] })).toThrow(AuthConfigError);
    const rs = resolveAuthSettings(input({ jwtAlgorithm: 'RS256', jwtPublicKeyFile: rsaPub }));
    expect(() => issueDevToken(rs, 'development', { sub: 'a', roles: [] })).toThrow(AuthConfigError);
  });
});
