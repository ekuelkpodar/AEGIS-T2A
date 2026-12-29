/**
 * Compare a deployment, as a source host reports it, with the source commit
 * the registry records for an approved artifact.
 *
 * The two answers come from outside and are treated as untrusted: only the
 * fields named here are read, each is held to its shape, and nothing from
 * them is copied into the result except a commit id, a status from a fixed
 * list, an environment name of a bounded shape and timestamps. An answer
 * that cannot be read is never a match.
 */
import { z } from 'zod';

const COMMIT = /^[0-9a-f]{40}$/;
/** The deployment status states GitHub's REST API documents. Anything else is reported as `unknown`. */
export const DEPLOYMENT_STATES = ['error', 'failure', 'inactive', 'in_progress', 'queued', 'pending', 'success'] as const;
export type DeploymentState = (typeof DEPLOYMENT_STATES)[number] | 'unknown';

const DeploymentAnswer = z.object({
  id: z.number().int().positive(),
  sha: z.string().regex(/^[0-9a-fA-F]{40}$/),
  environment: z.string().regex(/^[A-Za-z0-9 ._/-]{1,100}$/).optional(),
});
const StatusAnswer = z.object({ state: z.string().max(40), created_at: z.string().datetime({ offset: true }) });

export type DeploymentCheck =
  | {
    outcome: 'matches' | 'differs';
    /** The commit the registry records for the approved artifact. */
    expectedCommit: string;
    /** The commit the source host says the deployment deployed. */
    deployedCommit: string;
    deploymentId: number;
    environment: string | null;
    /** The newest status by its own timestamp, or null when the deployment has none. */
    latestStatus: { state: DeploymentState; at: string } | null;
  }
  | {
    outcome: 'not_checked';
    reason:
      | 'no_source_commit' | 'no_source_repository' // the registry records nothing to compare with, or nowhere to read
      | 'reader_not_configured' // this installation has no way to make the two reads
      | 'read_refused' | 'read_failed' // a read was not allowed, or did not succeed
      | 'deployment_unreadable' | 'statuses_unreadable' | 'wrong_deployment';
    /** A stable code for a read that was refused or failed. Never text from the source host. */
    code?: string;
  };

/** What the two reads returned, as received, or why there is nothing to compare. */
export type DeploymentReads = { deployment: unknown; statuses: unknown } | { failed: 'read_refused' | 'read_failed'; code: string };
/**
 * Makes the two reads for one operation. It is given no parameters to pass on: it takes the repository and
 * the deployment id from the operation's stored plan.
 */
export type DeploymentReader = (tenantId: string, operationId: string) => Promise<DeploymentReads>;

/**
 * `deployment` and `statuses` are the bodies of the two reads, as received. `deploymentId` is the one that was
 * asked for: an answer about another deployment is not used.
 */
export function checkDeployment(sourceCommit: string | undefined, deploymentId: number, deployment: unknown, statuses: unknown): DeploymentCheck {
  if (sourceCommit === undefined || !COMMIT.test(sourceCommit)) return { outcome: 'not_checked', reason: 'no_source_commit' };
  const d = DeploymentAnswer.safeParse(deployment);
  if (!d.success) return { outcome: 'not_checked', reason: 'deployment_unreadable' };
  if (d.data.id !== deploymentId) return { outcome: 'not_checked', reason: 'wrong_deployment' };
  const list = z.array(z.unknown()).max(1000).safeParse(statuses);
  if (!list.success) return { outcome: 'not_checked', reason: 'statuses_unreadable' };
  const read = list.data.map((s) => StatusAnswer.safeParse(s));
  // One status that cannot be read could be the newest: the list as a whole is then not relied on.
  if (read.some((s) => !s.success)) return { outcome: 'not_checked', reason: 'statuses_unreadable' };
  const newest = read.map((s) => s.data!).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
  const deployedCommit = d.data.sha.toLowerCase();
  return {
    outcome: deployedCommit === sourceCommit ? 'matches' : 'differs',
    expectedCommit: sourceCommit,
    deployedCommit,
    deploymentId: d.data.id,
    environment: d.data.environment ?? null,
    latestStatus: newest
      ? { state: (DEPLOYMENT_STATES as readonly string[]).includes(newest.state) ? (newest.state as DeploymentState) : 'unknown', at: new Date(newest.created_at).toISOString() }
      : null,
  };
}
