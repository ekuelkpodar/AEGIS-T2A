/**
 * AEGIS-T2A FIPS profile and cryptographic self-test.
 *
 * NIST SP 800-171 3.13.11 calls for FIPS-validated cryptography to protect
 * CUI. Node.js gets that from an OpenSSL 3 FIPS provider loaded through
 * OPENSSL_CONF / OPENSSL_MODULES (see docs/compliance/FIPS.md).
 *
 * `crypto.getFips() === 1` is not enough on its own: with no FIPS provider
 * installed, `crypto.setFips(true)` still succeeds and every algorithm,
 * SHA-256 included, then fails. So FIPS mode is only accepted after
 * known-answer tests pass and a non-approved algorithm (MD5) is refused.
 *
 * Signing profiles:
 * - `ed25519`: the default (D2). Approved (FIPS 186-5) in OpenSSL FIPS
 *   Provider 3.5.9, CMVP #5586; *not* approved in 3.1.2, CMVP #4985.
 * - `ecdsa-p256`: ECDSA on P-256 with SHA-256, approved in both.
 */

import {
  createHash,
  createHmac,
  generateKeyPairSync,
  getFips,
  setFips,
  sign,
  verify,
  type KeyObject,
} from 'crypto';

export type SigningProfile = 'ed25519' | 'ecdsa-p256';

export const SIGNING_PROFILES: readonly SigningProfile[] = ['ed25519', 'ecdsa-p256'];

export interface SelfTestCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface CryptoProfileReport {
  fipsMode: boolean;
  signingProfile: SigningProfile;
  checks: SelfTestCheck[];
}

export class CryptoProfileError extends Error {
  constructor(
    message: string,
    public readonly checks: SelfTestCheck[]
  ) {
    super(message);
    this.name = 'CryptoProfileError';
  }
}

// FIPS 180 example: SHA-256("abc").
const SHA256_ABC = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
// RFC 4231 test case 1: HMAC-SHA-256, key = 20 x 0x0b, data = "Hi There".
const HMAC_SHA256_RFC4231_TC1 = 'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7';

/** Node's sign/verify digest argument for a profile (Ed25519 takes none). */
export function signingDigest(profile: SigningProfile): string | null {
  return profile === 'ed25519' ? null : 'sha256';
}

/** Generate a key pair for a signing profile. */
export function generateSigningKeyPair(profile: SigningProfile): {
  publicKey: KeyObject;
  privateKey: KeyObject;
} {
  return profile === 'ed25519'
    ? generateKeyPairSync('ed25519')
    : generateKeyPairSync('ec', { namedCurve: 'P-256' });
}

function check(name: string, fn: () => boolean | string): SelfTestCheck {
  try {
    const result = fn();
    return result === true ? { name, ok: true } : { name, ok: false, detail: String(result) };
  } catch (error) {
    return { name, ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Known-answer and round-trip tests for the primitives AEGIS relies on.
 * With `expectFips`, also require that MD5 is refused.
 */
export function runCryptoSelfTest(profile: SigningProfile, expectFips: boolean): SelfTestCheck[] {
  const checks = [
    check('sha256-kat', () => {
      const got = createHash('sha256').update('abc').digest('hex');
      return got === SHA256_ABC || `got ${got}`;
    }),
    check('hmac-sha256-kat', () => {
      const got = createHmac('sha256', Buffer.alloc(20, 0x0b)).update('Hi There').digest('hex');
      return got === HMAC_SHA256_RFC4231_TC1 || `got ${got}`;
    }),
    check(`${profile}-sign-verify`, () => {
      const { publicKey, privateKey } = generateSigningKeyPair(profile);
      const message = Buffer.from('aegis-t2a crypto self-test');
      const signature = sign(signingDigest(profile), message, privateKey);
      if (!verify(signingDigest(profile), message, publicKey, signature)) {
        return 'valid signature did not verify';
      }
      const tampered = Buffer.from('aegis-t2a crypto self-tesT');
      if (verify(signingDigest(profile), tampered, publicKey, signature)) {
        return 'signature verified over tampered data';
      }
      return true;
    }),
  ];

  if (expectFips) {
    checks.push(
      check('md5-refused', () => {
        try {
          createHash('md5').update('x').digest();
        } catch {
          return true;
        }
        return 'MD5 is available, so no restricting FIPS provider is active';
      })
    );
  }
  return checks;
}

/**
 * Apply the configured crypto profile. In FIPS mode this switches Node
 * into FIPS mode (if not already) and throws a CryptoProfileError unless
 * every self-test passes. Call before any other cryptographic operation.
 */
export function enforceCryptoProfile(options: {
  fipsMode: boolean;
  signingProfile: SigningProfile;
}): CryptoProfileReport {
  const { fipsMode, signingProfile } = options;

  if (fipsMode && getFips() !== 1) {
    try {
      setFips(true);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const checks = [{ name: 'fips-enable', ok: false, detail }];
      throw new CryptoProfileError(`AEGIS_FIPS_MODE is set but FIPS mode could not be enabled: ${detail}`, checks);
    }
  }

  const checks: SelfTestCheck[] = [];
  if (fipsMode) {
    checks.push(
      getFips() === 1
        ? { name: 'fips-enabled', ok: true }
        : { name: 'fips-enabled', ok: false, detail: `crypto.getFips() returned ${getFips()}` }
    );
  }
  checks.push(...runCryptoSelfTest(signingProfile, fipsMode));

  const failed = checks.filter((c) => !c.ok);
  if (failed.length > 0) {
    const summary = failed.map((c) => `${c.name}${c.detail ? ` (${c.detail})` : ''}`).join('; ');
    let hint = '';
    if (fipsMode) {
      hint =
        ' Check that OPENSSL_CONF and OPENSSL_MODULES point at an installed OpenSSL FIPS provider (docs/compliance/FIPS.md).';
      if (signingProfile === 'ed25519' && failed.every((c) => c.name === 'ed25519-sign-verify')) {
        hint +=
          ' Ed25519 is approved only in FIPS providers validated against FIPS 186-5 (e.g. OpenSSL 3.5.9, CMVP #5586);' +
          ' with an older provider set AEGIS_SIGNING_ALGORITHM=ecdsa-p256.';
      }
    }
    throw new CryptoProfileError(`Cryptographic self-test failed: ${summary}.${hint}`, checks);
  }

  return { fipsMode, signingProfile, checks };
}
