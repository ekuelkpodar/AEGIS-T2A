/**
 * Enterprise M5: signed checkpoints of the audit ledger kept in a directory
 * on a timer. A round checks the ledger against the newest kept checkpoint
 * first, and keeps no checkpoint of a ledger that has lost events.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { checkAgainstCheckpoint } from '../../src/audit/checkpoint.js';
import { keepAuditCheckpoint, startAuditCheckpointKeeper } from '../../src/audit/checkpoint-keeper.js';
import { AuditLedger } from '../../src/audit/index.js';
import { getConfig, resetConfig } from '../../src/core/config.js';
import { resetKeystore } from '../../src/core/crypto.js';
import { closeDatabase, execute, runMigrations } from '../../src/core/database.js';
import { ActorType, EventType } from '../../src/core/types.js';
import { getMetricsRegistry } from '../../src/observability/metrics.js';

const dbPath = join(tmpdir(), `aegis-keeper-${randomUUID()}.db`);
const dir = mkdtempSync(join(tmpdir(), 'aegis-checkpoints-'));
let ledger: AuditLedger;
let n = 0;
const add = async (count: number) => {
  for (let i = 0; i < count; i++) await ledger.record({ eventType: EventType.STEP_COMPLETED, workflowId: 'wfl-k', actorId: 'actor', actorType: ActorType.SYSTEM, action: `step_${n++}`, inputs: {}, success: true });
};
const kept = () => readdirSync(dir).filter((f) => f.startsWith('audit-checkpoint-')).sort();
const shown = (series: string): number | undefined => {
  const line = getMetricsRegistry().renderPrometheus().split('\n').find((l) => l.startsWith(`${series} `));
  return line ? Number(line.slice(series.length + 1)) : undefined;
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
  rmSync(dir, { recursive: true, force: true });
  delete process.env['DATABASE_PATH'];
  delete process.env['AEGIS_AUDIT_CHECKPOINT_DIR'];
  delete process.env['AEGIS_AUDIT_CHECKPOINT_INTERVAL_MINUTES'];
  resetConfig();
  resetKeystore();
});

describe('keeping checkpoints of the audit ledger', () => {
  it('keeps one as the ledger grows, named by what it covers, and none when nothing was added', async () => {
    await add(3);
    const first = keepAuditCheckpoint(dir, new Date('2031-03-04T05:06:07.000Z'));
    expect(first).toEqual({ outcome: 'kept', file: 'audit-checkpoint-000000000003-20310304T050607Z.json', eventCount: 3, tenantCheckpoints: 0 });
    // What was kept is a checkpoint the existing check accepts.
    expect(checkAgainstCheckpoint(JSON.parse(readFileSync(join(dir, first.outcome === 'kept' ? first.file : ''), 'utf8')))).toEqual({ holds: true, problems: [], eventsSince: 0 });

    expect(keepAuditCheckpoint(dir, new Date('2031-03-04T06:00:00.000Z'))).toEqual({ outcome: 'nothing_new', eventCount: 3 });
    expect(kept()).toHaveLength(1);

    await add(2);
    expect(keepAuditCheckpoint(dir, new Date('2031-03-04T07:00:00.000Z'))).toMatchObject({ outcome: 'kept', eventCount: 5 });
    expect(kept()).toEqual(['audit-checkpoint-000000000003-20310304T050607Z.json', 'audit-checkpoint-000000000005-20310304T070000Z.json']);
  });

  it('a kept checkpoint is never written over, and other files in the directory are left alone', () => {
    writeFileSync(join(dir, 'README.txt'), 'kept by the operator');
    const first = join(dir, 'audit-checkpoint-000000000003-20310304T050607Z.json');
    const before = readFileSync(first, 'utf8');
    expect(keepAuditCheckpoint(dir).outcome).toBe('nothing_new');
    expect(readFileSync(first, 'utf8')).toBe(before);
    expect(readFileSync(join(dir, 'README.txt'), 'utf8')).toBe('kept by the operator');
  });

  it('events removed from the end: the round says so and keeps no checkpoint of the shortened ledger', async () => {
    // As someone with the database file could: the protection off, the last two events gone. The chain that is left is whole.
    execute('DROP TRIGGER IF EXISTS audit_events_no_delete');
    execute('DELETE FROM audit_events WHERE rowid IN (SELECT rowid FROM audit_events ORDER BY rowid DESC LIMIT 2)');
    expect((await ledger.verifyChain()).valid).toBe(true);

    const files = kept();
    const result = keepAuditCheckpoint(dir);
    expect(result).toMatchObject({ outcome: 'ledger_does_not_hold', against: 'audit-checkpoint-000000000005-20310304T070000Z.json' });
    expect(result.outcome === 'ledger_does_not_hold' && result.problems[0]).toMatch(/holds 3 event\(s\) and held 5/);
    expect(kept()).toEqual(files);

    // Nor after the ledger has grown past the old count again with other events.
    ledger = new AuditLedger();
    await ledger.initialize();
    await add(4);
    expect(keepAuditCheckpoint(dir).outcome).toBe('ledger_does_not_hold');
    expect(kept()).toEqual(files);
  });

  it('on a timer: the first round runs at once, and the metrics say whether the ledger holds', () => {
    const keeper = startAuditCheckpointKeeper(dir, 60, { timer: false });
    expect(shown('aegis_audit_checkpoint_ledger_holds')).toBe(0);
    expect(shown('aegis_audit_checkpoint_rounds_total{outcome="ledger_does_not_hold"}')).toBeGreaterThanOrEqual(1);
    keeper.stop();

    // A directory of its own, for a ledger as it now is: kept, and the metrics say it holds.
    const fresh = mkdtempSync(join(tmpdir(), 'aegis-checkpoints-'));
    try {
      const other = startAuditCheckpointKeeper(join(fresh, 'made', 'on', 'demand'), 60, { timer: false });
      expect(readdirSync(join(fresh, 'made', 'on', 'demand')).filter((f) => f.startsWith('audit-checkpoint-'))).toHaveLength(1);
      expect(shown('aegis_audit_checkpoint_ledger_holds')).toBe(1);
      expect(shown('aegis_audit_checkpoint_events_covered')).toBe(7);
      expect(other.tick()).toEqual({ outcome: 'nothing_new', eventCount: 7 });
      other.stop();
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });

  it('a directory that cannot be used, or a kept checkpoint that cannot be read, is a failure with a code and nothing is thrown', () => {
    const fresh = mkdtempSync(join(tmpdir(), 'aegis-checkpoints-'));
    try {
      writeFileSync(join(fresh, 'a-file'), 'x');
      expect(keepAuditCheckpoint(join(fresh, 'a-file'))).toEqual({ outcome: 'failed', code: 'directory_unusable' });
      writeFileSync(join(fresh, 'audit-checkpoint-000000000001-20310101T000000Z.json'), '{ not json');
      expect(keepAuditCheckpoint(fresh)).toEqual({ outcome: 'failed', code: 'kept_checkpoint_unreadable' });
      // A file that is JSON and not a checkpoint of this installation: the ledger is not vouched for.
      writeFileSync(join(fresh, 'audit-checkpoint-000000000001-20310101T000000Z.json'), JSON.stringify({ version: 1, eventCount: 1, lastEventId: 'x', headHash: 'y', takenAt: 'z', signature: 'forged' }));
      expect(keepAuditCheckpoint(fresh)).toMatchObject({ outcome: 'ledger_does_not_hold' });
      expect(readdirSync(fresh).filter((f) => f.startsWith('audit-checkpoint-'))).toHaveLength(1);
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });

  it('the settings: off unless a directory is named; the interval is 60 minutes unless set, and at least 1', () => {
    delete process.env['AEGIS_AUDIT_CHECKPOINT_DIR'];
    resetConfig();
    expect(getConfig().auditCheckpointDir).toBeUndefined();
    expect(getConfig().auditCheckpointIntervalMinutes).toBe(60);
    process.env['AEGIS_AUDIT_CHECKPOINT_DIR'] = '/var/lib/aegis-checkpoints';
    process.env['AEGIS_AUDIT_CHECKPOINT_INTERVAL_MINUTES'] = '15';
    resetConfig();
    expect([getConfig().auditCheckpointDir, getConfig().auditCheckpointIntervalMinutes]).toEqual(['/var/lib/aegis-checkpoints', 15]);
    process.env['AEGIS_AUDIT_CHECKPOINT_INTERVAL_MINUTES'] = '0';
    resetConfig();
    expect(() => getConfig()).toThrow();
  });
});
