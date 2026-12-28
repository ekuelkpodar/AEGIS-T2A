/**
 * A workflow approval that lasts and is bound to what was approved
 * (Enterprise M3; PLAN A5, A7).
 *
 * Approving a workflow used to change its status and nothing else, so an
 * approval could not be told from a workflow that never needed one, did not
 * name the plan it was given for, and never ran out. This records each
 * approval: who gave it, for which workflow, for which plan (by checksum),
 * until when, signed with the installation's key.
 *
 * An approval counts only while all of this holds, checked each time:
 * the signature verifies, it has not expired, the stored plan still has the
 * checksum that was approved, and the approver is not the person who asked.
 */
import { randomUUID } from 'node:crypto';
import { canonicalJson, sign, verifySignature } from '../core/crypto.js';
import { execute, queryAll, queryOne } from '../core/database.js';

/** How long an approval can be used. A workflow not finished by then needs a new one. */
export const WORKFLOW_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

export interface WorkflowApproval {
  approvalId: string;
  workflowId: string;
  planChecksum: string;
  approverId: string;
  rationale: string | null;
  createdAt: string;
  expiresAt: string;
}

const signedPart = (a: WorkflowApproval) => canonicalJson({
  approvalId: a.approvalId, workflowId: a.workflowId, planChecksum: a.planChecksum, approverId: a.approverId,
  decision: 'approved', createdAt: a.createdAt, expiresAt: a.expiresAt,
});

/** Record that `approverId` approved this workflow as its plan stands now. Returns null when the plan is not stored. */
export function recordWorkflowApproval(
  input: { workflowId: string; planId: string; approverId: string; rationale?: string | undefined }, now: Date = new Date(),
): WorkflowApproval | null {
  const plan = queryOne<{ checksum: string; risk_level: string }>('SELECT checksum, risk_level FROM plans WHERE plan_id = ?', [input.planId]);
  if (!plan) return null;
  const approval: WorkflowApproval = {
    approvalId: `apr_${randomUUID()}`, workflowId: input.workflowId, planChecksum: plan.checksum, approverId: input.approverId,
    rationale: input.rationale ?? null, createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + WORKFLOW_APPROVAL_TTL_MS).toISOString(),
  };
  execute(
    `INSERT INTO approvals (approval_id, workflow_id, step_id, risk_level, approver_id, approver_identity, decision, rationale,
       signature, created_at, expires_at, plan_checksum)
     VALUES (?, ?, NULL, ?, ?, ?, 'approved', ?, ?, ?, ?, ?)`,
    [approval.approvalId, approval.workflowId, plan.risk_level, approval.approverId, approval.approverId, approval.rationale,
      sign(signedPart(approval)), approval.createdAt, approval.expiresAt, approval.planChecksum],
  );
  return approval;
}

/** The approval this workflow can still use, or null. Reads stored state only. */
export function usableWorkflowApproval(workflowId: string, now: Date = new Date()): WorkflowApproval | null {
  const workflow = queryOne<{ plan_id: string; intent_id: string }>('SELECT plan_id, intent_id FROM workflows WHERE workflow_id = ?', [workflowId]);
  if (!workflow) return null;
  const plan = queryOne<{ checksum: string }>('SELECT checksum FROM plans WHERE plan_id = ?', [workflow.plan_id]);
  const requester = queryOne<{ user_id: string }>('SELECT user_id FROM intents WHERE intent_id = ?', [workflow.intent_id])?.user_id;
  if (!plan || !requester) return null;
  const rows = queryAll<Record<string, string | null>>(
    "SELECT * FROM approvals WHERE workflow_id = ? AND decision = 'approved' AND plan_checksum IS NOT NULL ORDER BY created_at DESC", [workflowId]);
  for (const row of rows) {
    const approval: WorkflowApproval = {
      approvalId: row['approval_id']!, workflowId: row['workflow_id']!, planChecksum: row['plan_checksum']!, approverId: row['approver_id']!,
      rationale: row['rationale'] ?? null, createdAt: row['created_at']!, expiresAt: row['expires_at']!,
    };
    if (approval.planChecksum !== plan.checksum) continue; // given for a plan that has since changed
    if (Date.parse(approval.expiresAt) <= now.getTime()) continue;
    if (approval.approverId === requester) continue; // nobody approves their own request
    if (!verifySignature(signedPart(approval), row['signature'] ?? '')) continue; // the row was edited
    return approval;
  }
  return null;
}
