import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AuditLedger } from '../../src/audit/index.js';
import { resetConfig } from '../../src/core/config.js';
import { execute, closeDatabase, runMigrations } from '../../src/core/database.js';
import { ActorType, EventType } from '../../src/core/types.js';

const dbPath = join(tmpdir(), `aegis-ledger-record-${randomUUID()}.db`);
let saved: string | undefined;

beforeAll(() => {
  saved = process.env['DATABASE_PATH'];
  process.env['DATABASE_PATH'] = dbPath;
  resetConfig();
  runMigrations();
});

afterAll(() => {
  closeDatabase();
  if (saved === undefined) delete process.env['DATABASE_PATH'];
  else process.env['DATABASE_PATH'] = saved;
  resetConfig();
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
  }
});

describe('AuditLedger.record', () => {
  it('persists events with every column and keeps the chain valid', async () => {
    const ledger = new AuditLedger();
    await ledger.initialize();

    const first = await ledger.record({
      eventType: EventType.APPROVAL_DENIED,
      workflowId: 'wfl-1',
      actorId: 'alice',
      actorType: ActorType.USER,
      action: 'self_approval_refused',
      inputs: { decision: 'approved' },
      success: false,
    });
    const second = await ledger.record({
      eventType: EventType.APPROVAL_GRANTED,
      workflowId: 'wfl-1',
      actorId: 'bob',
      actorType: ActorType.USER,
      action: 'approve_workflow',
      inputs: { decision: 'approved' },
      success: true,
      durationMs: 5,
    });

    const stored = await ledger.getEvent(first.eventId);
    expect(stored).toMatchObject({ actorId: 'alice', action: 'self_approval_refused', success: false });
    expect(stored?.signature).toBe(first.signature);
    expect(second.previousEventHash).not.toBe(first.previousEventHash);

    const chain = await ledger.verifyChain();
    expect(chain).toEqual({ valid: true, errors: [], eventsChecked: 2 });
  });

  it('verification catches a field edited in place, which the chain of signatures alone does not', async () => {
    const ledger = new AuditLedger();
    await ledger.initialize();
    const event = await ledger.record({
      eventType: EventType.APPROVAL_DENIED, workflowId: 'wfl-2', actorId: 'carol', actorType: ActorType.USER,
      action: 'reject_workflow', inputs: { decision: 'rejected' }, success: true,
    });
    expect((await ledger.verifyChain()).valid).toBe(true);

    // Each of these leaves the signature and the chain links untouched.
    const edits: Array<[string, unknown, unknown]> = [
      ['actor_id', 'mallory', 'carol'], ['action', 'approve_workflow', 'reject_workflow'], ['success', 0, 1],
      ['event_type', 'approval_granted', 'approval_denied'], ['policy_decision', 'aegis.step/step-allow-read/ALLOW', null], ['tenant_id', 'other', null],
    ];
    for (const [column, forged, original] of edits) {
      execute(`UPDATE audit_events SET ${column} = ? WHERE event_id = ?`, [forged, event.eventId]);
      const broken = await ledger.verifyChain();
      expect(broken.valid, column).toBe(false);
      expect(broken.errors, column).toEqual([`Signature does not verify at event ${event.eventId}: its stored fields were changed after it was written`]);
      execute(`UPDATE audit_events SET ${column} = ? WHERE event_id = ?`, [original, event.eventId]);
      expect((await ledger.verifyChain()).valid, `${column} restored`).toBe(true);
    }

    // A tenant is told about its own altered events by id, and about others only by count.
    execute("UPDATE audit_events SET tenant_id = 'acme' WHERE event_id = ?", [event.eventId]);
    const own = await ledger.verifyChain(undefined, undefined, 'acme');
    expect(own.errors).toEqual([`Signature does not verify at event ${event.eventId}: its stored fields were changed after it was written`]);
    const other = await ledger.verifyChain(undefined, undefined, 'globex');
    expect(other).toMatchObject({ valid: false, errors: ['1 event(s) outside your tenant no longer verify'], tenantEvents: 0 });
    execute('UPDATE audit_events SET tenant_id = NULL WHERE event_id = ?', [event.eventId]);
  });
});
