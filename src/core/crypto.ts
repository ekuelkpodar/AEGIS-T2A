/**
 * AEGIS-T2A Cryptographic Utilities
 *
 * Provides hashing, signing, and verification for audit integrity.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';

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
// Signing (HMAC-based for simplicity - use asymmetric in production)
// =============================================================================

let signingKey: Buffer | null = null;

/**
 * Initialize the signing key from environment or generate
 */
export function initializeSigningKey(key?: string): void {
  if (key) {
    signingKey = Buffer.from(key, 'hex');
  } else {
    signingKey = randomBytes(32);
  }
}

/**
 * Get the current signing key (for testing)
 */
export function getSigningKey(): Buffer {
  if (!signingKey) {
    initializeSigningKey();
  }
  return signingKey!;
}

/**
 * Sign data with HMAC-SHA256
 */
export function sign(data: string | Buffer): string {
  if (!signingKey) {
    initializeSigningKey();
  }
  return createHmac('sha256', signingKey!).update(data).digest('hex');
}

/**
 * Sign an object (canonical JSON-serialized)
 */
export function signObject(obj: unknown): string {
  const normalized = canonicalJson(obj);
  return sign(normalized);
}

/**
 * Verify a signature
 */
export function verifySignature(data: string | Buffer, signature: string): boolean {
  const expectedSig = sign(data);
  try {
    return timingSafeEqual(
      Buffer.from(signature, 'hex'),
      Buffer.from(expectedSig, 'hex')
    );
  } catch {
    return false;
  }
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
// Encryption (simple AES-256-GCM for secrets)
// =============================================================================

import { createCipheriv, createDecipheriv } from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;

let encryptionKey: Buffer | null = null;

/**
 * Initialize encryption key
 */
export function initializeEncryptionKey(key?: string): void {
  if (key) {
    encryptionKey = Buffer.from(key, 'hex');
    if (encryptionKey.length !== 32) {
      throw new Error('Encryption key must be 32 bytes (64 hex characters)');
    }
  } else {
    encryptionKey = randomBytes(32);
  }
}

/**
 * Encrypt data
 */
export function encrypt(plaintext: string): string {
  if (!encryptionKey) {
    initializeEncryptionKey();
  }

  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, encryptionKey!, iv);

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
  if (!encryptionKey) {
    throw new Error('Encryption key not initialized');
  }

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

  const decipher = createDecipheriv(ALGORITHM, encryptionKey, iv);
  decipher.setAuthTag(authTag);

  let decrypted = decipher.update(encrypted, 'hex', 'utf8');
  decrypted += decipher.final('utf8');

  return decrypted;
}
