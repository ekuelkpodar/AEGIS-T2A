/**
 * Enterprise M5: what the audit ledger refuses, and what verification shows
 * after someone with write access to the database file has gone around it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AuditLedger } from '../../src/audit/index.js';
import { resetConfig } from '../../src/core/config.js';
import { resetKeystore } from '../../src/core/crypto.js';
import { closeDatabase, execute, queryAll, runMigrations } from '../../src/core/database.js';
import { ActorType, EventType } from '../../src/core/types.js';

const dbPath = join(tmpdir(), `aegis-ledger-tamper-${randomUUID()}.db`);
let ledger: AuditLedger;
const ids: string[] = [];
beforeAll(async () => {
  process.env['DATABASE_PATH'] = dbPath;
  resetConfig();
  resetKeystore();
  runMigrations();
  ledger = new AuditLedger();
  await ledger.initialize();
  for (let i = 0; i < 6; i++) {
    ids.push((await ledger.record({ eventType: EventType.STEP_COMPLETED, workflowId: 'wfl-t', actorId: `actor-${i}`, actorType: ActorType.SYSTEM, action: `step_${i}`, inputs: { i }, success: true })).eventId);
  }
});
afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
  delete process.env['DATABASE_PATH'];
  resetConfig();
  resetKeystore();
});

const count = () => queryAll('SELECT 1 FROM audit_events').length;

describe('the audit ledger is only added to', () => {
  it('this program cannot change or remove an event', async () => {
    expect(() => execute("UPDATE audit_events SET actor_id = 'mallory' WHERE event_id = ?", [ids[2]])).toThrow('audit_events is append-only');
    expect(() => execute('DELETE FROM audit_events WHERE event_id = ?', [ids[2]])).toThrow('audit_events is append-only');
    expect(() => execute('DELETE FROM audit_events')).toThrow('audit_events is append-only');
    expect(count()).toBe(6);
    expect(await ledger.verifyChain()).toEqual({ valid: true, errors: [], eventsChecked: 6 });
  });

  it('adding still works, and the new event continues the chain', async () => {
    ids.push((await ledger.record({ eventType: EventType.STEP_COMPLETED, workflowId: 'wfl-t', actorId: 'actor-6', actorType: ActorType.SYSTEM, action: 'step_6', inputs: {}, success: true })).eventId);
    expect(await ledger.verifyChain()).toEqual({ valid: true, errors: [], eventsChecked: 7 });
  });
});

describe('after someone with write access to the file has removed the protection', () => {
  it('an event removed from the middle shows as a break at the event after it', async () => {
    execute('DROP TRIGGER audit_events_no_update');
    execute('DROP TRIGGER audit_events_no_delete');
    execute('DELETE FROM audit_events WHERE event_id = ?', [ids[3]]);
    const result = await ledger.verifyChain();
    expect(result).toMatchObject({ valid: false, eventsChecked: 6 });
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(new RegExp(`^Chain broken at event ${ids[4]}: expected previous hash [0-9a-f]{64}, got [0-9a-f]{64}$`));
  });

  it('events removed from the end do not show: nothing kept outside the ledger says how far it went', async () => {
    // A limit, written down so that it is not taken for coverage: there are no signed checkpoints yet.
    execute('DELETE FROM audit_events WHERE event_id IN (?, ?, ?)', [ids[4], ids[5], ids[6]]);
    expect(await ledger.verifyChain()).toEqual({ valid: true, errors: [], eventsChecked: 3 });
  });

  it('with a different key, no event verifies: an event is not accepted on the word of whoever holds the file', async () => {
    resetKeystore(); // the next use makes a new key; the three events left were signed with the old one
    const result = await new AuditLedger().verifyChain();
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual(ids.slice(0, 3).map((id) => `Signature does not verify at event ${id}: its stored fields were changed after it was written`));
  });
});
