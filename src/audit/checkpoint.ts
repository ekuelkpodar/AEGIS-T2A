/**
 * Signed checkpoints of the audit ledger (Enterprise M5).
 *
 * Verifying the chain shows a changed event and one removed from the middle.
 * It cannot show events removed from the end: the shorter chain is whole.
 * A checkpoint says how far the ledger went at a moment: how many events it
 * held, which was the last, and the chain hash after it. Kept somewhere other
 * than the database, it lets a later check say "the ledger still holds
 * everything it held then, in the same order".
 *
 * A checkpoint is signed with the installation's key, so it shows that this
 * installation made it. It does not by itself show who holds that key.
 */
import { z } from 'zod';
import { chainHash, signObject, verifyObjectSignature } from '../core/crypto.js';
import { queryOne, transaction } from '../core/database.js';

export interface AuditCheckpoint {
  version: 1;
  /** How many events the ledger held. */
  eventCount: number;
  /** The event written last, or null for an empty ledger. */
  lastEventId: string | null;
  /** The chain hash after that event: what the next event names as its predecessor. */
  headHash: string;
  takenAt: string;
  signature: string;
}

const EMPTY_HEAD = '0'.repeat(64);
type Row = { event_id: string; previous_event_hash: string; signature: string };

/** The ledger as it is now, counted and read under one write lock so that no event lands in between. */
export function takeAuditCheckpoint(now: Date = new Date()): AuditCheckpoint {
  const body = transaction(() => {
    const eventCount = queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM audit_events')!.n;
    const last = queryOne<Row>('SELECT event_id, previous_event_hash, signature FROM audit_events ORDER BY rowid DESC LIMIT 1');
    return {
      version: 1 as const, eventCount, lastEventId: last?.event_id ?? null,
      headHash: last ? chainHash(last.previous_event_hash, last.signature) : EMPTY_HEAD, takenAt: now.toISOString(),
    };
  });
  return { ...body, signature: signObject(body) };
}

export interface CheckpointCheck {
  /** True when the ledger still holds, in the same place, everything the checkpoint covers. */
  holds: boolean;
  problems: string[];
  /** Events written after the checkpoint. They are not covered by it. */
  eventsSince: number;
}

/**
 * Whether the ledger still holds what it held when the checkpoint was taken. This is about completeness up
 * to the checkpoint only. Whether each event is unchanged is what verifying the chain says.
 */
export function checkAgainstCheckpoint(input: unknown): CheckpointCheck {
  const cp = input as Partial<AuditCheckpoint> | null;
  if (!cp || typeof cp !== 'object' || cp.version !== 1 || !Number.isInteger(cp.eventCount) || (cp.eventCount as number) < 0
    || typeof cp.headHash !== 'string' || typeof cp.takenAt !== 'string' || typeof cp.signature !== 'string'
    || !(cp.lastEventId === null || typeof cp.lastEventId === 'string')) {
    return { holds: false, problems: ['This is not an audit checkpoint'], eventsSince: 0 };
  }
  const { signature, ...body } = cp as AuditCheckpoint;
  const canonical = { version: body.version, eventCount: body.eventCount, lastEventId: body.lastEventId, headHash: body.headHash, takenAt: body.takenAt };
  if (!verifyObjectSignature(canonical, signature)) {
    return { holds: false, problems: ['The checkpoint was not signed with a key of this installation, or was changed after it was signed'], eventsSince: 0 };
  }
  const count = queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM audit_events')!.n;
  if (count < body.eventCount) {
    return { holds: false, problems: [`The ledger holds ${count} event(s) and held ${body.eventCount} when the checkpoint was taken: events have been removed`], eventsSince: 0 };
  }
  const eventsSince = count - body.eventCount;
  if (body.eventCount === 0) return { holds: true, problems: [], eventsSince };
  const at = queryOne<Row>('SELECT event_id, previous_event_hash, signature FROM audit_events ORDER BY rowid ASC LIMIT 1 OFFSET ?', [body.eventCount - 1]);
  if (!at || at.event_id !== body.lastEventId || chainHash(at.previous_event_hash, at.signature) !== body.headHash) {
    return {
      holds: false, eventsSince,
      problems: [`Event number ${body.eventCount} is not the one the checkpoint names: events from before the checkpoint were removed, added or changed`],
    };
  }
  return { holds: true, problems: [], eventsSince };
}

/**
 * A checkpoint of one tenant's events: how far that tenant's own numbers had gone at a moment. It names no
 * other tenant and counts nothing of theirs, so it can be given to the tenant. Kept by the tenant, it lets a
 * later copy of its events be shown to reach at least that far.
 */
export interface TenantCheckpoint {
  version: 1;
  kind: 'tenant';
  tenantId: string;
  /** The highest number given to an event of this tenant; 0 when none is numbered. */
  tenantSeq: number;
  /** The event that carries that number, or null. */
  lastEventId: string | null;
  takenAt: string;
  signature: string;
}

/**
 * What `GET /audit/checkpoint` answers, for the API reference: how many events the installation's ledger held,
 * the last of them, the chain hash after it, when it was read, and a signature over those. A test parses the
 * server's real answer with it.
 */
export const AuditCheckpointAnswerSchema = z.object({
  checkpoint: z.object({
    version: z.literal(1), eventCount: z.number(), lastEventId: z.string().nullable(), headHash: z.string(), takenAt: z.string(), signature: z.string(),
  }).strict(),
}).strict();

/**
 * What `POST /audit/checkpoint/check` answers, for the API reference. Whatever is sent is answered with 200:
 * `holds` is false, with the problems found, for anything that is not a checkpoint the ledger still holds.
 * A test parses the server's real answers with it, for one that holds and two that do not.
 */
export const CheckpointCheckAnswerSchema = z.object({ holds: z.boolean(), problems: z.array(z.string()), eventsSince: z.number() }).strict();

/**
 * What `GET /tenant/audit/checkpoint` answers, for the API reference: the tenant's highest event number, the
 * event that carries it, when it was read, and a signature over those. A test parses the server's real answer
 * with it for a tenant that has numbered events; one with none (`tenantSeq` 0, `lastEventId` null) is described
 * from the type alone.
 */
export const TenantCheckpointAnswerSchema = z.object({
  checkpoint: z.object({
    version: z.literal(1), kind: z.literal('tenant'), tenantId: z.string(), tenantSeq: z.number(), lastEventId: z.string().nullable(),
    takenAt: z.string(), signature: z.string(),
  }).strict(),
}).strict();

export function takeTenantCheckpoint(tenantId: string, now: Date = new Date()): TenantCheckpoint {
  const last = queryOne<{ event_id: string; tenant_seq: number }>(
    'SELECT event_id, tenant_seq FROM audit_events WHERE tenant_id = ? AND tenant_seq IS NOT NULL ORDER BY tenant_seq DESC LIMIT 1', [tenantId]);
  const body = { version: 1 as const, kind: 'tenant' as const, tenantId, tenantSeq: last?.tenant_seq ?? 0, lastEventId: last?.event_id ?? null, takenAt: now.toISOString() };
  return { ...body, signature: signObject(body) };
}
