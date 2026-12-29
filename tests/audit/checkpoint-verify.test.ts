/**
 * Enterprise M5: a directory of kept checkpoints checked with public keys
 * alone. The command is run in a process that has no database and no key
 * store of this installation.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import { generateKeyPairSync, randomUUID } from 'crypto';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { keepAuditCheckpoint } from '../../src/audit/checkpoint-keeper.js';
import { verifyKeptCheckpoints } from '../../src/audit/checkpoint-verify.js';
import { AuditLedger } from '../../src/audit/index.js';
import { resetConfig } from '../../src/core/config.js';
import { resetKeystore } from '../../src/core/crypto.js';
import { closeDatabase, runMigrations } from '../../src/core/database.js';
import { computeKeyId } from '../../src/core/keystore.js';
import { ActorType, EventType } from '../../src/core/types.js';

const root = join(__dirname, '../..');
const dbPath = join(tmpdir(), `aegis-cpverify-${randomUUID()}.db`);
const base = mkdtempSync(join(tmpdir(), 'aegis-cpverify-'));
const dir = join(base, 'kept');
let ledger: AuditLedger;
let n = 0;
const add = async (count: number) => {
  for (let i = 0; i < count; i++) await ledger.record({ eventType: EventType.STEP_COMPLETED, workflowId: 'wfl-v', actorId: 'actor', actorType: ActorType.SYSTEM, action: `step_${n++}`, inputs: {}, success: true });
};
/** A copy of the kept directory to spoil, so that each case starts from the good one. */
const copy = (): string => { const to = join(base, `copy-${randomUUID()}`); cpSync(dir, to, { recursive: true }); return to; };
const checkpoints = (d: string) => readdirSync(d).filter((f) => f.startsWith('audit-checkpoint-')).sort();
const keyFiles = (d: string) => readdirSync(d).filter((f) => f.startsWith('verification-keys-'));

beforeAll(async () => {
  process.env['DATABASE_PATH'] = dbPath;
  resetConfig();
  resetKeystore();
  runMigrations();
  ledger = new AuditLedger();
  await ledger.initialize();
  await add(2);
  expect(keepAuditCheckpoint(dir, new Date('2031-05-01T00:00:00.000Z')).outcome).toBe('kept');
  await add(3);
  expect(keepAuditCheckpoint(dir, new Date('2031-05-01T01:00:00.000Z')).outcome).toBe('kept');
  await add(1);
  expect(keepAuditCheckpoint(dir, new Date('2031-05-01T02:00:00.000Z')).outcome).toBe('kept');
});
afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
  rmSync(base, { recursive: true, force: true });
  delete process.env['DATABASE_PATH'];
  resetConfig();
  resetKeystore();
});

describe('kept checkpoints, checked with public keys alone', () => {
  it('the keeper writes the public keys beside the checkpoints, once, and no private key', () => {
    expect(checkpoints(dir)).toHaveLength(3);
    expect(keyFiles(dir)).toHaveLength(1);
    const text = readFileSync(join(dir, keyFiles(dir)[0]!), 'utf8');
    expect(text).toContain('BEGIN PUBLIC KEY');
    expect(text).not.toMatch(/PRIVATE|private_key|wrapped/);
  });

  it('a good directory verifies, and the report says what it does not establish', () => {
    const report = verifyKeptCheckpoints(dir);
    expect(report).toMatchObject({ ok: true, checkpoints: 3, eventsCovered: 6, oldest: '2031-05-01T00:00:00.000Z', newest: '2031-05-01T02:00:00.000Z', problems: [] });
    expect(report.keys.source).toBe('directory');
    expect(report.keys.signedWith).toHaveLength(1);
    expect(report.limits.join(' ')).toMatch(/does not show that the ledger still holds/);
    expect(report.limits.join(' ')).toMatch(/same directory as the checkpoints/);
    // With the keys given from elsewhere, the second caution is not needed.
    const keysElsewhere = join(base, 'trusted.json');
    writeFileSync(keysElsewhere, readFileSync(join(dir, keyFiles(dir)[0]!)));
    const trusted = verifyKeptCheckpoints(dir, keysElsewhere);
    expect([trusted.ok, trusted.keys.source, trusted.limits.length]).toEqual([true, 'given', 1]);
  });

  it('a checkpoint changed after it was signed is found', () => {
    const d = copy();
    const file = join(d, checkpoints(d)[1]!);
    writeFileSync(file, readFileSync(file, 'utf8').replace('"eventCount": 5', '"eventCount": 4'));
    const report = verifyKeptCheckpoints(d);
    expect(report.ok).toBe(false);
    expect(report.problems.join('\n')).toMatch(/audit-checkpoint-000000000005-.*the signature does not match/);
    expect(report.problems.join('\n')).toMatch(/the file's name does not say what the checkpoint inside says/);
  });

  it('checkpoints and keys both replaced by someone else\'s: consistent in themselves, refused against the keys given from elsewhere', () => {
    const d = copy();
    const keysElsewhere = join(base, 'trusted-2.json');
    writeFileSync(keysElsewhere, readFileSync(join(dir, keyFiles(dir)[0]!)));
    // Another key pair signs nothing here; it is enough to swap the key file for one that lists only that key.
    const other = generateKeyPairSync('ed25519').publicKey;
    for (const f of keyFiles(d)) unlinkSync(join(d, f));
    writeFileSync(join(d, 'verification-keys-000000000000.json'), JSON.stringify([{ key_id: computeKeyId(other), algorithm: 'ed25519', created_at: 'x', retired_at: null, public_key_pem: other.export({ type: 'spki', format: 'pem' }).toString() }]));
    const report = verifyKeptCheckpoints(d);
    expect(report.ok).toBe(false);
    expect(report.problems.filter((p) => /signed with a key that is not among the keys given/.test(p))).toHaveLength(3);
    // The same directory against the real keys, obtained another way, verifies.
    expect(verifyKeptCheckpoints(d, keysElsewhere).ok).toBe(true);
  });

  it('a key whose id is not the hash of the key is not used', () => {
    const d = copy();
    const file = join(d, keyFiles(d)[0]!);
    const keys = JSON.parse(readFileSync(file, 'utf8')) as Array<{ public_key_pem: string }>;
    keys[0]!.public_key_pem = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
    writeFileSync(file, JSON.stringify(keys));
    const report = verifyKeptCheckpoints(d);
    expect(report.ok).toBe(false);
    expect(report.problems.join('\n')).toMatch(/its id is not the hash of the key/);
    expect(report.problems.join('\n')).toMatch(/No usable public key was found/);
  });

  it('an empty directory, and one that is not there, do not verify', () => {
    const empty = mkdtempSync(join(base, 'empty-'));
    expect(verifyKeptCheckpoints(empty)).toMatchObject({ ok: false, checkpoints: 0, eventsCovered: null });
    expect(verifyKeptCheckpoints(join(base, 'nowhere'))).toMatchObject({ ok: false, problems: ['The directory cannot be read'] });
  });

  it('the command, in a process with no database and no key store of this installation', () => {
    const elsewhere = mkdtempSync(join(base, 'elsewhere-'));
    const aegis = (...args: string[]) => {
      const run = spawnSync(join(root, 'node_modules/.bin/tsx'), [join(root, 'src/cli/index.ts'), ...args], {
        cwd: root, encoding: 'utf8', timeout: 60_000,
        env: { ...process.env, LOG_LEVEL: 'fatal', DATABASE_PATH: join(elsewhere, 'none.db'), AEGIS_KEYSTORE_DIR: join(elsewhere, 'no-keys') },
      });
      return { code: run.status, out: run.stdout };
    };
    const good = aegis('audit', '--verify-checkpoints', dir);
    expect([good.code, /Checkpoints: 3/.test(good.out), /Events covered by the newest: 6/.test(good.out), /Verified: true/.test(good.out), /Not established by this check:/.test(good.out)]).toEqual([0, true, true, true, true]);
    // Nothing was created where the database and the key store would be.
    expect(readdirSync(elsewhere)).toEqual([]);

    const d = copy();
    const file = join(d, checkpoints(d)[2]!);
    writeFileSync(file, readFileSync(file, 'utf8').replace(/"headHash": "[0-9a-f]{4}/, '"headHash": "0000'));
    const bad = aegis('audit', '--verify-checkpoints', d);
    expect([bad.code, /Verified: false/.test(bad.out), /the signature does not match/.test(bad.out)]).toEqual([1, true, true]);
  }, 120_000);
});
