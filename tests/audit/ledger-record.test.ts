import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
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

/** What someone with write access to the database file would do first: the tests below then change events. */
const dropAppendOnlyTriggers = () => { execute('DROP TRIGGER IF EXISTS audit_events_no_update'); execute('DROP TRIGGER IF EXISTS audit_events_no_delete'); };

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
    dropAppendOnlyTriggers();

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

  it('verifies a part of the chain between two events, and says when the link into it could not be checked', async () => {
    const ledger = new AuditLedger();
    await ledger.initialize();
    const total = (await ledger.verifyChain()).eventsChecked;
    const made = [];
    for (let i = 0; i < 5; i++) {
      made.push(await ledger.record({
        eventType: EventType.APPROVAL_GRANTED, workflowId: 'wfl-range', actorId: `user-${i}`, actorType: ActorType.USER,
        action: 'approve_workflow', inputs: { n: i }, success: true, ...(i === 3 ? { tenantId: 'acme' } : {}),
      }));
      await new Promise((resolve) => setTimeout(resolve, 2)); // the chain is read in time order
    }
    const [e0, e1, e2, e3, e4] = made.map((e) => e.eventId);

    // Until this change the two arguments were ignored and the whole chain was always checked.
    expect(await ledger.verifyChain(e1, e3)).toEqual({ valid: true, errors: [], eventsChecked: 3, range: { from: e1, to: e3, entryLinkChecked: false } });
    expect(await ledger.verifyChain(e2)).toMatchObject({ valid: true, eventsChecked: 3, range: { from: e2, to: e4 } });
    expect(await ledger.verifyChain(undefined, e1)).toMatchObject({ valid: true, eventsChecked: total + 2, range: { to: e1, entryLinkChecked: true } });
    expect(await ledger.verifyChain(e2, e2)).toMatchObject({ valid: true, eventsChecked: 1 });

    // An event edited inside the part is found; one outside it is not this part's business.
    dropAppendOnlyTriggers();
    execute("UPDATE audit_events SET actor_id = 'mallory' WHERE event_id = ?", [e2]);
    expect((await ledger.verifyChain(e1, e3)).errors).toEqual([`Signature does not verify at event ${e2}: its stored fields were changed after it was written`]);
    expect((await ledger.verifyChain(e3, e4)).valid).toBe(true);
    expect((await ledger.verifyChain()).valid).toBe(false);
    execute("UPDATE audit_events SET actor_id = 'user-2' WHERE event_id = ?", [e2]);

    // Not there, the wrong way round, or another tenant's: nothing is checked and it is not valid.
    expect(await ledger.verifyChain('evt_missing', e3)).toEqual({ valid: false, errors: ['Start event not found'], eventsChecked: 0 });
    expect(await ledger.verifyChain(e1, 'evt_missing')).toEqual({ valid: false, errors: ['End event not found'], eventsChecked: 0 });
    expect(await ledger.verifyChain(e3, e1)).toEqual({ valid: false, errors: ['The end event comes before the start event'], eventsChecked: 0 });
    expect(await ledger.verifyChain(e1, e3, 'acme')).toEqual({ valid: false, errors: ['Start event not found'], eventsChecked: 0, tenantEvents: 0 });
    expect(await ledger.verifyChain(e3, e3, 'acme')).toMatchObject({ valid: true, eventsChecked: 1, tenantEvents: 1, range: { from: e3, to: e3 } });
    expect(e0).toBeDefined();
  });

  it('keeps the chain in the order events were written, also when the clock steps back or two events share a millisecond', async () => {
    const ledger = new AuditLedger();
    await ledger.initialize();
    const record = (l: AuditLedger, n: number) => l.record({
      eventType: EventType.APPROVAL_GRANTED, workflowId: 'wfl-clock', actorId: `user-${n}`, actorType: ActorType.USER, action: 'approve_workflow', inputs: { n }, success: true,
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2030-01-01T12:00:00.000Z'));
      const a = await record(ledger, 1);
      const b = await record(ledger, 2); // the same millisecond
      vi.setSystemTime(new Date('2030-01-01T11:00:00.000Z')); // the clock was set back an hour
      const c = await record(ledger, 3);
      expect([a.timestamp === b.timestamp, c.timestamp < a.timestamp]).toEqual([true, true]);

      // Read in time order, c would come before a and the chain would look broken though nothing was touched.
      expect(await ledger.verifyChain()).toMatchObject({ valid: true, errors: [] });
      expect(await ledger.verifyChain(a.eventId, c.eventId)).toMatchObject({ valid: true, eventsChecked: 3 });

      // A ledger started now continues from the event written last, not from the one with the latest time.
      const restarted = new AuditLedger();
      await restarted.initialize();
      const d = await record(restarted, 4);
      expect(d.previousEventHash).not.toBe(b.previousEventHash);
      expect(await restarted.verifyChain()).toMatchObject({ valid: true, errors: [] });
    } finally {
      vi.useRealTimers();
    }
  });

  it('two ledgers writing to one database build one chain, not two', async () => {
    // As when the API and a worker each hold a ledger. Each used to chain to the last event it had written itself.
    const api = new AuditLedger();
    const worker = new AuditLedger();
    await api.initialize();
    await worker.initialize();
    const record = (l: AuditLedger, who: string) => l.record({
      eventType: EventType.APPROVAL_GRANTED, workflowId: 'wfl-two', actorId: who, actorType: ActorType.USER, action: 'approve_workflow', inputs: {}, success: true,
    });
    const written = [await record(api, 'api-1'), await record(worker, 'worker-1'), await record(worker, 'worker-2'), await record(api, 'api-2')];
    // Each event follows the one written just before it, whoever wrote that.
    expect(new Set(written.map((e) => e.previousEventHash)).size).toBe(4);
    expect(await api.verifyChain(written[0]!.eventId, written[3]!.eventId)).toMatchObject({ valid: true, errors: [], eventsChecked: 4 });
    expect(await worker.verifyChain()).toMatchObject({ valid: true, errors: [] });
  });

  it('lists events written in the same millisecond newest first, each once across pages', async () => {
    const ledger = new AuditLedger();
    await ledger.initialize();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2031-03-04T05:06:07.008Z') });
    const written: string[] = [];
    try {
      for (let i = 0; i < 7; i++) {
        // Different filters make SQLite read by different indexes; the order must not depend on which.
        written.push((await ledger.record({
          eventType: i % 2 ? EventType.STEP_STARTED : EventType.STEP_COMPLETED, workflowId: 'wfl-same-ms', actorId: 'same-ms', actorType: ActorType.SYSTEM, action: `step_${i}`, inputs: {}, success: true,
        })).eventId);
      }
    } finally {
      vi.useRealTimers();
    }
    const newestFirst = [...written].reverse();
    for (const filter of [{ workflowId: 'wfl-same-ms' }, { actorId: 'same-ms' }, { startTime: '2031-03-04T05:06:07.008Z', endTime: '2031-03-04T05:06:07.008Z' }]) {
      const pages: string[] = [];
      for (let offset = 0; offset < 7; offset += 2) pages.push(...(await ledger.query({ ...filter, limit: 2, offset })).map((e) => e.eventId));
      expect(pages, JSON.stringify(filter)).toEqual(newestFirst);
    }
  });
});
