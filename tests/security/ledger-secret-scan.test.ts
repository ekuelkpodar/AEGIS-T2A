/**
 * Enterprise M5: finding secret-looking text that earlier code signed into
 * the ledger. The scan names events and fields and never the text.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AuditLedger } from '../../src/audit/index.js';
import { scanLedgerForSecrets } from '../../src/audit/secret-scan.js';
import { resetConfig } from '../../src/core/config.js';
import { resetKeystore } from '../../src/core/crypto.js';
import { closeDatabase, execute, runMigrations } from '../../src/core/database.js';
import { ActorType, EventType } from '../../src/core/types.js';

const dbPath = join(tmpdir(), `aegis-secret-scan-${randomUUID()}.db`);
const CANARY = 'CANARY-ledger-4d10aa';
let ledger: AuditLedger;
const ids: string[] = [];
beforeAll(async () => {
  process.env['DATABASE_PATH'] = dbPath;
  resetConfig();
  resetKeystore();
  runMigrations();
  ledger = new AuditLedger();
  await ledger.initialize();
  for (let i = 0; i < 4; i++) {
    ids.push((await ledger.record({ eventType: EventType.STEP_FAILED, workflowId: 'wfl-s', actorId: 'actor', actorType: ActorType.SYSTEM, action: 'step', inputs: {}, success: false, errorMessage: i === 1 ? `refused: password=${CANARY}` : 'connection reset' })).eventId);
  }
});
afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
  delete process.env['DATABASE_PATH'];
  resetConfig();
  resetKeystore();
});

describe('scanning the ledger for secrets already in it', () => {
  it('a ledger written by this code has none: the error text was redacted as it was written', () => {
    expect(scanLedgerForSecrets()).toEqual({ eventsScanned: 4, matches: [], storedErrors: [] });
  });

  it('an event as earlier code wrote it is found, by id and field, without its text', () => {
    // As earlier code stored it: the text as given. Stored directly, since the ledger no longer writes such a row.
    execute('DROP TRIGGER audit_events_no_update');
    execute('UPDATE audit_events SET error_message = ? WHERE event_id = ?', [`refused: Authorization: Bearer ${CANARY}xxxx`, ids[2]!]);
    const report = scanLedgerForSecrets();
    expect(report).toEqual({ eventsScanned: 4, matches: [{ eventId: ids[2], field: 'errorMessage' }], storedErrors: [] });
    expect(JSON.stringify(report).includes(CANARY)).toBe(false);
  });

  it('the same text in a workflow\'s and a step execution\'s stored error is found, by table and id', () => {
    execute('PRAGMA foreign_keys = OFF'); // rows as earlier code left them, seeded without their intents and plans
    const now = new Date().toISOString();
    for (const [id, error] of [['wf-clean', 'connection reset'], ['wf-old', `refused: token: ${CANARY}`]] as const) {
      execute(`INSERT INTO workflows (workflow_id, intent_id, plan_id, plan_version, status, error, updated_at) VALUES (?, 'int', 'plan', 1, 'failed', ?, ?)`, [id, error, now]);
      execute(`INSERT INTO step_executions (execution_id, workflow_id, step_id, status, inputs, error, started_at) VALUES (?, ?, 'step', 'failed', '{}', ?, ?)`, [`exec-${id}`, id, error, now]);
    }
    const report = scanLedgerForSecrets();
    expect(report.storedErrors).toEqual([{ table: 'workflows', id: 'wf-old' }, { table: 'step_executions', id: 'exec-wf-old' }]);
    expect(JSON.stringify(report).includes(CANARY)).toBe(false);
  });
});
