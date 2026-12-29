/**
 * Enterprise M5: the installation keeps each tenant's own checkpoints
 * beside the ledger's, without the tenant having to fetch them, and the
 * offline check of the directory covers them.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { keepAuditCheckpoint } from '../../src/audit/checkpoint-keeper.js';
import { tenantDirName, verifyKeptCheckpoints } from '../../src/audit/checkpoint-verify.js';
import { buildAuditExport } from '../../src/audit/export.js';
import { verifyAuditExport } from '../../src/audit/export-verify.js';
import { AuditLedger } from '../../src/audit/index.js';
import { resetConfig } from '../../src/core/config.js';
import { resetKeystore } from '../../src/core/crypto.js';
import { closeDatabase, runMigrations } from '../../src/core/database.js';
import { ActorType, EventType } from '../../src/core/types.js';

const dbPath = join(tmpdir(), `aegis-tenant-kept-${randomUUID()}.db`);
const dir = mkdtempSync(join(tmpdir(), 'aegis-tenant-kept-'));
// A tenant id is whatever the installation was given: it never becomes part of a path.
const ODD = '../odd tenant/..';
let ledger: AuditLedger;
const add = async (count: number, tenantId?: string) => {
  for (let i = 0; i < count; i++) await ledger.record({ eventType: EventType.STEP_COMPLETED, workflowId: 'wfl-t', actorId: 'actor', actorType: ActorType.SYSTEM, action: 'step', inputs: {}, success: true, ...(tenantId ? { tenantId } : {}) });
};
const keptFor = (tenantId: string): string[] => {
  const own = join(dir, 'tenants', tenantDirName(tenantId));
  return existsSync(own) ? readdirSync(own).sort() : [];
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
  resetConfig();
  resetKeystore();
});

describe('tenant checkpoints kept by the installation', () => {
  it('one for each tenant with numbered events, in a directory of its own; none for events of no tenant', async () => {
    await add(2, 'tenant-a');
    await add(3, ODD);
    await add(1);
    expect(keepAuditCheckpoint(dir, new Date('2031-05-01T00:00:00.000Z'))).toMatchObject({ outcome: 'kept', eventCount: 6, tenantCheckpoints: 2 });
    expect(keptFor('tenant-a')).toEqual(['tenant-checkpoint-000000000002-20310501T000000Z.json']);
    expect(keptFor(ODD)).toEqual(['tenant-checkpoint-000000000003-20310501T000000Z.json']);
    expect(readdirSync(join(dir, 'tenants')).every((name) => /^[0-9a-f]{32}$/.test(name))).toBe(true);
    expect(readdirSync(join(dir, 'tenants'))).toHaveLength(2);
  });

  it('only a tenant whose numbers moved gets another; a round with nothing new keeps none', async () => {
    expect(keepAuditCheckpoint(dir, new Date('2031-05-01T01:00:00.000Z'))).toEqual({ outcome: 'nothing_new', eventCount: 6 });
    await add(2, 'tenant-a');
    expect(keepAuditCheckpoint(dir, new Date('2031-05-01T02:00:00.000Z'))).toMatchObject({ outcome: 'kept', tenantCheckpoints: 1 });
    expect(keptFor('tenant-a')).toHaveLength(2);
    expect(keptFor(ODD)).toHaveLength(1);
  });

  it('a kept tenant checkpoint is one the offline check of that tenant\'s copy accepts', () => {
    const names = keptFor('tenant-a');
    const newest = join(dir, 'tenants', tenantDirName('tenant-a'), names[names.length - 1]!);
    const copy = join(dir, 'copy-a.json');
    writeFileSync(copy, JSON.stringify(buildAuditExport(new Date(), 'tenant-a')));
    expect(verifyAuditExport(copy, { checkpointFile: newest })).toMatchObject({ ok: true, checkpoint: 'holds', tenantSequence: { numbered: 4 } });
    unlinkSync(copy);
  });

  it('the offline check of the directory covers them: counted, and a changed, misplaced or renamed one is found', () => {
    expect(verifyKeptCheckpoints(dir)).toMatchObject({ ok: true, checkpoints: 2, tenants: 2, tenantCheckpoints: 3, problems: [] });

    const ownA = join(dir, 'tenants', tenantDirName('tenant-a'));
    const ownOdd = join(dir, 'tenants', tenantDirName(ODD));
    const [first, second] = keptFor('tenant-a') as [string, string];
    const original = readFileSync(join(ownA, second), 'utf8');

    // Changed after it was signed.
    writeFileSync(join(ownA, second), JSON.stringify({ ...JSON.parse(original), lastEventId: 'evt_other' }));
    expect(verifyKeptCheckpoints(dir).problems.join(' ')).toMatch(/the signature does not match: the checkpoint was changed after it was signed/);
    writeFileSync(join(ownA, second), original);

    // Put under another tenant's directory.
    renameSync(join(ownA, first), join(ownOdd, first));
    const misplaced = verifyKeptCheckpoints(dir);
    expect(misplaced.ok).toBe(false);
    expect(misplaced.problems.join(' ')).toMatch(/is another tenant's checkpoint/);
    renameSync(join(ownOdd, first), join(ownA, first));

    // Renamed to claim a higher number than it signs.
    const renamed = first.replace('000000000002', '000000000009');
    renameSync(join(ownA, first), join(ownA, renamed));
    expect(verifyKeptCheckpoints(dir).problems.join(' ')).toMatch(/the file's name does not say what the checkpoint inside says/);
    renameSync(join(ownA, renamed), join(ownA, first));

    expect(verifyKeptCheckpoints(dir).ok).toBe(true);
  });
});
