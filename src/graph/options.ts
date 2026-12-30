/**
 * Release, defer and staged rollout set side by side for one release
 * (Enterprise M6), from the one reading recorded with its simulation.
 *
 * Statements, their reasons and what is not known: no number, no ranking, no
 * recommendation. An incomplete reading never reads as "nothing is affected",
 * and anything missing sends the comparison to a person. It decides nothing:
 * the policy decision on the release is made elsewhere and is not touched.
 */
import { z } from 'zod';
import type { ReleasePlan, SimulationRecord } from '../release/types.js';

export type ReleaseOption = 'release' | 'defer' | 'staged';

export interface OptionView {
  option: ReleaseOption;
  /** Whether the record holds enough to describe this option at all. */
  describable: boolean;
  statements: string[];
  unknowns: string[];
}

export interface OptionComparison {
  schema: 'aegis.release-options/v1';
  /** The reading every option was set out from; null when the release carries none. */
  basedOn: { graphDigest: string; readAt: string } | null;
  needsReview: boolean;
  reviewReasons: string[];
  options: OptionView[];
  note: string;
}

/**
 * What `GET /operations/:operationId/options` answers, for the API reference. Nothing in it scores, ranks or
 * recommends an option, and there is no field for that. A test parses the server's real answer with it.
 */
export const OptionsAnswerSchema = z.object({
  operationId: z.string(),
  planDigest: z.string(),
  comparison: z.object({
    schema: z.literal('aegis.release-options/v1'),
    basedOn: z.object({ graphDigest: z.string(), readAt: z.string() }).strict().nullable(),
    needsReview: z.boolean(),
    reviewReasons: z.array(z.string()),
    options: z.array(z.object({
      option: z.enum(['release', 'defer', 'staged']),
      describable: z.boolean(),
      statements: z.array(z.string()),
      unknowns: z.array(z.string()),
    }).strict()),
    note: z.string(),
  }).strict(),
}).strict();

export const OPTIONS_NOTE =
  'These are statements from what the registry recorded when the release was requested, with what is not known. '
  + 'Nothing here is scored or ranked, no option is recommended, and none of it changes the policy decision on the release.';

const list = (names: string[]): string => names.join(', ');

export function compareOptions(plan: Pick<ReleasePlan, 'target' | 'artifact'>, simulation: SimulationRecord): OptionComparison {
  const { service, environment } = plan.target;
  const reach = simulation.reach;
  const reviewReasons: string[] = [];
  const reachUnknowns = reach ? [...reach.unknowns] : ['What relies on this service was not recorded with this release'];

  const relying: string[] = [];
  if (!reach) {
    reviewReasons.push('The release carries no reading of what relies on the service');
  } else {
    const names = reach.visited.map((v) => v.service);
    relying.push(names.length > 0
      ? `Recorded as relying on ${service}: ${list(names)}`
      : `No service is recorded as relying on ${service}; that is what the registry holds, not proof that none does`);
    const labelled = reach.visited.filter((v) => v.sensitivities.length > 0);
    if (labelled.length > 0) relying.push(`Sensitivity recorded: ${labelled.map((v) => `${v.service} (${list(v.sensitivities)})`).join('; ')}`);
    const business = [...new Set(reach.visited.flatMap((v) => v.businessServices))].sort();
    if (business.length > 0) relying.push(`Business services recorded among them: ${list(business)}`);
    const stale = reach.visited.filter((v) => v.freshness !== 'fresh').map((v) => v.service);
    if (stale.length > 0) relying.push(`Links not observed within ${reach.freshHours} hours: ${list(stale)}`);
    if (reach.cycles.length > 0) relying.push(`Services that depend on each other in a circle: ${reach.cycles.map(list).join('; ')}`);
    if (!reach.complete) reviewReasons.push('The reading of what relies on the service is not complete');
    if (reach.unknowns.length > 0) reviewReasons.push(`${reach.unknowns.length} thing(s) about what relies on the service are not known`);
  }
  if (!simulation.recoveryFeasibility.feasible) reviewReasons.push('The previous version could not be restored automatically');
  if (simulation.observed.health !== 'healthy') reviewReasons.push(`The running version was observed ${simulation.observed.health}`);

  const release: OptionView = {
    option: 'release', describable: true,
    statements: [
      `${service} in ${environment} goes from ${simulation.observed.version} to ${plan.artifact.version} in one step`,
      ...relying,
      ...(reach && reach.visited.length > 0 ? ['Each of them meets the new version at the same moment'] : []),
      `Restoring the previous version: ${simulation.recoveryFeasibility.feasible ? 'possible' : 'not possible automatically'} (${simulation.recoveryFeasibility.reason})`,
    ],
    unknowns: [...simulation.unknowns, ...reachUnknowns],
  };
  const defer: OptionView = {
    option: 'defer', describable: true,
    statements: [
      `${service} in ${environment} stays on ${simulation.observed.version}, observed ${simulation.observed.health} at ${simulation.observed.observedAt}`,
      'Nothing recorded as relying on it changes',
    ],
    unknowns: [
      'What waiting costs is not recorded: the registry holds no reason or deadline for this release',
      'Whether the running version stays healthy while the release waits',
      `The plan expires; a later request is planned and read afresh, and what relies on ${service} may differ by then`,
    ],
  };
  const staged: OptionView = {
    option: 'staged', describable: false,
    statements: [`The registry records no stages for ${service} in ${environment}: one target, changed in one step by its adapter`],
    unknowns: [
      'Which part of the traffic or which instances a first stage would cover',
      'Which of the services recorded as relying on it a first stage would reach',
      ...reachUnknowns,
    ],
  };
  reviewReasons.push('A staged rollout cannot be described from the record');

  return {
    schema: 'aegis.release-options/v1',
    basedOn: reach ? { graphDigest: reach.graphDigest, readAt: reach.readAt } : null,
    needsReview: reviewReasons.length > 0,
    reviewReasons,
    options: [release, defer, staged],
    note: OPTIONS_NOTE,
  };
}
