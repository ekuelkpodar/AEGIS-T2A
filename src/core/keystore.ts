/**
 * AEGIS-T2A Keystore (F6)
 *
 * Holds the asymmetric signing keys and the AES-256 data-encryption key.
 * Private material is stored wrapped with AES-256-GCM under a key-encryption
 * key (KEK) supplied from the environment or a file; the KEK itself is never
 * written. Each wrapped blob is bound to its record by GCM additional data, so
 * blobs cannot be swapped between records.
 *
 * - A signing key's `key_id` is the SHA-256 (hex) of its SPKI DER encoding,
 *   so anyone holding the public key can recompute it.
 * - Rotation retires the active key: its public key stays for verification and
 *   its private key is deleted from the file.
 * - Only Node built-ins are used, and every primitive (Ed25519 or ECDSA P-256,
 *   SHA-256, AES-256-GCM) is approved in the FIPS provider (see FIPS.md).
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  // Aliased so the Keystore methods named sign/verify do not shadow them.
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { join } from 'path';
import { generateSigningKeyPair, signingDigest, type SigningProfile } from './fips.js';

export const KEYSTORE_FORMAT = 'aegis-keystore-v1';
export const KEYSTORE_FILENAME = 'keystore.json';

const KEK_BYTES = 32;
const DATA_KEY_BYTES = 32;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

export class KeystoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeystoreError';
  }
}

// =============================================================================
// File format
// =============================================================================

interface SigningKeyRecord {
  key_id: string;
  algorithm: SigningProfile;
  created_at: string;
  retired_at: string | null;
  /** base64 SPKI DER */
  public_key: string;
  /** base64 iv||tag||ciphertext of the PKCS#8 DER; null once retired */
  private_key: string | null;
}

interface DataKeyRecord {
  key_id: string;
  created_at: string;
  /** base64 iv||tag||ciphertext of the raw 32-byte key */
  wrapped: string;
}

interface KeystoreFile {
  format: typeof KEYSTORE_FORMAT;
  active_signing_key_id: string;
  signing_keys: SigningKeyRecord[];
  data_key: DataKeyRecord;
}

/** Public description of a signing key, safe to export with evidence. */
export interface VerificationKey {
  key_id: string;
  algorithm: SigningProfile;
  created_at: string;
  retired_at: string | null;
  public_key_pem: string;
}

// =============================================================================
// KEK handling and wrapping
// =============================================================================

/**
 * Resolve the KEK from a hex string or a file holding a hex string.
 * Returns null when neither is given; throws when both are, or when the
 * value is not exactly 32 bytes of hex.
 */
export function resolveKek(source: { kekHex?: string; kekFile?: string }): Buffer | null {
  const { kekHex, kekFile } = source;
  if (kekHex && kekFile) {
    throw new KeystoreError('Set only one of AEGIS_KEK and AEGIS_KEK_FILE');
  }
  let hex: string;
  if (kekHex) {
    hex = kekHex.trim();
  } else if (kekFile) {
    try {
      hex = readFileSync(kekFile, 'utf8').trim();
    } catch (error) {
      throw new KeystoreError(
        `Cannot read AEGIS_KEK_FILE ${kekFile}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  } else {
    return null;
  }
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new KeystoreError(`The KEK must be ${KEK_BYTES} bytes written as 64 hex characters`);
  }
  return Buffer.from(hex, 'hex');
}

function aad(purpose: string, keyId: string): Buffer {
  return Buffer.from(`${KEYSTORE_FORMAT}|${purpose}|${keyId}`, 'utf8');
}

function wrap(kek: Buffer, plaintext: Buffer, purpose: string, keyId: string): string {
  const iv = randomBytes(GCM_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', kek, iv);
  cipher.setAAD(aad(purpose, keyId));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
}

function unwrap(kek: Buffer, wrapped: string, purpose: string, keyId: string): Buffer {
  const blob = Buffer.from(wrapped, 'base64');
  if (blob.length <= GCM_IV_BYTES + GCM_TAG_BYTES) {
    throw new KeystoreError(`Wrapped ${purpose} key ${keyId} is truncated`);
  }
  const iv = blob.subarray(0, GCM_IV_BYTES);
  const tag = blob.subarray(GCM_IV_BYTES, GCM_IV_BYTES + GCM_TAG_BYTES);
  const ciphertext = blob.subarray(GCM_IV_BYTES + GCM_TAG_BYTES);
  try {
    const decipher = createDecipheriv('aes-256-gcm', kek, iv);
    decipher.setAAD(aad(purpose, keyId));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new KeystoreError(
      `Cannot unwrap ${purpose} key ${keyId}: wrong KEK, or the keystore file was altered`
    );
  }
}

/** key_id of a public key: SHA-256 (hex) of its SPKI DER. */
export function computeKeyId(publicKey: KeyObject): string {
  return createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
}

function algorithmOf(publicKey: KeyObject): SigningProfile {
  if (publicKey.asymmetricKeyType === 'ed25519') return 'ed25519';
  if (publicKey.asymmetricKeyType === 'ec' && publicKey.asymmetricKeyDetails?.namedCurve === 'prime256v1') {
    return 'ecdsa-p256';
  }
  throw new KeystoreError(`Unsupported signing key type ${publicKey.asymmetricKeyType}`);
}

// =============================================================================
// Keystore
// =============================================================================

interface LoadedSigningKey {
  record: SigningKeyRecord;
  publicKey: KeyObject;
}

export class Keystore {
  private readonly publicKeys = new Map<string, LoadedSigningKey>();
  private activeKeyId: string;
  private activePrivateKey: KeyObject;
  private readonly dataKeyValue: Buffer;

  private constructor(
    private file: KeystoreFile,
    private readonly kek: Buffer,
    /** Directory the keystore persists to; null for an in-memory keystore. */
    readonly dir: string | null
  ) {
    for (const record of file.signing_keys) {
      const publicKey = createPublicKey({
        key: Buffer.from(record.public_key, 'base64'),
        format: 'der',
        type: 'spki',
      });
      if (computeKeyId(publicKey) !== record.key_id) {
        throw new KeystoreError(`Signing key ${record.key_id} does not match its key_id`);
      }
      if (algorithmOf(publicKey) !== record.algorithm) {
        throw new KeystoreError(`Signing key ${record.key_id} is not a ${record.algorithm} key`);
      }
      this.publicKeys.set(record.key_id, { record, publicKey });
    }

    const active = this.publicKeys.get(file.active_signing_key_id);
    if (!active || active.record.retired_at !== null || active.record.private_key === null) {
      throw new KeystoreError('The keystore has no usable active signing key');
    }
    this.activeKeyId = active.record.key_id;
    this.activePrivateKey = Keystore.loadPrivateKey(kek, active);
    this.dataKeyValue = unwrap(kek, file.data_key.wrapped, 'data', file.data_key.key_id);
    if (this.dataKeyValue.length !== DATA_KEY_BYTES) {
      throw new KeystoreError('The data key has the wrong length');
    }
  }

  private static loadPrivateKey(kek: Buffer, key: LoadedSigningKey): KeyObject {
    const der = unwrap(kek, key.record.private_key!, 'signing', key.record.key_id);
    const privateKey = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    if (computeKeyId(createPublicKey(privateKey)) !== key.record.key_id) {
      throw new KeystoreError(`Private key for ${key.record.key_id} does not match its public key`);
    }
    return privateKey;
  }

  private static newSigningRecord(kek: Buffer, profile: SigningProfile, now: string): SigningKeyRecord {
    const { publicKey, privateKey } = generateSigningKeyPair(profile);
    const keyId = computeKeyId(publicKey);
    return {
      key_id: keyId,
      algorithm: profile,
      created_at: now,
      retired_at: null,
      public_key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      private_key: wrap(kek, privateKey.export({ type: 'pkcs8', format: 'der' }), 'signing', keyId),
    };
  }

  private static newFile(kek: Buffer, profile: SigningProfile): KeystoreFile {
    const now = new Date().toISOString();
    const signing = Keystore.newSigningRecord(kek, profile, now);
    const dataKeyId = `dk-${randomBytes(8).toString('hex')}`;
    return {
      format: KEYSTORE_FORMAT,
      active_signing_key_id: signing.key_id,
      signing_keys: [signing],
      data_key: {
        key_id: dataKeyId,
        created_at: now,
        wrapped: wrap(kek, randomBytes(DATA_KEY_BYTES), 'data', dataKeyId),
      },
    };
  }

  /** Path of the keystore file inside a directory. */
  static pathIn(dir: string): string {
    return join(dir, KEYSTORE_FILENAME);
  }

  static exists(dir: string): boolean {
    return existsSync(Keystore.pathIn(dir));
  }

  /** Create a new keystore in `dir`. Refuses to overwrite an existing one. */
  static create(dir: string, kek: Buffer, profile: SigningProfile): Keystore {
    if (Keystore.exists(dir)) {
      throw new KeystoreError(`A keystore already exists at ${Keystore.pathIn(dir)}`);
    }
    const keystore = new Keystore(Keystore.newFile(kek, profile), kek, dir);
    keystore.persist();
    return keystore;
  }

  /** Open the keystore in `dir`. */
  static open(dir: string, kek: Buffer): Keystore {
    const path = Keystore.pathIn(dir);
    if (!existsSync(path)) {
      throw new KeystoreError(`No keystore at ${path}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      throw new KeystoreError(
        `Cannot read keystore ${path}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    const file = parsed as Partial<KeystoreFile>;
    if (
      file.format !== KEYSTORE_FORMAT ||
      typeof file.active_signing_key_id !== 'string' ||
      !Array.isArray(file.signing_keys) ||
      typeof file.data_key?.wrapped !== 'string'
    ) {
      throw new KeystoreError(`${path} is not an ${KEYSTORE_FORMAT} keystore`);
    }
    return new Keystore(file as KeystoreFile, kek, dir);
  }

  /** A keystore that lives only in memory (development and tests). */
  static ephemeral(profile: SigningProfile): Keystore {
    const kek = randomBytes(KEK_BYTES);
    return new Keystore(Keystore.newFile(kek, profile), kek, null);
  }

  get persisted(): boolean {
    return this.dir !== null;
  }

  get activeSigningKeyId(): string {
    return this.activeKeyId;
  }

  get activeAlgorithm(): SigningProfile {
    return this.publicKeys.get(this.activeKeyId)!.record.algorithm;
  }

  get dataKeyId(): string {
    return this.file.data_key.key_id;
  }

  /** The AES-256 data-encryption key. */
  dataKey(): Buffer {
    return Buffer.from(this.dataKeyValue);
  }

  /** Sign with the active key. Returns the key_id used and the raw signature. */
  sign(data: Buffer): { keyId: string; algorithm: SigningProfile; signature: Buffer } {
    const algorithm = this.activeAlgorithm;
    const signature = cryptoSign(signingDigest(algorithm), data, this.activePrivateKey);
    return { keyId: this.activeKeyId, algorithm, signature };
  }

  /** Verify against a known key, active or retired. Unknown key ids fail. */
  verify(data: Buffer, keyId: string, signature: Buffer): boolean {
    const key = this.publicKeys.get(keyId);
    if (!key) return false;
    try {
      return cryptoVerify(signingDigest(key.record.algorithm), data, key.publicKey, signature);
    } catch {
      return false;
    }
  }

  /** Every signing key, active and retired, without private material. */
  verificationKeys(): VerificationKey[] {
    return [...this.publicKeys.values()].map(({ record, publicKey }) => ({
      key_id: record.key_id,
      algorithm: record.algorithm,
      created_at: record.created_at,
      retired_at: record.retired_at,
      public_key_pem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    }));
  }

  /**
   * Retire the active signing key and make a new one with `profile`.
   * The retired key's public half stays for verification; its private half
   * is removed. The data key is unchanged.
   */
  rotateSigningKey(profile: SigningProfile = this.activeAlgorithm): string {
    const now = new Date().toISOString();
    const fresh = Keystore.newSigningRecord(this.kek, profile, now);
    const signingKeys = this.file.signing_keys.map((record) =>
      record.key_id === this.activeKeyId ? { ...record, retired_at: now, private_key: null } : record
    );
    signingKeys.push(fresh);
    const next: KeystoreFile = { ...this.file, active_signing_key_id: fresh.key_id, signing_keys: signingKeys };

    const freshKey: LoadedSigningKey = {
      record: fresh,
      publicKey: createPublicKey({ key: Buffer.from(fresh.public_key, 'base64'), format: 'der', type: 'spki' }),
    };
    const privateKey = Keystore.loadPrivateKey(this.kek, freshKey);

    this.file = next;
    if (this.persisted) this.persist();
    for (const record of signingKeys) {
      const loaded = this.publicKeys.get(record.key_id);
      if (loaded) loaded.record = record;
    }
    this.publicKeys.set(fresh.key_id, freshKey);
    this.activeKeyId = fresh.key_id;
    this.activePrivateKey = privateKey;
    return fresh.key_id;
  }

  /** Write atomically (temp file + rename), readable by the owner only. */
  private persist(): void {
    const dir = this.dir!;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = Keystore.pathIn(dir);
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(this.file, null, 2)}\n`, { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, path);
  }
}

// =============================================================================
// Startup
// =============================================================================

export interface KeystoreBootstrapOptions {
  nodeEnv: 'development' | 'production' | 'test';
  dir: string;
  kekHex?: string;
  kekFile?: string;
  profile: SigningProfile;
}

export interface KeystoreBootstrapResult {
  keystore: Keystore;
  source: 'opened' | 'created' | 'ephemeral';
}

/**
 * Load the keystore the application runs with.
 *
 * - production: a KEK and an existing keystore are required (create one with
 *   `aegis keys init`); there is no random per-process fallback.
 * - development/test with a KEK: open the keystore, creating it if absent.
 * - development/test without a KEK: an in-memory keystore, so signatures and
 *   encrypted secrets do not survive a restart.
 *
 * In every case the active key must use the configured profile; switching
 * profiles is an explicit `aegis keys rotate`.
 */
export function bootstrapKeystore(options: KeystoreBootstrapOptions): KeystoreBootstrapResult {
  const kek = resolveKek(options);
  let result: KeystoreBootstrapResult;

  if (options.nodeEnv === 'production') {
    if (!kek) {
      throw new KeystoreError(
        'Production requires a key-encryption key: set AEGIS_KEK or AEGIS_KEK_FILE'
      );
    }
    if (!Keystore.exists(options.dir)) {
      throw new KeystoreError(
        `Production requires a persisted keystore and none exists at ${Keystore.pathIn(options.dir)}. ` +
          'Create it once with `aegis keys init`.'
      );
    }
    result = { keystore: Keystore.open(options.dir, kek), source: 'opened' };
  } else if (kek) {
    result = Keystore.exists(options.dir)
      ? { keystore: Keystore.open(options.dir, kek), source: 'opened' }
      : { keystore: Keystore.create(options.dir, kek, options.profile), source: 'created' };
  } else {
    result = { keystore: Keystore.ephemeral(options.profile), source: 'ephemeral' };
  }

  if (result.keystore.activeAlgorithm !== options.profile) {
    throw new KeystoreError(
      `The active signing key is ${result.keystore.activeAlgorithm} but AEGIS_SIGNING_ALGORITHM is ` +
        `${options.profile}. Run \`aegis keys rotate --algorithm ${options.profile}\` to switch.`
    );
  }
  return result;
}
