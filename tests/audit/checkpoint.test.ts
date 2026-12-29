/**
 * Enterprise M5: "Use independently retained signed checkpoints to establish
 * completeness through a known point." A checkpoint kept outside the database
 * shows what verifying the chain cannot: events removed from the end.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { checkAgainstCheckpoint, takeAuditCheckpoint, type AuditCheckpoint } from '../../src/audit/checkpoint.js';
import { AuditLedger } from '../../src/audit/index.js';
import { resetConfig } from '../../src/core/config.js';
import { resetKeystore } from '../../src/core/crypto.js';
import { closeDatabase, execute, runMigrations } from '../../src/core/database.js';
import { ActorType, EventType } from '../../src/core/types.js';

const dbPath = join(tmpdir(), `aegis-checkpoint-${randomUUID()}.db`);
let ledger: AuditLedger;
const ids: string[] = [];
const add = async (n: number) => {
  for (let i = 0; i < n; i++) {
    ids.push((await ledger.record({ eventType: EventType.STEP_COMPLETED, workflowId: 'wfl-c', actorId: 'actor', actorType: ActorType.SYSTEM, action: `step_${ids.length}`, inputs: {}, success: true })).eventId);
  }
};
beforeAll(async () => {
  process.env['DATABASE_PATH'] = dbPath;
  resetConfig();
  resetKeystore();
  runMigrations();
  ledger = new AuditLedger();
  await ledger.initialize();
});
afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
  delete process.env['DATABASE_PATH'];
  resetConfig();
  resetKeystore();
});

describe('a signed checkpoint of the audit ledger', () => {
  let empty: AuditCheckpoint;
  let atFour: AuditCheckpoint;

  it('says how many events there were, which was last, and the chain hash after it', async () => {
    empty = takeAuditCheckpoint();
    expect(empty).toMatchObject({ version: 1, eventCount: 0, lastEventId: null, headHash: '0'.repeat(64) });
    await add(4);
    atFour = takeAuditCheckpoint(new Date('2031-01-02T03:04:05.000Z'));
    expect(atFour).toMatchObject({ version: 1, eventCount: 4, lastEventId: ids[3], takenAt: '2031-01-02T03:04:05.000Z' });
    expect(atFour.headHash).toMatch(/^[0-9a-f]{64}$/);
    expect(atFour.signature.length).toBeGreaterThan(20);
    // The next event names that hash as its predecessor.
    await add(1);
    expect((await ledger.query({ workflowId: 'wfl-c', limit: 1 }))[0]!.previousEventHash).toBe(atFour.headHash);
  });

  it('holds while the ledger only grows, and says how many events came after it', async () => {
    await add(2);
    expect(checkAgainstCheckpoint(atFour)).toEqual({ holds: true, problems: [], eventsSince: 3 });
    expect(checkAgainstCheckpoint(empty)).toEqual({ holds: true, problems: [], eventsSince: 7 });
    // Through a file and back, as it would be kept.
    expect(checkAgainstCheckpoint(JSON.parse(JSON.stringify(atFour)))).toMatchObject({ holds: true });
  });

  it('a checkpoint that was changed, or is not one, is refused before the ledger is looked at', () => {
    const refused = { holds: false, problems: ['The checkpoint was not signed with a key of this installation, or was changed after it was signed'], eventsSince: 0 };
    expect(checkAgainstCheckpoint({ ...atFour, eventCount: 3 })).toEqual(refused);
    expect(checkAgainstCheckpoint({ ...atFour, lastEventId: ids[2] })).toEqual(refused);
    expect(checkAgainstCheckpoint({ ...atFour, headHash: 'f'.repeat(64) })).toEqual(refused);
    expect(checkAgainstCheckpoint({ ...atFour, takenAt: '2031-01-02T03:04:06.000Z' })).toEqual(refused);
    for (const junk of [null, 'text', 7, {}, { ...atFour, version: 2 }, { ...atFour, eventCount: -1 }, { ...atFour, signature: undefined }]) {
      expect(checkAgainstCheckpoint(junk)).toEqual({ holds: false, problems: ['This is not an audit checkpoint'], eventsSince: 0 });
    }
  });

  it('events removed from the end show, which verifying the chain alone does not', async () => {
    const latest = takeAuditCheckpoint();
    expect(latest.eventCount).toBe(7);
    // Someone with write access to the file: the protection first, then the last three events.
    execute('DROP TRIGGER audit_events_no_delete');
    execute('DELETE FROM audit_events WHERE event_id IN (?, ?, ?)', [ids[4], ids[5], ids[6]]);
    expect((await ledger.verifyChain()).valid).toBe(true);
    expect(checkAgainstCheckpoint(latest)).toEqual({
      holds: false, problems: ['The ledger holds 4 event(s) and held 7 when the checkpoint was taken: events have been removed'], eventsSince: 0,
    });
    // The earlier checkpoint covers only the first four, and those are still there.
    expect(checkAgainstCheckpoint(atFour)).toEqual({ holds: true, problems: [], eventsSince: 0 });
  });

  it('an event removed from before the checkpoint and made up for by later ones shows as the wrong event in its place', async () => {
    execute('DELETE FROM audit_events WHERE event_id = ?', [ids[1]]);
    const fresh = new AuditLedger();
    await fresh.initialize();
    ledger = fresh;
    await add(2);
    expect(checkAgainstCheckpoint(atFour)).toEqual({
      holds: false, eventsSince: 1,
      problems: ['Event number 4 is not the one the checkpoint names: events from before the checkpoint were removed, added or changed'],
    });
  });

  it('a checkpoint signed with another key is refused', () => {
    resetKeystore();
    expect(checkAgainstCheckpoint(atFour).problems).toEqual(['The checkpoint was not signed with a key of this installation, or was changed after it was signed']);
  });
});
