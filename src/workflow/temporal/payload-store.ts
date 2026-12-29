/**
 * Workflow Payload Store (Claim-Check Pattern)
 */

import { notHeldSql } from '../../audit/legal-hold.js';
import { execute, queryOne } from '../../core/database.js';
import { generateId } from '../../core/ids.js';
import type { PlanManifest } from '../../core/types.js';

export interface PayloadRecord {
  payloadId: string;
  planId: string;
  intentId: string;
  payloadJson: string;
  sizeBytes: number;
  createdAt: string;
  expiresAt?: string;
}

/** A payload is its plan's tenant's. */
const NOT_HELD = notHeldSql('(SELECT p.tenant_id FROM plans p WHERE p.plan_id = workflow_payloads.plan_id)');

export function savePlanPayload(
  plan: PlanManifest,
  expiresAt?: string
): string {
  const payloadId = generateId();
  const payloadJson = JSON.stringify(plan);
  const sizeBytes = Buffer.byteLength(payloadJson, 'utf8');
  const createdAt = new Date().toISOString();

  execute(
    `INSERT INTO workflow_payloads
     (payload_id, plan_id, intent_id, payload_json, size_bytes, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      payloadId,
      plan.planId,
      plan.intentId,
      payloadJson,
      sizeBytes,
      createdAt,
      expiresAt ?? defaultExpiry(createdAt),
    ]
  );

  return payloadId;
}

const DEFAULT_PAYLOAD_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

function defaultExpiry(createdAt: string): string {
  return new Date(new Date(createdAt).getTime() + DEFAULT_PAYLOAD_TTL_MS).toISOString();
}

export function loadPlanPayload(payloadId: string): PlanManifest | null {
  const row = queryOne<PayloadRecord>(
    `SELECT payload_id AS payloadId, plan_id AS planId, intent_id AS intentId,
            payload_json AS payloadJson, size_bytes AS sizeBytes,
            created_at AS createdAt, expires_at AS expiresAt
     FROM workflow_payloads
     WHERE payload_id = ?`,
    [payloadId]
  );

  if (!row) return null;

  if (row.expiresAt && new Date(row.expiresAt).getTime() <= Date.now()) {
    // Expired either way; under a legal hold the row is only not removed.
    execute(`DELETE FROM workflow_payloads WHERE payload_id = ? AND ${NOT_HELD}`, [payloadId]);
    return null;
  }

  return JSON.parse(row.payloadJson) as PlanManifest;
}

/**
 * Delete all expired payloads that no legal hold covers. Returns the number of rows removed.
 * Intended to run on a periodic maintenance schedule.
 */
export function purgeExpiredPayloads(): number {
  const result = execute(
    `DELETE FROM workflow_payloads WHERE expires_at IS NOT NULL AND expires_at <= ? AND ${NOT_HELD}`,
    [new Date().toISOString()]
  );
  return Number(result.changes ?? 0);
}
