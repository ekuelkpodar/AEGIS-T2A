/**
 * Sign-in through an OpenID Connect provider (Enterprise M2).
 *
 * AEGIS verifies the provider's signed tokens (RS256 or ES256) against the
 * keys the provider publishes, picked by the token's key id, so the provider
 * can rotate keys without a restart. AEGIS never holds a signing key and
 * never talks to the provider on behalf of a user: it only reads the public
 * discovery document and key set, through the host allowlist.
 *
 * For an air-gapped installation, OIDC_JWKS_FILE names a copy of the key set
 * on disk and nothing is fetched.
 *
 * A token says who is calling and which roles their provider gives them.
 * What they may do is still decided by the tenant registry.
 */
import { createPublicKey, type KeyObject } from 'crypto';
import { readFileSync } from 'fs';
import jwt from 'jsonwebtoken';
import { PrincipalIdSchema } from '../core/types.js';
import { isLoopbackHost } from '../core/offline.js';

export const OIDC_ALGORITHMS = ['RS256', 'ES256'] as const;
type OidcAlgorithm = (typeof OIDC_ALGORITHMS)[number];
const KEYS_MAX_AGE_MS = 60 * 60 * 1000;
const REFRESH_MIN_INTERVAL_MS = 30 * 1000;
const FETCH_TIMEOUT_MS = 5000;
const MAX_DOCUMENT_BYTES = 256 * 1024;
const MAX_KEYS = 50;

export class OidcConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OidcConfigError';
  }
}

export interface OidcOptions {
  issuer: string;
  audience: string;
  /** A copy of the provider's key set on disk; when set, nothing is fetched. */
  jwksFile?: string | undefined;
  /** Claim holding the roles; dots reach into objects (`realm_access.roles`). */
  rolesClaim?: string | undefined;
  /** Claim holding the principal id. */
  subjectClaim?: string | undefined;
  production: boolean;
  roles: readonly string[];
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  now?: () => number;
}

interface PublishedKey { key: KeyObject; alg: OidcAlgorithm }

/** http is accepted only for a loopback host outside production (the local test issuer). */
function checkedUrl(value: string, what: string, production: boolean): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new OidcConfigError(`${what} is not a URL`); }
  const loopbackHttp = url.protocol === 'http:' && !production && isLoopbackHost(url.hostname);
  if (url.protocol !== 'https:' && !loopbackHttp) {
    throw new OidcConfigError(`${what} must use https${production ? '' : ' (http is accepted only for a loopback host outside production)'}`);
  }
  if (url.username || url.password || url.search || url.hash) throw new OidcConfigError(`${what} must not carry credentials, a query or a fragment`);
  return url;
}

/** Only the public parts of a signing key are read; anything else in the entry is ignored. */
function importKey(jwk: Record<string, unknown>): PublishedKey | null {
  if (jwk['use'] !== undefined && jwk['use'] !== 'sig') return null;
  try {
    if (jwk['kty'] === 'RSA' && typeof jwk['n'] === 'string' && typeof jwk['e'] === 'string') {
      if (jwk['alg'] !== undefined && jwk['alg'] !== 'RS256') return null;
      const key = createPublicKey({ key: { kty: 'RSA', n: jwk['n'], e: jwk['e'] }, format: 'jwk' });
      return (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048 ? { key, alg: 'RS256' } : null;
    }
    if (jwk['kty'] === 'EC' && jwk['crv'] === 'P-256' && typeof jwk['x'] === 'string' && typeof jwk['y'] === 'string') {
      if (jwk['alg'] !== undefined && jwk['alg'] !== 'ES256') return null;
      return { key: createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: jwk['x'], y: jwk['y'] }, format: 'jwk' }), alg: 'ES256' };
    }
  } catch {
    return null;
  }
  return null;
}

function parseKeySet(text: string): Map<string, PublishedKey> {
  const doc = JSON.parse(text) as { keys?: unknown };
  if (!Array.isArray(doc.keys)) throw new Error('the key set has no "keys" list');
  const keys = new Map<string, PublishedKey>();
  for (const entry of doc.keys.slice(0, MAX_KEYS)) {
    if (typeof entry !== 'object' || entry === null) continue;
    const jwk = entry as Record<string, unknown>;
    const kid = jwk['kid'];
    if (typeof kid !== 'string' || kid.length === 0 || kid.length > 200 || keys.has(kid)) continue;
    const key = importKey(jwk);
    if (key) keys.set(kid, key);
  }
  if (keys.size === 0) throw new Error('the key set holds no usable RS256 or ES256 signing key with a key id');
  return keys;
}

export class OidcVerifier {
  readonly issuer: string;
  readonly audience: string;
  private readonly rolesPath: string[];
  private readonly subjectClaim: string;
  private readonly fetcher: (url: string, init?: RequestInit) => Promise<Response>;
  private readonly now: () => number;
  private keys = new Map<string, PublishedKey>();
  private loadedAt = 0;
  private lastAttemptAt = 0;
  private loading: Promise<void> | null = null;

  constructor(private readonly options: OidcOptions) {
    if (!options.audience) throw new OidcConfigError('OIDC sign-in needs JWT_AUDIENCE: the audience your provider puts in tokens meant for AEGIS');
    checkedUrl(options.issuer, 'OIDC_ISSUER_URL', options.production);
    this.issuer = options.issuer;
    this.audience = options.audience;
    this.rolesPath = (options.rolesClaim ?? 'roles').split('.');
    this.subjectClaim = options.subjectClaim ?? 'sub';
    this.fetcher = options.fetch ?? ((url, init) => fetch(url, init));
    this.now = options.now ?? Date.now;
    if (options.jwksFile) this.readFile(); // a bad file stops startup
  }

  private readFile(): void {
    try {
      this.keys = parseKeySet(readFileSync(this.options.jwksFile!, 'utf8'));
    } catch (error) {
      throw new OidcConfigError(`Cannot load OIDC_JWKS_FILE ${this.options.jwksFile}: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.loadedAt = this.now();
  }

  private async get(url: URL): Promise<string> {
    const res = await this.fetcher(url.href, { redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`${url.host} answered ${res.status}`);
    const text = await res.text();
    if (text.length > MAX_DOCUMENT_BYTES) throw new Error(`${url.host} sent a document that is too large`);
    return text;
  }

  private async fetchKeys(): Promise<void> {
    const base = this.issuer.endsWith('/') ? this.issuer.slice(0, -1) : this.issuer;
    const discovery = JSON.parse(await this.get(new URL(`${base}/.well-known/openid-configuration`))) as { issuer?: unknown; jwks_uri?: unknown };
    // The provider must describe itself with exactly the issuer we were configured with.
    if (discovery.issuer !== this.issuer) throw new Error('the discovery document names a different issuer');
    if (typeof discovery.jwks_uri !== 'string') throw new Error('the discovery document has no jwks_uri');
    this.keys = parseKeySet(await this.get(checkedUrl(discovery.jwks_uri, 'The provider\'s jwks_uri', this.options.production)));
    this.loadedAt = this.now();
  }

  /** Load the keys again, at most once per 30 seconds. Keeps the keys it has if the provider cannot be reached. */
  private async refresh(): Promise<void> {
    if (this.loading) return this.loading;
    if (this.lastAttemptAt && this.now() - this.lastAttemptAt < REFRESH_MIN_INTERVAL_MS) return;
    this.lastAttemptAt = this.now();
    this.loading = (async () => {
      try {
        if (this.options.jwksFile) this.readFile(); else await this.fetchKeys();
      } finally {
        this.loading = null;
      }
    })();
    return this.loading;
  }

  /** Fetch the keys now. Startup calls this so a wrong issuer shows in the log at once. */
  async warm(): Promise<number> {
    await this.refresh();
    return this.keys.size;
  }

  private async keyFor(kid: string): Promise<PublishedKey | null> {
    const stale = this.now() - this.loadedAt > KEYS_MAX_AGE_MS;
    if (!this.keys.has(kid) || this.loadedAt === 0 || stale) {
      try {
        await this.refresh();
      } catch (error) {
        // With keys in hand, carry on with them; with none, nobody can sign in.
        if (this.keys.size === 0) throw new Error(`The identity provider's keys cannot be loaded: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return this.keys.get(kid) ?? null;
  }

  /** Verify a token and return who it names and the roles it carries, or throw with a client-safe reason. */
  async verify(token: string): Promise<{ sub: string; roles: string[] }> {
    const decoded = jwt.decode(token, { complete: true });
    if (!decoded || typeof decoded.payload !== 'object') throw new Error('Token is not a signed JWT');
    const { alg, kid } = decoded.header;
    if (!(OIDC_ALGORITHMS as readonly string[]).includes(alg)) throw new Error('Token algorithm is not accepted');
    if (typeof kid !== 'string' || kid.length === 0) throw new Error('Token names no key id');
    const published = await this.keyFor(kid);
    if (!published) throw new Error('Token was signed with a key the identity provider does not publish');
    // The key decides the algorithm, not the token.
    if (published.alg !== alg) throw new Error('Token algorithm does not match its key');
    const payload = jwt.verify(token, published.key, { algorithms: [published.alg], issuer: this.issuer, audience: this.audience, clockTolerance: 30 });
    if (typeof payload !== 'object' || payload === null) throw new Error('Token payload is not an object');
    if (typeof payload.exp !== 'number') throw new Error('Token has no expiry');
    const sub = PrincipalIdSchema.safeParse((payload as Record<string, unknown>)[this.subjectClaim]);
    if (!sub.success) throw new Error(`Token has no valid ${this.subjectClaim} claim`);
    let claimed: unknown = payload;
    for (const part of this.rolesPath) claimed = typeof claimed === 'object' && claimed !== null ? (claimed as Record<string, unknown>)[part] : undefined;
    const roles = Array.isArray(claimed) ? this.options.roles.filter((role) => (claimed as unknown[]).includes(role)) : [];
    return { sub: sub.data, roles };
  }
}
