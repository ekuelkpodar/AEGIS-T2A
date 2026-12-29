/**
 * The workflow outbox (Enterprise M4; ADR 0003).
 *
 * Each change of a workflow's stored status adds a row to `workflow_outbox`
 * in the transaction that makes the change (database triggers, migration 34).
 * This module is the other half: taking rows and handing them to a consumer.
 *
 * What it gives, and what it does not:
 *  - a row is handed out at least once, and again if the consumer stops
 *    before it reports the row done. It is never promised exactly once;
 *  - rows of one workflow are handed out in order: a row is not handed out
 *    while an earlier row of the same workflow is undelivered;
 *  - a consumer holds a row under a short lease. The attempt number is its
 *    fencing token: a consumer whose lease ran out and whose row was taken
 *    again cannot mark the row done or failed;
 *  - no database lock is held while a consumer works on a row;
 *  - `consumeOnce` lets a consumer whose effect is a database write make that
 *    write once, however often the row is handed out. An effect outside the
 *    database can still happen twice; its receiver must dedupe on the row id.
 */
import { notHeldSql } from '../audit/legal-hold.js';
import { execute, queryOne, transaction } from '../core/database.js';

export interface OutboxEvent {
  /** Stable for the life of the row: `<workflow id>:<seq>`. What a receiver dedupes on. */
  id: string;
  workflowId: string;
  tenantId: string | null;
  seq: number;
  topic: string;
  payload: Record<string, unknown>;
  createdAt: string;
  /** Which handing-out this is, from 1. The fencing token for `markDelivered` and `markFailed`. */
  attempt: number;
}

export const OUTBOX_DEFAULT_LEASE_MS = 30_000;
const MAX_BACKOFF_MS = 5 * 60_000;

type Row = { outbox_id: string; workflow_id: string; tenant_id: string | null; seq: number; topic: string; payload: string; created_at: string; attempts: number };

/**
 * Take the oldest row that may be handed out, for `owner`, until `now + leaseMs`. Null when there is none.
 * A row may be handed out when it is undelivered, nobody holds it (or the holder's lease has run out), and
 * every earlier row of its workflow has been delivered.
 */
export function claimNextOutboxEvent(owner: string, options: { leaseMs?: number; now?: Date; topic?: string } = {}): OutboxEvent | null {
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const until = new Date(now.getTime() + (options.leaseMs ?? OUTBOX_DEFAULT_LEASE_MS)).toISOString();
  return transaction(() => {
    const row = queryOne<Row>(
      `SELECT o.outbox_id, o.workflow_id, o.tenant_id, o.seq, o.topic, o.payload, o.created_at, o.attempts
         FROM workflow_outbox o
        WHERE o.delivered_at IS NULL AND (o.claimed_until IS NULL OR o.claimed_until <= ?) AND (? IS NULL OR o.topic = ?)
          AND NOT EXISTS (SELECT 1 FROM workflow_outbox e WHERE e.workflow_id = o.workflow_id AND e.seq < o.seq AND e.delivered_at IS NULL)
        ORDER BY o.created_at, o.rowid LIMIT 1`,
      [nowIso, options.topic ?? null, options.topic ?? null]);
    if (!row) return null;
    execute('UPDATE workflow_outbox SET claimed_by = ?, claimed_until = ?, attempts = attempts + 1 WHERE outbox_id = ?', [owner, until, row.outbox_id]);
    let payload: Record<string, unknown> = {};
    try { payload = JSON.parse(row.payload) as Record<string, unknown>; } catch { /* a row that cannot be read is handed out empty rather than blocking its workflow */ }
    return {
      id: row.outbox_id, workflowId: row.workflow_id, tenantId: row.tenant_id, seq: row.seq, topic: row.topic, payload, createdAt: row.created_at, attempt: row.attempts + 1,
    };
  });
}

/** Report a row done. False when this consumer no longer holds it (its lease ran out and the row was taken again). */
export function markOutboxDelivered(event: Pick<OutboxEvent, 'id' | 'attempt'>, owner: string, now: Date = new Date()): boolean {
  return execute(
    'UPDATE workflow_outbox SET delivered_at = ?, claimed_until = NULL, last_error = NULL WHERE outbox_id = ? AND claimed_by = ? AND attempts = ? AND delivered_at IS NULL',
    [now.toISOString(), event.id, owner, event.attempt]).changes === 1;
}

/**
 * Report that a row could not be handled. It is handed out again after a wait that doubles with each attempt
 * (1 s, 2 s, 4 s ... at most 5 minutes). `code` is a short stable word; anything else is recorded as `failed`.
 */
export function markOutboxFailed(event: Pick<OutboxEvent, 'id' | 'attempt'>, owner: string, code: string, now: Date = new Date()): boolean {
  const wait = Math.min(1000 * 2 ** Math.min(event.attempt - 1, 20), MAX_BACKOFF_MS);
  return execute(
    'UPDATE workflow_outbox SET claimed_until = ?, last_error = ? WHERE outbox_id = ? AND claimed_by = ? AND attempts = ? AND delivered_at IS NULL',
    [new Date(now.getTime() + wait).toISOString(), /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : 'failed', event.id, owner, event.attempt]).changes === 1;
}

/**
 * Run `effect` unless `consumer` has already acted on this row. The mark and the effect are one transaction,
 * so an effect that is a database write happens once however often the row is handed out. Returns whether
 * it ran. `effect` must be synchronous and touch only the database.
 */
export function consumeOnce(consumer: string, event: Pick<OutboxEvent, 'id'>, effect: () => void, now: Date = new Date()): boolean {
  return transaction(() => {
    const fresh = execute('INSERT OR IGNORE INTO workflow_outbox_consumed (consumer, outbox_id, consumed_at) VALUES (?, ?, ?)', [consumer, event.id, now.toISOString()]).changes === 1;
    if (fresh) effect();
    return fresh;
  });
}

/**
 * Hand out rows one at a time to `handle` until none may be handed out, or `limit` rows were. A handler that
 * throws leaves its row to be handed out again later; the other workflows' rows go on.
 */
export async function drainOutbox(
  owner: string, handle: (event: OutboxEvent) => Promise<void> | void,
  options: { leaseMs?: number; limit?: number; topic?: string; now?: () => Date } = {},
): Promise<{ delivered: number; failed: number; lost: number }> {
  const now = options.now ?? (() => new Date());
  const counts = { delivered: 0, failed: 0, lost: 0 };
  for (let taken = 0; taken < (options.limit ?? 1000); taken++) {
    const event = claimNextOutboxEvent(owner, { now: now(), ...(options.leaseMs !== undefined ? { leaseMs: options.leaseMs } : {}), ...(options.topic !== undefined ? { topic: options.topic } : {}) });
    if (!event) break;
    try {
      await handle(event);
    } catch {
      if (markOutboxFailed(event, owner, 'handler_failed', now())) counts.failed += 1; else counts.lost += 1;
      continue;
    }
    // Not ours any more: the lease ran out while the handler worked, and someone else has the row.
    if (markOutboxDelivered(event, owner, now())) counts.delivered += 1; else counts.lost += 1;
  }
  return counts;
}

/** How many rows wait, and how old the oldest is. Read when asked. */
export function outboxBacklog(now: Date = new Date()): { undelivered: number; oldestSeconds: number } {
  const row = queryOne<{ n: number; oldest: string | null }>('SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM workflow_outbox WHERE delivered_at IS NULL')!;
  return { undelivered: row.n, oldestSeconds: row.oldest ? Math.max(0, Math.round((now.getTime() - Date.parse(row.oldest)) / 1000)) : 0 };
}

/**
 * Remove delivered rows older than `before`, with the marks consumers kept for them. The newest row of each
 * workflow always stays: it is what says which status was announced last, and its number is what the next
 * row's stable id follows from. Rows under a legal hold stay. Returns how many rows went.
 */
export function purgeDeliveredOutbox(before: Date): number {
  return transaction(() => {
    const old = `delivered_at IS NOT NULL AND delivered_at < ?
      AND seq < (SELECT MAX(l.seq) FROM workflow_outbox l WHERE l.workflow_id = workflow_outbox.workflow_id)
      AND ${notHeldSql('workflow_outbox.tenant_id')}`;
    execute(`DELETE FROM workflow_outbox_consumed WHERE outbox_id IN (SELECT outbox_id FROM workflow_outbox WHERE ${old})`, [before.toISOString()]);
    return execute(`DELETE FROM workflow_outbox WHERE ${old}`, [before.toISOString()]).changes;
  });
}
