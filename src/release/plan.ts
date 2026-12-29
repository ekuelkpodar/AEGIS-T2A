/**
 * The plan digest and the human-readable diff (Enterprise M1).
 *
 * The digest is SHA-256 over the plan's canonical JSON (RFC 8785, the same
 * serializer the audit ledger uses). An approval names this digest, so any
 * change to the plan needs a new review.
 */

import { canonicalJson, sha256 } from '../core/crypto.js';
import type { ReleasePlan } from './types.js';

export function planDigest(plan: ReleasePlan): string {
  return `sha256:${sha256(canonicalJson(plan))}`;
}

/** Before and after, one line per thing that changes, then what does not change. */
export function describePlan(plan: ReleasePlan): string[] {
  const { target, artifact, preconditions: pre, recovery } = plan;
  const lines = [
    `Target: ${target.service} in ${target.environment} (project ${plan.project}, tenant ${plan.tenantId}, owner ${target.owner})`,
    ...plan.expectedEffects.map((e) => `Change ${e.field}: ${e.before} -> ${e.after}`),
    ...(plan.sourceCommit ? [`Source commit recorded for the artifact: ${plan.sourceCommit}`] : []),
    ...(plan.sourceRepository ? [`Source repository recorded for the target: ${plan.sourceRepository.provider} ${plan.sourceRepository.owner}/${plan.sourceRepository.repo}`] : []),
    ...(plan.deploymentId === undefined ? [] : [plan.sourceCommit && plan.sourceRepository
      ? `After verification: read deployment ${plan.deploymentId} (named by the requester) from the source repository and compare the commit it deployed with the recorded source commit; a different commit sends this to manual review`
      : `Deployment ${plan.deploymentId} was named by the requester and cannot be compared: the registry records no ${plan.sourceCommit ? 'source repository for the target' : 'source commit for the artifact'}`]),
    `Precondition: the service is still at version ${pre.currentVersion}, revision ${pre.currentRevision} (observed ${pre.observedAt})`,
    `Verify: version ${plan.verification.expectedVersion} is running and healthy within ${plan.verification.windowMs} ms`,
    recovery.authorized
      ? `If unhealthy: restore ${recovery.restoreArtifact.version}${recovery.feasible ? '' : ' (NOT FEASIBLE: see limitations)'}`
      : 'If unhealthy: no automatic restore; the operation fails and a person decides',
    ...recovery.limitations.map((l) => `Recovery limitation: ${l}`),
    `Requested by ${plan.requesterId} through agent ${plan.agentId}, using adapter ${plan.adapter.id}@${plan.adapter.version}`,
    `Estimated cost: ${plan.estimatedCost.amountMinor} ${plan.estimatedCost.currency} minor units (${plan.estimatedCost.basis}); ceiling ${plan.costCeiling.amountMinor}`,
    `Policy ${plan.policy.policyId} revision ${plan.policy.revision}; plan expires ${plan.expiresAt}`,
    'Unchanged: configuration, data, other services and other environments',
  ];
  if (artifact.digest === pre.currentDigest) lines.push('Note: the artifact is already the running one; applying it changes nothing');
  return lines;
}
