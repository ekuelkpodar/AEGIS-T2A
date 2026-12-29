/**
 * Enterprise M4: comparing a deployment a source host reports with the
 * commit the registry records for an approved artifact. The answers are
 * untrusted input.
 */
import { describe, expect, it } from 'vitest';
import { checkDeployment } from '../../src/release/deployment-check.js';

const COMMIT = 'a84d88e7554fc1fa21bcbc4efae3c782a70d2b9d';
const deployment = (over: Record<string, unknown> = {}) => ({ id: 42, sha: COMMIT, ref: 'v1.4.2', environment: 'staging', creator: { login: 'someone' }, ...over });
const statuses = [
  { id: 1, state: 'in_progress', created_at: '2026-12-01T10:01:00Z', description: 'ignored' },
  { id: 2, state: 'success', created_at: '2026-12-01T10:05:00Z' },
];

describe('checkDeployment', () => {
  it('matches when the deployment deployed the recorded commit, and reports the newest status by its own time', () => {
    // The newest is found by timestamp, whatever order the list came in.
    for (const list of [statuses, [...statuses].reverse()]) {
      expect(checkDeployment(COMMIT, 42, deployment(), list)).toEqual({
        outcome: 'matches', expectedCommit: COMMIT, deployedCommit: COMMIT, deploymentId: 42, environment: 'staging',
        latestStatus: { state: 'success', at: '2026-12-01T10:05:00.000Z' },
      });
    }
    // Upper-case hex from the host is the same commit; no status at all is reported as none.
    expect(checkDeployment(COMMIT, 42, deployment({ sha: COMMIT.toUpperCase() }), [])).toMatchObject({ outcome: 'matches', deployedCommit: COMMIT, latestStatus: null });
  });

  it('differs when it deployed another commit, and says which', () => {
    const other = 'b'.repeat(40);
    expect(checkDeployment(COMMIT, 42, deployment({ sha: other }), statuses)).toMatchObject({ outcome: 'differs', expectedCommit: COMMIT, deployedCommit: other });
  });

  it('is not a match when there is nothing to compare with, or the answer cannot be read', () => {
    expect(checkDeployment(undefined, 42, deployment(), statuses)).toEqual({ outcome: 'not_checked', reason: 'no_source_commit' });
    expect(checkDeployment('main', 42, deployment(), statuses)).toEqual({ outcome: 'not_checked', reason: 'no_source_commit' });
    for (const bad of [null, 'ok', [], {}, deployment({ sha: 'a84d88e' }), deployment({ sha: 7 }), deployment({ id: '42' }), deployment({ environment: 'x\ny' })]) {
      expect(checkDeployment(COMMIT, 42, bad, statuses), JSON.stringify(bad)).toEqual({ outcome: 'not_checked', reason: 'deployment_unreadable' });
    }
    // An answer about another deployment than the one asked for.
    expect(checkDeployment(COMMIT, 42, deployment({ id: 43 }), statuses)).toEqual({ outcome: 'not_checked', reason: 'wrong_deployment' });
    // One unreadable status could be the newest, so the list is not relied on.
    for (const bad of [null, {}, 'none', [...statuses, { state: 'success' }], [{ state: 'success', created_at: 'yesterday' }], [null]]) {
      expect(checkDeployment(COMMIT, 42, deployment(), bad), JSON.stringify(bad)).toEqual({ outcome: 'not_checked', reason: 'statuses_unreadable' });
    }
  });

  it('copies nothing free-form from the answers into its result', () => {
    const canary = 'CANARY-deploy-7781';
    const result = checkDeployment(COMMIT, 42,
      deployment({ description: canary, payload: { token: canary }, creator: { login: canary } }),
      [{ state: canary, created_at: '2026-12-01T10:05:00Z', description: canary, target_url: `https://example.invalid/${canary}` }]);
    expect(result).toMatchObject({ outcome: 'matches', latestStatus: { state: 'unknown' } });
    expect(JSON.stringify(result)).not.toContain('CANARY');
  });
});
