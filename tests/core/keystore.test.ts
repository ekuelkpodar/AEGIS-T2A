/**
 * Keystore (F6): persistence across restarts, KEK checks, rotation,
 * production startup refusal, and the keystore-backed sign/verify/encrypt.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createPublicKey, randomBytes } from 'crypto';
import {
  bootstrapKeystore,
  computeKeyId,
  Keystore,
  KeystoreError,
  resolveKek,
} from '../../src/core/keystore.js';
import {
  decrypt,
  encrypt,
  parseSignature,
  resetKeystore,
  setKeystore,
  sign,
  signObject,
  verifyObjectSignature,
  verifySignature,
} from '../../src/core/crypto.js';

let dir: string;
let kek: Buffer;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aegis-keystore-'));
  kek = randomBytes(32);
});

afterEach(() => {
  resetKeystore();
  rmSync(dir, { recursive: true, force: true });
});

function readFile(): Record<string, any> {
  return JSON.parse(readFileSync(Keystore.pathIn(dir), 'utf8'));
}

describe('restart persistence', () => {
  it('reopens with the same keys: old signatures verify and old ciphertext decrypts', () => {
    const first = Keystore.create(dir, kek, 'ed25519');
    setKeystore(first);
    const signature = signObject({ event: 'login', n: 1 });
    const ciphertext = encrypt('the secret');
    resetKeystore();

    // A new process: only the directory and the KEK carry over.
    const reopened = Keystore.open(dir, Buffer.from(kek));
    expect(reopened.activeSigningKeyId).toBe(first.activeSigningKeyId);
    expect(reopened.dataKeyId).toBe(first.dataKeyId);
    setKeystore(reopened);
    expect(verifyObjectSignature({ n: 1, event: 'login' }, signature)).toBe(true);
    expect(decrypt(ciphertext)).toBe('the secret');
  });

  it('stores private keys wrapped, never in the clear, with owner-only permissions', () => {
    const keystore = Keystore.create(dir, kek, 'ed25519');
    const raw = readFileSync(Keystore.pathIn(dir), 'utf8');
    expect(raw).not.toContain('PRIVATE KEY');
    expect(raw).not.toContain(keystore.dataKey().toString('hex'));
    expect(raw).not.toContain(keystore.dataKey().toString('base64'));
    if (process.platform !== 'win32') {
      expect(statSync(Keystore.pathIn(dir)).mode & 0o777).toBe(0o600);
    }
  });

  it('refuses to overwrite an existing keystore', () => {
    Keystore.create(dir, kek, 'ed25519');
    expect(() => Keystore.create(dir, kek, 'ed25519')).toThrow(/already exists/);
  });
});

describe('key_id', () => {
  it('is the SHA-256 of the SPKI, recomputable from the exported public key', () => {
    const keystore = Keystore.create(dir, kek, 'ecdsa-p256');
    const [key] = keystore.verificationKeys();
    expect(key!.key_id).toBe(keystore.activeSigningKeyId);
    expect(computeKeyId(createPublicKey(key!.public_key_pem))).toBe(key!.key_id);
    expect(key!.key_id).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('KEK', () => {
  it('a wrong KEK fails to open the keystore', () => {
    Keystore.create(dir, kek, 'ed25519');
    expect(() => Keystore.open(dir, randomBytes(32))).toThrow(KeystoreError);
    expect(() => Keystore.open(dir, randomBytes(32))).toThrow(/wrong KEK/);
  });

  it('a wrapped key moved to another record fails (bound by GCM additional data)', () => {
    Keystore.create(dir, kek, 'ed25519');
    const file = readFile();
    file['data_key'].wrapped = file['signing_keys'][0].private_key;
    writeFileSync(Keystore.pathIn(dir), JSON.stringify(file));
    expect(() => Keystore.open(dir, kek)).toThrow(/wrong KEK, or the keystore file was altered/);
  });

  it('a swapped public key fails the key_id check', () => {
    Keystore.create(dir, kek, 'ed25519');
    const other = Keystore.ephemeral('ed25519').verificationKeys()[0]!;
    const file = readFile();
    file['signing_keys'][0].public_key = createPublicKey(other.public_key_pem)
      .export({ type: 'spki', format: 'der' })
      .toString('base64');
    writeFileSync(Keystore.pathIn(dir), JSON.stringify(file));
    expect(() => Keystore.open(dir, kek)).toThrow(/does not match its key_id/);
  });

  it('resolves from hex or from a file, and rejects bad values', () => {
    const hex = kek.toString('hex');
    expect(resolveKek({ kekHex: hex })).toEqual(kek);
    const file = join(dir, 'kek.hex');
    writeFileSync(file, `${hex}\n`);
    expect(resolveKek({ kekFile: file })).toEqual(kek);
    expect(resolveKek({})).toBeNull();
    expect(() => resolveKek({ kekHex: hex, kekFile: file })).toThrow(/only one/);
    expect(() => resolveKek({ kekHex: 'abcd' })).toThrow(/64 hex/);
    expect(() => resolveKek({ kekFile: join(dir, 'missing') })).toThrow(/Cannot read/);
  });
});

describe('rotation', () => {
  it('signs with the new key, keeps verifying old signatures, and drops the old private key', () => {
    const keystore = Keystore.create(dir, kek, 'ed25519');
    setKeystore(keystore);
    const oldKeyId = keystore.activeSigningKeyId;
    const oldSignature = sign('before rotation');

    const newKeyId = keystore.rotateSigningKey();
    expect(newKeyId).not.toBe(oldKeyId);
    const newSignature = sign('after rotation');
    expect(parseSignature(newSignature)!.keyId).toBe(newKeyId);
    expect(verifySignature('before rotation', oldSignature)).toBe(true);
    expect(verifySignature('after rotation', newSignature)).toBe(true);

    const file = readFile();
    const old = file['signing_keys'].find((k: any) => k.key_id === oldKeyId);
    expect(old.private_key).toBeNull();
    expect(old.retired_at).not.toBeNull();

    // After a restart both public keys are still known.
    resetKeystore();
    const reopened = Keystore.open(dir, kek);
    setKeystore(reopened);
    expect(reopened.activeSigningKeyId).toBe(newKeyId);
    expect(reopened.verificationKeys().map((k) => k.key_id).sort()).toEqual([oldKeyId, newKeyId].sort());
    expect(verifySignature('before rotation', oldSignature)).toBe(true);
  });

  it('can switch the signing algorithm and leaves the data key alone', () => {
    const keystore = Keystore.create(dir, kek, 'ed25519');
    setKeystore(keystore);
    const ciphertext = encrypt('kept');
    keystore.rotateSigningKey('ecdsa-p256');
    expect(keystore.activeAlgorithm).toBe('ecdsa-p256');
    expect(verifySignature('x', sign('x'))).toBe(true);
    expect(decrypt(ciphertext)).toBe('kept');
    expect(Keystore.open(dir, kek).activeAlgorithm).toBe('ecdsa-p256');
  });
});

describe('signature checks', () => {
  beforeEach(() => setKeystore(Keystore.create(dir, kek, 'ed25519')));

  it('rejects tampered data, malformed strings and unknown keys', () => {
    const signature = sign('data');
    expect(verifySignature('data', signature)).toBe(true);
    expect(verifySignature('Data', signature)).toBe(false);
    expect(verifySignature('data', 'not-a-signature')).toBe(false);
    expect(verifySignature('data', signature.replace(/^v1/, 'v2'))).toBe(false);
    // Same signature bytes, but claiming a key the keystore does not hold.
    const foreign = `v1:${'0'.repeat(64)}:${signature.split(':')[2]}`;
    expect(verifySignature('data', foreign)).toBe(false);
  });

  it('a signature from another keystore does not verify', () => {
    const signature = sign('data');
    setKeystore(Keystore.ephemeral('ed25519'));
    expect(verifySignature('data', signature)).toBe(false);
  });
});

describe('bootstrapKeystore', () => {
  const base = () => ({ dir, profile: 'ed25519' as const });

  it('production refuses to start without a KEK', () => {
    expect(() => bootstrapKeystore({ ...base(), nodeEnv: 'production' })).toThrow(
      /Production requires a key-encryption key/
    );
  });

  it('production refuses to start without a persisted keystore', () => {
    expect(() =>
      bootstrapKeystore({ ...base(), nodeEnv: 'production', kekHex: kek.toString('hex') })
    ).toThrow(/aegis keys init/);
    expect(Keystore.exists(dir)).toBe(false);
  });

  it('production opens an existing keystore', () => {
    const created = Keystore.create(dir, kek, 'ed25519');
    const { keystore, source } = bootstrapKeystore({
      ...base(),
      nodeEnv: 'production',
      kekHex: kek.toString('hex'),
    });
    expect(source).toBe('opened');
    expect(keystore.activeSigningKeyId).toBe(created.activeSigningKeyId);
  });

  it('development with a KEK creates the keystore once, then reopens it', () => {
    const opts = { ...base(), nodeEnv: 'development' as const, kekHex: kek.toString('hex') };
    const first = bootstrapKeystore(opts);
    expect(first.source).toBe('created');
    const second = bootstrapKeystore(opts);
    expect(second.source).toBe('opened');
    expect(second.keystore.activeSigningKeyId).toBe(first.keystore.activeSigningKeyId);
  });

  it('development without a KEK uses an in-memory keystore', () => {
    const { keystore, source } = bootstrapKeystore({ ...base(), nodeEnv: 'test' });
    expect(source).toBe('ephemeral');
    expect(keystore.persisted).toBe(false);
    expect(Keystore.exists(dir)).toBe(false);
  });

  it('refuses a keystore whose active key does not match the configured algorithm', () => {
    Keystore.create(dir, kek, 'ed25519');
    expect(() =>
      bootstrapKeystore({
        dir,
        nodeEnv: 'production',
        kekHex: kek.toString('hex'),
        profile: 'ecdsa-p256',
      })
    ).toThrow(/aegis keys rotate --algorithm ecdsa-p256/);
  });
});

describe('no per-process fallback in production', () => {
  it('signing without a loaded keystore throws when NODE_ENV=production', () => {
    const previous = process.env['NODE_ENV'];
    process.env['NODE_ENV'] = 'production';
    try {
      resetKeystore();
      expect(() => sign('x')).toThrow(/production never falls back/);
      expect(() => encrypt('x')).toThrow(/production never falls back/);
    } finally {
      process.env['NODE_ENV'] = previous;
    }
  });
});
