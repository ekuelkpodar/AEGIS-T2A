/**
 * Workflows the native engine holds (Enterprise M4), for one of two reasons:
 * - a write was sent and how it ended is not known; it waits for a person's resolution
 *   (WorkflowEngine.resolveUncertainStep);
 * - a write completed and its audit record could not be written; it waits to be resumed, which
 *   writes the record first.
 */

import { queryAll, queryOne } from '../core/database.js';

export interface HeldWorkflow {
  workflowId: string;
  intentId: string;
  planId: string;
  /** Why it is held, which also says what ends the hold: a resolution, or a resume. */
  reason: 'unknown_outcome' | 'audit_record_missing';
  /** The step whose outcome is not known, or whose audit record is missing. */
  stepId: string;
  /** The attempt that has no known end, and when it was sent. Null if its row is missing, or the audit record is. */
  attempt: number | null;
  /** When that attempt was sent; for a missing audit record, when the workflow was held. */
  heldSince: string | null;
  error: string;
}

/**
 * The held workflows the caller may see, newest first, `limit` at most. The limit is applied after `visible`,
 * so another tenant's held workflows cannot push the caller's own off the list.
 */
export function listHeldWorkflows(visible: (w: HeldWorkflow) => boolean = () => true, limit: number = 200): HeldWorkflow[] {
  return queryAll<{ workflow_id: string; intent_id: string; plan_id: string; step_id: string; error: string; attempt: number | null; held_since: string | null; updated_at: string }>(
    `SELECT w.workflow_id, w.intent_id, w.plan_id, w.current_step_id AS step_id, w.error, a.attempt, a.started_at AS held_since, w.updated_at
       FROM workflows w
       LEFT JOIN step_attempts a ON a.workflow_id = w.workflow_id AND a.step_id = w.current_step_id AND a.state IN ('running', 'uncertain')
      WHERE w.status = 'paused' AND (w.error LIKE 'outcome_uncertain:%' OR w.error LIKE 'evidence_not_recorded:%')
      ORDER BY w.updated_at DESC`,
  ).map((r): HeldWorkflow => {
    const missing = r.error.startsWith('evidence_not_recorded:');
    return {
      workflowId: r.workflow_id, intentId: r.intent_id, planId: r.plan_id, reason: missing ? 'audit_record_missing' : 'unknown_outcome', stepId: r.step_id,
      attempt: missing ? null : r.attempt, heldSince: missing ? r.updated_at : r.held_since, error: r.error,
    };
  }).filter(visible).slice(0, limit);
}

/** The id of a workflow of this plan that is held, for either reason, if there is one. */
export function heldWorkflowOfPlan(planId: string): string | null {
  return queryOne<{ workflow_id: string }>(
    "SELECT workflow_id FROM workflows WHERE plan_id = ? AND status = 'paused' AND (error LIKE 'outcome_uncertain:%' OR error LIKE 'evidence_not_recorded:%') ORDER BY updated_at DESC LIMIT 1", [planId],
  )?.workflow_id ?? null;
}

/**
 * How many workflows of the whole installation are held for an unknown outcome, for how many seconds the
 * longest-held of those has been, and how many are held for a missing audit record.
 */
export function heldWorkflowStats(now: Date = new Date()): { held: number; oldestSeconds: number; auditRecordMissing: number } {
  const row = queryOne<{ held: number; oldest: string | null }>(
    "SELECT COUNT(*) AS held, MIN(updated_at) AS oldest FROM workflows WHERE status = 'paused' AND error LIKE 'outcome_uncertain:%'",
  );
  const oldest = row?.oldest ? Date.parse(row.oldest) : NaN;
  const missing = queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM workflows WHERE status = 'paused' AND error LIKE 'evidence_not_recorded:%'")?.n ?? 0;
  return { held: row?.held ?? 0, oldestSeconds: Number.isFinite(oldest) ? Math.max(0, Math.floor((now.getTime() - oldest) / 1000)) : 0, auditRecordMissing: missing };
}
