/**
 * Enterprise M1, end to end: the real app (child process), real OPA with the
 * repository's policies, and the release-service fixture, driven over HTTP by
 * the same runner as `npm run demo:governed-release`. Local integration only.
 * Needs an `opa` binary (AEGIS_OPA_BIN or PATH).
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { SCENARIOS, runGovernedReleaseDemo, type DemoReport } from '../../src/demo/governed-release.js';

const opaBin = process.env['AEGIS_OPA_BIN'] ?? 'opa';
const haveOpa = spawnSync(opaBin, ['version'], { encoding: 'utf8' }).status === 0;

describe.skipIf(!haveOpa)('governed release, real app and real OPA', () => {
  let report: DemoReport;

  it('passes every check in all six acceptance scenarios', async () => {
    report = await runGovernedReleaseDemo({ scenarios: [...SCENARIOS] });
    const failed = report.scenarios.flatMap((s) => s.checks.filter((c) => !c.ok).map((c) => `${s.scenario}: ${c.name}: ${c.detail}`));
    expect(failed).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.maturity).toBe('local_integration_tested');
  }, 240_000);

  it('ends each scenario in the expected state with the expected provider-side effect', () => {
    expect(report.scenarios.map((s) => [s.scenario, s.finalState, s.reasonCode, s.provider.appliedChanges, s.provider.version, s.provider.health])).toEqual([
      ['healthy', 'verified', null, 1, '1.5.0', 'healthy'],
      ['denied', 'denied', 'policy_denied', 0, '1.4.2', 'healthy'],
      ['expired', 'denied', 'approval_expired', 0, '1.4.2', 'healthy'],
      ['self-review', 'pending_review', null, 0, '1.4.2', 'healthy'],
      ['timeout-after-accept', 'verified', null, 1, '1.5.0', 'healthy'],
      ['failed-health', 'recovered', null, 2, '1.4.2', 'healthy'],
    ]);
  });

  it('the denial comes from the real policy, and each outcome is counted once', () => {
    const by = Object.fromEntries(report.scenarios.map((s) => [s.scenario, s]));
    expect(by['denied']!.evidence!.policy).toMatchObject({ policyId: 'aegis.release', ruleId: 'release-deny-agent-out-of-scope', outcome: 'DENY' });
    expect(by['healthy']!.evidence!.policy).toMatchObject({ ruleId: 'release-require-independent-approval', outcome: 'AWAIT_APPROVAL' });
    expect(by['healthy']!.outcomes).toMatchObject({ verifiedLiveOutcomes: 1, countedOutcomes: 1 });
    expect(by['failed-health']!.outcomes).toMatchObject({ verifiedLiveOutcomes: 0, recoveredLiveOutcomes: 1, countedOutcomes: 1 });
    expect(by['self-review']!.outcomes).toMatchObject({ verifiedLiveOutcomes: 0, countedOutcomes: 0 });
    for (const s of report.scenarios) expect(s.evidenceVerification, s.scenario).toMatchObject({ ok: true, signatures: 'verified_with_trusted_keys' });
  });

  it('an interactive rejection stops the release', async () => {
    const asked: string[] = [];
    const rejected = await runGovernedReleaseDemo({
      scenarios: ['healthy'], interactive: true,
      ask: async (q) => { asked.push(q); return 'n'; },
    });
    expect(asked).toHaveLength(1);
    expect(rejected.scenarios[0]).toMatchObject({ ok: true, finalState: 'denied', reasonCode: 'rejected_by_reviewer', provider: { appliedChanges: 0, version: '1.4.2' } });
  }, 120_000);
});
