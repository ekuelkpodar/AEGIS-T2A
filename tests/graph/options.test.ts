/**
 * Enterprise M6: release, defer and staged rollout set out from the one
 * reading recorded with a release. Statements and unknowns only; an
 * incomplete reading is never "nothing affected"; nothing is scored.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { compareOptions, OPTIONS_NOTE } from '../../src/graph/options.js';
import { upsertTarget } from '../../src/release/store.js';
import type { SimulationRecord } from '../../src/release/types.js';
import { startHarness, type Harness } from '../helpers/release-harness.js';

let h: Harness | undefined;
afterEach(async () => { await h?.close(); h = undefined; });

async function requested() {
  h = await startHarness('healthy');
  const at = h.clock.now.toISOString();
  upsertTarget({ tenantId: 'tenant-a', project: 'payments', service: 'checkout', environment: 'staging', owner: 'checkout-team', accountableTeam: 'platform', adapterId: 'synthetic', adapterVersion: '1',
    allowedArtifacts: [], dependencies: [{ service: 'billing-api', relation: 'calls', owner: 'billing-team', observedAt: at }], synthetic: true, businessService: 'Customer billing', sensitivity: 'CUI' }, at);
  return (await h.request()).operation;
}
const byOption = (c: ReturnType<typeof compareOptions>) => Object.fromEntries(c.options.map((o) => [o.option, o]));

describe('the three options for a release', () => {
  it('are set out from the reading recorded with the release, the same every time', async () => {
    const op = await requested();
    const c = compareOptions(op.plan, op.simulation);
    expect(c.schema).toBe('aegis.release-options/v1');
    expect(c.basedOn).toEqual({ graphDigest: op.simulation.reach!.graphDigest, readAt: op.simulation.reach!.readAt });
    expect(c.options.map((o) => o.option)).toEqual(['release', 'defer', 'staged']);
    expect(compareOptions(op.plan, op.simulation)).toEqual(c);
    const o = byOption(c);
    expect(o['release']!.statements).toEqual([
      'billing-api in staging goes from 1.4.2 to 1.5.0 in one step',
      'Recorded as relying on billing-api: checkout, invoice-worker',
      'Sensitivity recorded: checkout (CUI)',
      'Business services recorded among them: Customer billing',
      'Links not observed within 24 hours: invoice-worker',
      'Each of them meets the new version at the same moment',
      expect.stringMatching(/^Restoring the previous version: possible \(/),
    ]);
    // Everything the simulation and the reading did not know is carried, none dropped.
    for (const u of [...op.simulation.unknowns, ...op.simulation.reach!.unknowns]) expect(o['release']!.unknowns).toContain(u);
    expect(o['defer']!.statements[0]).toMatch(/^billing-api in staging stays on 1\.4\.2, observed healthy at /);
    expect(o['defer']!.unknowns).toContain('What waiting costs is not recorded: the registry holds no reason or deadline for this release');
    // No stages are recorded, so none is invented.
    expect(o['staged']).toMatchObject({ describable: false });
    expect(o['staged']!.statements).toEqual(['The registry records no stages for billing-api in staging: one target, changed in one step by its adapter']);
  });

  it('carry no number, rank or recommendation, and go to a person when anything is missing', async () => {
    const op = await requested();
    const c = compareOptions(op.plan, op.simulation);
    expect(c.note).toBe(OPTIONS_NOTE);
    expect(Object.keys(c).sort()).toEqual(['basedOn', 'needsReview', 'note', 'options', 'reviewReasons', 'schema']);
    for (const o of c.options) expect(Object.keys(o).sort()).toEqual(['describable', 'option', 'statements', 'unknowns']);
    // The note says nothing is scored; everything else must hold no such word.
    expect(JSON.stringify({ ...c, note: '' })).not.toMatch(/score|risk level|recommend(ed|ation)|"rank|safest|low impact|no impact/i);
    expect(c.needsReview).toBe(true);
    expect(c.reviewReasons).toContain('The reading of what relies on the service is not complete');
    expect(c.reviewReasons).toContain('A staged rollout cannot be described from the record');
  });

  it('an empty or missing reading is never "nothing is affected"', async () => {
    const op = await requested();
    const reach = op.simulation.reach!;
    const empty: SimulationRecord = { ...op.simulation, reach: { ...reach, visited: [], cycles: [], unknowns: [], complete: true } };
    const c = compareOptions(op.plan, empty);
    expect(byOption(c)['release']!.statements).toContain('No service is recorded as relying on billing-api; that is what the registry holds, not proof that none does');
    expect(byOption(c)['release']!.statements).not.toContain('Each of them meets the new version at the same moment');
    expect(c.needsReview).toBe(true); // a staged rollout still cannot be described

    const { reach: _gone, ...without } = op.simulation;
    const none = compareOptions(op.plan, without);
    expect(none.basedOn).toBeNull();
    expect(none.reviewReasons).toContain('The release carries no reading of what relies on the service');
    expect(byOption(none)['release']!.unknowns).toContain('What relies on this service was not recorded with this release');
    expect(JSON.stringify(none)).not.toMatch(/Recorded as relying|No service is recorded/);
  });

  it('says so when the previous version cannot be restored or the running one is not healthy', async () => {
    const op = await requested();
    const c = compareOptions(op.plan, { ...op.simulation, observed: { ...op.simulation.observed, health: 'unknown' }, recoveryFeasibility: { feasible: false, reason: 'Automatic restore was not requested' } });
    expect(c.reviewReasons).toEqual(expect.arrayContaining(['The previous version could not be restored automatically', 'The running version was observed unknown']));
    expect(byOption(c)['release']!.statements.at(-1)).toBe('Restoring the previous version: not possible automatically (Automatic restore was not requested)');
  });
});
