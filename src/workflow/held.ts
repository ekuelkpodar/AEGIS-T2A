/**
 * Workflows the native engine holds because a write was sent and how it ended is not known
 * (Enterprise M4). They wait for a person's resolution; see WorkflowEngine.resolveUncertainStep.
 */

import { queryAll, queryOne } from '../core/database.js';

export interface HeldWorkflow {
  workflowId: string;
  intentId: string;
  planId: string;
  /** The step whose outcome is not known. */
  stepId: string;
  /** The attempt that has no known end, and when it was sent. Null if its row is missing. */
  attempt: number | null;
  heldSince: string | null;
  error: string;
}

/**
 * The held workflows the caller may see, newest first, `limit` at most. The limit is applied after `visible`,
 * so another tenant's held workflows cannot push the caller's own off the list.
 */
export function listHeldWorkflows(visible: (w: HeldWorkflow) => boolean = () => true, limit: number = 200): HeldWorkflow[] {
  return queryAll<{ workflow_id: string; intent_id: string; plan_id: string; step_id: string; error: string; attempt: number | null; held_since: string | null }>(
    `SELECT w.workflow_id, w.intent_id, w.plan_id, w.current_step_id AS step_id, w.error, a.attempt, a.started_at AS held_since
       FROM workflows w
       LEFT JOIN step_attempts a ON a.workflow_id = w.workflow_id AND a.step_id = w.current_step_id AND a.state IN ('running', 'uncertain')
      WHERE w.status = 'paused' AND w.error LIKE 'outcome_uncertain:%'
      ORDER BY w.updated_at DESC`,
  ).map((r) => ({ workflowId: r.workflow_id, intentId: r.intent_id, planId: r.plan_id, stepId: r.step_id, attempt: r.attempt, heldSince: r.held_since, error: r.error })).filter(visible).slice(0, limit);
}

/** The id of a workflow of this plan that is held for a write with an unknown outcome, if there is one. */
export function heldWorkflowOfPlan(planId: string): string | null {
  return queryOne<{ workflow_id: string }>(
    "SELECT workflow_id FROM workflows WHERE plan_id = ? AND status = 'paused' AND error LIKE 'outcome_uncertain:%' ORDER BY updated_at DESC LIMIT 1", [planId],
  )?.workflow_id ?? null;
}

/** How many workflows of the whole installation are held, and for how many seconds the longest-held one has been. */
export function heldWorkflowStats(now: Date = new Date()): { held: number; oldestSeconds: number } {
  const row = queryOne<{ held: number; oldest: string | null }>(
    "SELECT COUNT(*) AS held, MIN(updated_at) AS oldest FROM workflows WHERE status = 'paused' AND error LIKE 'outcome_uncertain:%'",
  );
  const oldest = row?.oldest ? Date.parse(row.oldest) : NaN;
  return { held: row?.held ?? 0, oldestSeconds: Number.isFinite(oldest) ? Math.max(0, Math.floor((now.getTime() - oldest) / 1000)) : 0 };
}
