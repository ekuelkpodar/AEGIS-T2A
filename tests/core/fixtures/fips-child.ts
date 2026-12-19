// Child-process fixture for tests/core/fips.test.ts. FIPS mode is
// process-wide, so it is exercised here rather than in the test runner.
import { enforceCryptoProfile, type SigningProfile } from '../../../src/core/fips.js';

const profile = (process.env['PROFILE'] ?? 'ed25519') as SigningProfile;
try {
  const report = enforceCryptoProfile({ fipsMode: true, signingProfile: profile });
  process.stdout.write(JSON.stringify({ ok: true, report }));
} catch (error) {
  const e = error as Error & { checks?: unknown };
  process.stdout.write(JSON.stringify({ ok: false, name: e.name, message: e.message, checks: e.checks }));
  process.exitCode = 1;
}
