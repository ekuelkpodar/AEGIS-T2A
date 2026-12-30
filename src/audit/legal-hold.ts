/**
 * Legal holds (Enterprise M5; docs/enterprise/adr/0005-legal-holds-and-what-is-removed.md).
 *
 * A hold is a record on one tenant, or on the whole installation, that
 * this program's own removals pass over while it is in force. Placing and
 * releasing one are audit events, written before the hold changes.
 */
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { execute, queryAll, queryOne } from '../core/database.js';
import { ActorType, EventType } from '../core/types.js';
import { getAuditLedger } from './index.js';

export interface LegalHold {
  holdId: string;
  /** Null: the whole installation. */
  tenantId: string | null;
  reason: string;
  placedBy: string;
  placedAt: string;
  releasedBy: string | null;
  releasedAt: string | null;
}

const holdSchema = z.object({
  holdId: z.string(), tenantId: z.string().nullable(), reason: z.string(), placedBy: z.string(), placedAt: z.string(),
  releasedBy: z.string().nullable(), releasedAt: z.string().nullable(),
}).strict();
/** What `GET /audit/holds` answers, for the API reference. A test parses the server's real answer with it. */
export const LegalHoldsAnswerSchema = z.object({ holds: z.array(holdSchema) }).strict();
/** What placing a hold (201) and releasing one answer: the hold as it now stands. A null tenant means the whole installation. */
export const OneLegalHoldAnswerSchema = z.object({ hold: holdSchema }).strict();

export class LegalHoldError extends Error {
  constructor(public readonly code: 'not_found' | 'already_released' | 'invalid', message: string) { super(message); }
}

/**
 * SQL that is true for a row no hold in force covers. `tenantExpr` is an expression for the row's tenant, written
 * by this program and never taken from a request. A hold on the installation covers every row.
 */
export function notHeldSql(tenantExpr: string): string {
  return `NOT EXISTS (SELECT 1 FROM legal_holds h WHERE h.released_at IS NULL AND (h.tenant_id IS NULL OR h.tenant_id = ${tenantExpr}))`;
}

/** Whether a hold in force covers what belongs to this tenant (null: what belongs to no tenant). */
export function holdCovers(tenantId: string | null): boolean {
  return queryOne('SELECT 1 AS one FROM legal_holds WHERE released_at IS NULL AND (tenant_id IS NULL OR tenant_id = ?) LIMIT 1', [tenantId]) !== undefined;
}

const fromRow = (r: { hold_id: string; tenant_id: string | null; reason: string; placed_by: string; placed_at: string; released_by: string | null; released_at: string | null }): LegalHold => ({
  holdId: r.hold_id, tenantId: r.tenant_id, reason: r.reason, placedBy: r.placed_by, placedAt: r.placed_at, releasedBy: r.released_by, releasedAt: r.released_at,
});

export function listLegalHolds(options: { activeOnly?: boolean } = {}): LegalHold[] {
  return queryAll<Parameters<typeof fromRow>[0]>(`SELECT * FROM legal_holds ${options.activeOnly ? 'WHERE released_at IS NULL' : ''} ORDER BY placed_at, hold_id`).map(fromRow);
}

/** Places a hold. The audit event comes first: if the ledger cannot take it, no hold is placed. */
export async function placeLegalHold(input: { tenantId: string | null; reason: string; by: string }, now: Date = new Date()): Promise<LegalHold> {
  const reason = input.reason.trim();
  if (reason.length === 0 || reason.length > 500) throw new LegalHoldError('invalid', 'A hold needs a reason of at most 500 characters');
  const hold: LegalHold = { holdId: `hold_${randomUUID()}`, tenantId: input.tenantId, reason, placedBy: input.by, placedAt: now.toISOString(), releasedBy: null, releasedAt: null };
  // The reason is an administrator's free text and stays out of the ledger; the hold's id leads to it.
  await getAuditLedger().record({
    eventType: EventType.LEGAL_HOLD_PLACED, actorId: input.by, actorType: ActorType.USER, action: 'place_legal_hold',
    inputs: { holdId: hold.holdId, scope: input.tenantId === null ? 'installation' : 'tenant' }, success: true, ...(input.tenantId ? { tenantId: input.tenantId } : {}),
  });
  execute('INSERT INTO legal_holds (hold_id, tenant_id, reason, placed_by, placed_at) VALUES (?, ?, ?, ?, ?)', [hold.holdId, hold.tenantId, hold.reason, hold.placedBy, hold.placedAt]);
  return hold;
}

/** Releases a hold in force. The audit event comes first. A hold is never deleted. */
export async function releaseLegalHold(holdId: string, by: string, now: Date = new Date()): Promise<LegalHold> {
  const row = queryOne<Parameters<typeof fromRow>[0]>('SELECT * FROM legal_holds WHERE hold_id = ?', [holdId]);
  if (!row) throw new LegalHoldError('not_found', 'No such hold');
  if (row.released_at !== null) throw new LegalHoldError('already_released', 'The hold was released already');
  await getAuditLedger().record({
    eventType: EventType.LEGAL_HOLD_RELEASED, actorId: by, actorType: ActorType.USER, action: 'release_legal_hold',
    inputs: { holdId, scope: row.tenant_id === null ? 'installation' : 'tenant' }, success: true, ...(row.tenant_id ? { tenantId: row.tenant_id } : {}),
  });
  // Only a hold still in force: two releases at once leave one releaser on record.
  const done = execute('UPDATE legal_holds SET released_by = ?, released_at = ? WHERE hold_id = ? AND released_at IS NULL', [by, now.toISOString(), holdId]);
  if (done.changes === 0) throw new LegalHoldError('already_released', 'The hold was released already');
  return fromRow({ ...row, released_by: by, released_at: now.toISOString() });
}
