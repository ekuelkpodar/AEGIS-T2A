/**
 * AEGIS-T2A Cryptographic Utilities
 *
 * Provides hashing, signing, and verification for audit integrity.
 */

import { createHash, randomBytes } from 'crypto';
import { Keystore } from './keystore.js';

// =============================================================================
// Hashing
// =============================================================================

/**
 * Compute SHA-256 hash of data
 */
export function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Serialize a value as canonical JSON per RFC 8785 (JSON Canonicalization
 * Scheme): no whitespace, object members sorted by UTF-16 code units at
 * every level, ECMAScript number and string serialization.
 *
 * Input handling, chosen so that a hash never silently loses data:
 * - `toJSON()` is honoured as in JSON.stringify (a Date becomes its ISO
 *   string; it used to hash as `{}`).
 * - An object member whose value is `undefined` is omitted: it is treated
 *   as absent, which is what an optional field means.
 * - Everything with no faithful JSON form throws a TypeError instead of
 *   being dropped or coerced: NaN and +/-Infinity (RFC 8785 §3.2.2.3), lone
 *   UTF-16 surrogates (§3.2.2.2), `undefined` anywhere but an object
 *   member, functions, symbols, BigInt, Map, Set, and circular references.
 */
export function canonicalJson(value: unknown): string {
  return serialize(value, new Set(), '$');
}

function serialize(value: unknown, seen: Set<object>, path: string): string {
  if (value !== null && typeof value === 'object' && typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    value = (value as { toJSON: () => unknown }).toJSON();
  }

  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) {
        throw new TypeError(`canonicalJson: ${value} at ${path} has no JSON representation`);
      }
      // ECMAScript Number::toString, as RFC 8785 requires; -0 becomes "0".
      return JSON.stringify(value);
    case 'string':
      return serializeString(value, path);
    case 'object':
      break;
    default:
      throw new TypeError(`canonicalJson: ${typeof value} at ${path} has no JSON representation`);
  }

  const obj = value as object;
  if (obj instanceof Map || obj instanceof Set) {
    throw new TypeError(`canonicalJson: ${obj.constructor.name} at ${path} has no JSON representation`);
  }
  if (seen.has(obj)) {
    throw new TypeError(`canonicalJson: circular reference at ${path}`);
  }
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      return '[' + obj.map((item, i) => serialize(item, seen, `${path}[${i}]`)).join(',') + ']';
    }
    const record = obj as Record<string, unknown>;
    // Default sort compares UTF-16 code units, as RFC 8785 §3.2.3 requires.
    const keys = Object.keys(record).filter((k) => record[k] !== undefined).sort();
    const members = keys.map(
      (k) => serializeString(k, `${path} key`) + ':' + serialize(record[k], seen, `${path}.${k}`)
    );
    return '{' + members.join(',') + '}';
  } finally {
    seen.delete(obj);
  }
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function serializeString(value: string, path: string): string {
  if (LONE_SURROGATE.test(value)) {
    throw new TypeError(`canonicalJson: lone surrogate in string at ${path}`);
  }
  // For well-formed strings JSON.stringify escapes exactly as RFC 8785
  // §3.2.2.2 specifies: \b \t \n \f \r, \" and \\, other C0 controls as
  // lowercase \u00xx, everything else literal.
  return JSON.stringify(value);
}

/**
 * Compute SHA-256 hash of an object (canonical JSON-serialized)
 */
export function hashObject(obj: unknown): string {
  const normalized = canonicalJson(obj);
  return sha256(normalized);
}

/**
 * Compute hash of inputs for audit logging
 */
export function hashInputs(inputs: Record<string, unknown>): string {
  return hashObject(inputs);
}

/**
 * Compute hash of outputs for audit logging
 */
export function hashOutputs(outputs: Record<string, unknown>): string {
  return hashObject(outputs);
}

// =============================================================================
// Signing (asymmetric, keystore-backed — F6)
// =============================================================================

/**
 * Signature strings look like `v1:<key_id>:<base64url signature>`. The key_id
 * names the keystore key (SHA-256 of its SPKI), so a verifier holding the
 * exported public keys can check a signature without any secret.
 */
export const SIGNATURE_VERSION = 'v1';

let keystore: Keystore | null = null;

/** Make `ks` the keystore used for signing, verification and encryption. */
export function setKeystore(ks: Keystore): void {
  keystore = ks;
}

/**
 * The keystore in use. Outside production, if none was set, an in-memory one
 * is created (keys do not survive a restart). In production there is no such
 * fallback: startup must have called setKeystore.
 */
export function getKeystore(): Keystore {
  if (!keystore) {
    if (process.env['NODE_ENV'] === 'production') {
      throw new Error('No keystore loaded; production never falls back to per-process keys');
    }
    const profile = process.env['AEGIS_SIGNING_ALGORITHM'] === 'ecdsa-p256' ? 'ecdsa-p256' : 'ed25519';
    keystore = Keystore.ephemeral(profile);
  }
  return keystore;
}

/** Forget the keystore (tests). */
export function resetKeystore(): void {
  keystore = null;
}

/** Sign data with the active keystore key. */
export function sign(data: string | Buffer): string {
  const { keyId, signature } = getKeystore().sign(Buffer.from(data));
  return `${SIGNATURE_VERSION}:${keyId}:${signature.toString('base64url')}`;
}

/**
 * Sign an object (canonical JSON-serialized)
 */
export function signObject(obj: unknown): string {
  const normalized = canonicalJson(obj);
  return sign(normalized);
}

/** Split a signature string into its key_id and raw bytes, or null if malformed. */
export function parseSignature(signature: string): { keyId: string; signature: Buffer } | null {
  const parts = signature.split(':');
  if (parts.length !== 3 || parts[0] !== SIGNATURE_VERSION) return null;
  const [, keyId, encoded] = parts;
  if (!keyId || !/^[0-9a-f]{64}$/.test(keyId) || !encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
    return null;
  }
  return { keyId, signature: Buffer.from(encoded, 'base64url') };
}

/**
 * Verify a signature against any key the keystore knows, active or retired.
 */
export function verifySignature(data: string | Buffer, signature: string): boolean {
  const parsed = parseSignature(signature);
  if (!parsed) return false;
  return getKeystore().verify(Buffer.from(data), parsed.keyId, parsed.signature);
}

/**
 * Verify an object signature
 */
export function verifyObjectSignature(obj: unknown, signature: string): boolean {
  const normalized = canonicalJson(obj);
  return verifySignature(normalized, signature);
}

// =============================================================================
// Hash Chain
// =============================================================================

/**
 * Compute the next hash in a chain
 */
export function chainHash(previousHash: string, currentData: string): string {
  return sha256(previousHash + currentData);
}

/**
 * Verify a hash chain link
 */
export function verifyChainLink(
  previousHash: string,
  currentData: string,
  expectedHash: string
): boolean {
  const computed = chainHash(previousHash, currentData);
  return computed === expectedHash;
}

// =============================================================================
// Nonce Generation
// =============================================================================

/**
 * Generate a cryptographically secure nonce
 */
export function generateNonce(length: number = 32): string {
  return randomBytes(length).toString('hex');
}

// =============================================================================
// Checksum
// =============================================================================

/**
 * Compute a checksum for a plan manifest
 */
export function computePlanChecksum(plan: {
  planId?: string;
  intentId?: string;
  version?: number;
  steps?: unknown[];
}): string {
  const data = {
    planId: plan.planId ?? '',
    intentId: plan.intentId ?? '',
    version: plan.version ?? 0,
    stepsHash: hashObject(plan.steps ?? []),
  };
  return hashObject(data);
}

// =============================================================================
// Encryption (AES-256-GCM under the keystore's data key)
// =============================================================================

import { createCipheriv, createDecipheriv } from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;

/**
 * Encrypt data
 */
export function encrypt(plaintext: string): string {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, getKeystore().dataKey(), iv);

  let encrypted = cipher.update(plaintext, 'utf8', 'hex');
  encrypted += cipher.final('hex');

  const authTag = cipher.getAuthTag();

  // Format: iv:authTag:encrypted
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
}

/**
 * Decrypt data
 */
export function decrypt(ciphertext: string): string {
  const parts = ciphertext.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid ciphertext format');
  }

  const [ivHex, authTagHex, encrypted] = parts;
  if (!ivHex || !authTagHex || !encrypted) {
    throw new Error('Invalid ciphertext format');
  }

  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');

  const decipher = createDecipheriv(ALGORITHM, getKeystore().dataKey(), iv);
  decipher.setAuthTag(authTag);

  let decrypted = decipher.update(encrypted, 'hex', 'utf8');
  decrypted += decipher.final('utf8');

  return decrypted;
}
