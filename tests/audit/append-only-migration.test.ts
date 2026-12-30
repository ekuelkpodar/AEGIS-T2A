/**
 * Migration 33 (audit_events_append_only): it applies to a ledger that already
 * holds events, its written rollback works, and applying it again is harmless.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AuditLedger } from '../../src/audit/index.js';
import { resetConfig } from '../../src/core/config.js';
import { resetKeystore } from '../../src/core/crypto.js';
import { closeDatabase, execute, queryAll, queryOne, runMigrations } from '../../src/core/database.js';
import { ActorType, EventType } from '../../src/core/types.js';

const dbPath = join(tmpdir(), `aegis-migration-33-${randomUUID()}.db`);
let ledger: AuditLedger;
let eventId: string;
beforeAll(async () => {
  process.env['DATABASE_PATH'] = dbPath;
  resetConfig();
  resetKeystore();
  runMigrations();
  ledger = new AuditLedger();
  await ledger.initialize();
  eventId = (await ledger.record({ eventType: EventType.STEP_COMPLETED, workflowId: 'wfl-m', actorId: 'actor', actorType: ActorType.SYSTEM, action: 'step', inputs: {}, success: true })).eventId;
});
afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
  delete process.env['DATABASE_PATH'];
  resetConfig();
  resetKeystore();
});

const triggers = () => queryAll<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'audit_events' ORDER BY name").map((t) => t.name);
const applied = () => queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM schema_version WHERE version = 33')!.n;
const rename = (to: string) => execute('UPDATE audit_events SET actor_id = ? WHERE event_id = ?', [to, eventId]);

describe('migration 33, the append-only audit table', () => {
  it('is applied, and the table refuses an update', () => {
    expect([applied(), triggers()]).toEqual([1, ['audit_events_no_delete', 'audit_events_no_update']]);
    expect(() => rename('mallory')).toThrow('audit_events is append-only');
  });

  it('the rollback written beside it takes the protection away and loses no event', async () => {
    execute('DROP TRIGGER audit_events_no_update');
    execute('DROP TRIGGER audit_events_no_delete');
    // Migrations are applied from the highest recorded version on, so a rollback of 33 comes after the
    // rollback of every later one. Those create things only if they are not there, so here it is enough
    // to forget that they were applied.
    // Migration 36 adds a column, so its own rollback is done in full (this ledger holds no numbered event).
    execute('DROP INDEX idx_audit_events_tenant_seq');
    execute('ALTER TABLE audit_events DROP COLUMN tenant_seq');
    // Migration 38 adds two columns to another table; its rollback in full, likewise.
    execute('ALTER TABLE release_targets DROP COLUMN sensitivity');
    execute('ALTER TABLE release_targets DROP COLUMN business_service');
    execute('DELETE FROM schema_version WHERE version >= 33');
    expect([applied(), triggers()]).toEqual([0, []]);
    expect(await ledger.verifyChain()).toEqual({ valid: true, errors: [], eventsChecked: 1 });
    // As under version 32: nothing stops the update, and verification is what shows it.
    rename('mallory');
    expect((await ledger.verifyChain()).valid).toBe(false);
    rename('actor');
    expect((await ledger.verifyChain()).valid).toBe(true);
  });

  it('applied again to a ledger that holds events: the protection is back and the event is as it was', async () => {
    runMigrations();
    expect([applied(), triggers()]).toEqual([1, ['audit_events_no_delete', 'audit_events_no_update']]);
    expect(() => rename('mallory')).toThrow('audit_events is append-only');
    expect(await ledger.verifyChain()).toEqual({ valid: true, errors: [], eventsChecked: 1 });
    runMigrations(); // and once more changes nothing
    expect(applied()).toBe(1);
  });
});
