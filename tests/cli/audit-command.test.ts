/**
 * `aegis audit --verify`, `--checkpoint` and `--against`, run as the real
 * command in its own process: what it prints and what it exits with.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import { randomBytes, randomUUID } from 'crypto';
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AuditLedger } from '../../src/audit/index.js';
import { resetConfig } from '../../src/core/config.js';
import { resetKeystore, setKeystore } from '../../src/core/crypto.js';
import { closeDatabase, execute, runMigrations } from '../../src/core/database.js';
import { bootstrapKeystore } from '../../src/core/keystore.js';
import { ActorType, EventType } from '../../src/core/types.js';

const root = join(__dirname, '../..');
const dir = mkdtempSync(join(tmpdir(), 'aegis-audit-cli-'));
const dbPath = join(dir, `ledger-${randomUUID()}.db`);
// A synthetic key-encryption key for this run; the command opens the same persisted keystore.
const shared = { DATABASE_PATH: dbPath, AEGIS_KEYSTORE_DIR: join(dir, 'keys'), AEGIS_KEK: randomBytes(32).toString('hex') };
const before: Record<string, string | undefined> = {};
const ids: string[] = [];

beforeAll(async () => {
  for (const [k, v] of Object.entries(shared)) { before[k] = process.env[k]; process.env[k] = v; }
  resetConfig();
  setKeystore(bootstrapKeystore({ nodeEnv: 'test', dir: shared.AEGIS_KEYSTORE_DIR, kekHex: shared.AEGIS_KEK, profile: 'ed25519' }).keystore);
  runMigrations();
  const ledger = new AuditLedger();
  await ledger.initialize();
  for (let i = 0; i < 4; i++) {
    ids.push((await ledger.record({ eventType: EventType.STEP_COMPLETED, workflowId: 'wfl-cli', actorId: 'actor', actorType: ActorType.SYSTEM, action: `step_${i}`, inputs: {}, success: true })).eventId);
  }
});
afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
  for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(dir, { recursive: true, force: true });
  resetConfig();
  resetKeystore();
});

const aegis = (...args: string[]) => {
  const run = spawnSync(join(root, 'node_modules/.bin/tsx'), [join(root, 'src/cli/index.ts'), ...args], {
    cwd: root, env: { ...process.env, ...shared, LOG_LEVEL: 'fatal' }, encoding: 'utf8', timeout: 60_000,
  });
  return { code: run.status, out: run.stdout };
};

describe('the audit command, run for real', () => {
  const checkpointFile = join(dir, 'checkpoint.json');

  it('a ledger that verifies: exit 0; and a checkpoint that is valid JSON on standard output', () => {
    const verify = aegis('audit', '--verify');
    expect([verify.code, /Valid: true/.test(verify.out), /Events checked: 4/.test(verify.out)]).toEqual([0, true, true]);

    const taken = aegis('audit', '--checkpoint');
    expect(taken.code).toBe(0);
    expect(JSON.parse(taken.out)).toMatchObject({ version: 1, eventCount: 4, lastEventId: ids[3] });
    writeFileSync(checkpointFile, taken.out);
    const against = aegis('audit', '--against', checkpointFile);
    expect([against.code, /Holds: true/.test(against.out)]).toEqual([0, true]);
  }, 120_000);

  it('a changed event: verification says so and exits 1, where it used to exit 0', () => {
    execute('DROP TRIGGER audit_events_no_update');
    execute("UPDATE audit_events SET actor_id = 'mallory' WHERE event_id = ?", [ids[1]]);
    const verify = aegis('audit', '--verify');
    expect(verify.code).toBe(1);
    expect(verify.out).toContain('Valid: false');
    expect(verify.out).toContain(`Signature does not verify at event ${ids[1]}`);
  }, 120_000);

  it('events removed from the end: the check against the checkpoint says so and exits 1', () => {
    execute('DROP TRIGGER audit_events_no_delete');
    execute('DELETE FROM audit_events WHERE event_id IN (?, ?)', [ids[2], ids[3]]);
    const against = aegis('audit', '--against', checkpointFile);
    expect(against.code).toBe(1);
    expect(against.out).toContain('Holds: false');
    expect(against.out).toContain('The ledger holds 2 event(s) and held 4 when the checkpoint was taken: events have been removed');
  }, 120_000);
});
