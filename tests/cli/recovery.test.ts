/**
 * Enterprise M5, "recovery procedures": the check after a restore
 * (docs/enterprise/recovery.md), run as the real command. A database
 * restored from an old copy verifies by itself; only a kept checkpoint
 * shows what it has lost.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import { randomBytes, randomUUID } from 'crypto';
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { keepAuditCheckpoint } from '../../src/audit/checkpoint-keeper.js';
import { AuditLedger } from '../../src/audit/index.js';
import { resetConfig } from '../../src/core/config.js';
import { resetKeystore, setKeystore } from '../../src/core/crypto.js';
import { closeDatabase, execute, runMigrations } from '../../src/core/database.js';
import { bootstrapKeystore } from '../../src/core/keystore.js';
import { ActorType, EventType } from '../../src/core/types.js';

const root = join(__dirname, '../..');
const dir = mkdtempSync(join(tmpdir(), 'aegis-recovery-'));
const live = { DATABASE_PATH: join(dir, `live-${randomUUID()}.db`), AEGIS_KEYSTORE_DIR: join(dir, 'keys'), AEGIS_KEK: randomBytes(32).toString('hex') };
const kept = join(dir, 'kept-checkpoints');
const backups = { early: join(dir, 'backup-early.db'), current: join(dir, 'backup-current.db'), keys: join(dir, 'backup-keys') };
const before: Record<string, string | undefined> = {};
let ledger: AuditLedger;
const add = async (count: number) => {
  for (let i = 0; i < count; i++) await ledger.record({ eventType: EventType.STEP_COMPLETED, workflowId: 'wfl-r', actorId: 'actor', actorType: ActorType.SYSTEM, action: 'step', inputs: {}, success: true });
};
/** A copy of the database that is whole at one moment, taken while it is open. */
const backup = (to: string) => execute(`VACUUM INTO '${to}'`);
const newestKept = () => join(kept, readdirSync(kept).filter((f) => f.startsWith('audit-checkpoint-')).sort().pop()!);

beforeAll(async () => {
  for (const [k, v] of Object.entries(live)) { before[k] = process.env[k]; process.env[k] = v; }
  resetConfig();
  setKeystore(bootstrapKeystore({ nodeEnv: 'test', dir: live.AEGIS_KEYSTORE_DIR, kekHex: live.AEGIS_KEK, profile: 'ed25519' }).keystore);
  runMigrations();
  ledger = new AuditLedger();
  await ledger.initialize();
  await add(4);
  expect(keepAuditCheckpoint(kept).outcome).toBe('kept');
  backup(backups.early);
  await add(3);
  expect(keepAuditCheckpoint(kept).outcome).toBe('kept'); // covers 7
  await add(2); // written after the newest kept checkpoint
  backup(backups.current);
  cpSync(live.AEGIS_KEYSTORE_DIR, backups.keys, { recursive: true });
});
afterAll(() => {
  closeDatabase();
  for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(dir, { recursive: true, force: true });
  resetConfig();
  resetKeystore();
});

/** The command against a restored database and key store, in its own process. */
const restored = (database: string, keystoreDir: string, ...args: string[]) => {
  const to = join(dir, `restored-${randomUUID()}.db`);
  cpSync(database, to);
  const run = spawnSync(join(root, 'node_modules/.bin/tsx'), [join(root, 'src/cli/index.ts'), 'audit', ...args], {
    cwd: root, encoding: 'utf8', timeout: 60_000, env: { ...process.env, LOG_LEVEL: 'fatal', DATABASE_PATH: to, AEGIS_KEYSTORE_DIR: keystoreDir, AEGIS_KEK: live.AEGIS_KEK },
  });
  return { code: run.status, out: run.stdout };
};

describe('the check after a restore', () => {
  it('a current copy: the chain verifies and the newest kept checkpoint holds, with the events written since counted', () => {
    const verify = restored(backups.current, backups.keys, '--verify');
    expect([verify.code, /Valid: true/.test(verify.out), /Events checked: 9/.test(verify.out)]).toEqual([0, true, true]);
    const against = restored(backups.current, backups.keys, '--against', newestKept());
    expect([against.code, /Holds: true/.test(against.out), /Events written after the checkpoint \(not covered by it\): 2/.test(against.out)]).toEqual([0, true, true]);
  }, 120_000);

  it('an early copy verifies by itself, and only the kept checkpoint shows that it is short', () => {
    const verify = restored(backups.early, backups.keys, '--verify');
    expect([verify.code, /Valid: true/.test(verify.out), /Events checked: 4/.test(verify.out)]).toEqual([0, true, true]);
    const against = restored(backups.early, backups.keys, '--against', newestKept());
    expect([against.code, /Holds: false/.test(against.out)]).toEqual([1, true]);
    expect(against.out).toMatch(/4 event\(s\).*7/s);
  }, 120_000);

  it('a database restored without its key store: every event is said to be signed with a key that is not there, not to have been changed', () => {
    const verify = restored(backups.current, join(dir, 'not-restored-keys'), '--verify');
    expect([verify.code, /Valid: false/.test(verify.out), /Events checked: 9/.test(verify.out)]).toEqual([1, true, true]);
    expect(verify.out.match(/the key that signed it is not in this key store/g)).toHaveLength(9);
    expect(verify.out).not.toMatch(/changed after it was written/);
    const against = restored(backups.current, join(dir, 'not-restored-keys-2'), '--against', newestKept());
    expect([against.code, /Holds: false/.test(against.out), /was not signed with a key of this installation/.test(against.out)]).toEqual([1, true, true]);
  }, 120_000);

  it('the kept checkpoints themselves are checked without the database or the key store', () => {
    const offline = restored(backups.early, join(dir, 'no-keys-here'), '--verify-checkpoints', kept);
    expect([offline.code, /Checkpoints: 2/.test(offline.out)]).toEqual([0, true]);
  }, 120_000);
});
