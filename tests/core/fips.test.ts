import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import { join } from 'path';
import {
  enforceCryptoProfile,
  runCryptoSelfTest,
  SIGNING_PROFILES,
  CryptoProfileError,
} from '../../src/core/fips.js';

const fixture = join(__dirname, 'fixtures', 'fips-child.ts');

/** Run the FIPS fixture in a child process; FIPS mode is process-wide. */
function runChild(profile: string, env: Record<string, string | undefined>) {
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, ...env, PROFILE: profile })) {
    if (v !== undefined) childEnv[k] = v;
  }
  const result = spawnSync(process.execPath, ['--import', 'tsx', fixture], {
    env: childEnv,
    encoding: 'utf8',
    timeout: 30000,
  });
  return { status: result.status, out: JSON.parse(result.stdout || '{}'), stderr: result.stderr };
}

describe('crypto profile outside FIPS mode', () => {
  it.each(SIGNING_PROFILES)('passes the self-test for %s', (profile) => {
    const report = enforceCryptoProfile({ fipsMode: false, signingProfile: profile });

    expect(report.fipsMode).toBe(false);
    expect(report.checks.map((c) => c.name)).toEqual([
      'sha256-kat',
      'hmac-sha256-kat',
      `${profile}-sign-verify`,
    ]);
    expect(report.checks.every((c) => c.ok)).toBe(true);
  });

  it('adds the MD5 refusal check only when FIPS is expected', () => {
    const checks = runCryptoSelfTest('ed25519', true);
    const md5 = checks.find((c) => c.name === 'md5-refused');

    // This process has no FIPS provider, so MD5 works and the check fails.
    expect(md5?.ok).toBe(false);
    expect(md5?.detail).toMatch(/no restricting FIPS provider/);
  });
});

describe('crypto profile in FIPS mode without a FIPS provider', () => {
  // Node's bundled OpenSSL accepts setFips(true) with no provider and then
  // fails every algorithm. Startup must refuse rather than trust getFips().
  it.each(SIGNING_PROFILES)('refuses to start (%s)', (profile) => {
    const { status, out } = runChild(profile, { OPENSSL_CONF: undefined, OPENSSL_MODULES: undefined });

    expect(status).toBe(1);
    expect(out.ok).toBe(false);
    expect(out.name).toBe('CryptoProfileError');
    expect(out.message).toMatch(/sha256-kat/);
    expect(out.message).toMatch(/OPENSSL_CONF and OPENSSL_MODULES/);
  });

  it('exposes the failed checks on the error', () => {
    const error = new CryptoProfileError('x', [{ name: 'sha256-kat', ok: false }]);
    expect(error.checks[0]?.name).toBe('sha256-kat');
  });
});

// Runs against a real OpenSSL FIPS provider when one is configured: CI builds
// OpenSSL 3.5.9 (CMVP #5586) in the `fips` job and sets these variables.
const fipsConf = process.env['AEGIS_FIPS_TEST_OPENSSL_CONF'];
const fipsModules = process.env['AEGIS_FIPS_TEST_OPENSSL_MODULES'];
const describeWithProvider = fipsConf && fipsModules ? describe : describe.skip;

describeWithProvider('crypto profile with the OpenSSL 3.5.9 FIPS provider', () => {
  it.each(SIGNING_PROFILES)('passes every self-test for %s', (profile) => {
    const { status, out } = runChild(profile, { OPENSSL_CONF: fipsConf, OPENSSL_MODULES: fipsModules });

    expect(out.ok, JSON.stringify(out)).toBe(true);
    expect(status).toBe(0);
    const names = out.report.checks.map((c: { name: string }) => c.name);
    expect(names).toEqual(['fips-enabled', 'sha256-kat', 'hmac-sha256-kat', `${profile}-sign-verify`, 'md5-refused']);
  });
});
