/**
 * Enterprise M5, "key ids and rotation in verification": the signing key is
 * rotated in the middle of a ledger, once within the same algorithm and
 * once to the other one. Everything signed before must still verify, in the
 * installation and offline, and a reader with only the new key must be told
 * "unknown key", not "changed".
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { checkAgainstCheckpoint, takeAuditCheckpoint, type AuditCheckpoint } from '../../src/audit/checkpoint.js';
import { keepAuditCheckpoint } from '../../src/audit/checkpoint-keeper.js';
import { verifyKeptCheckpoints } from '../../src/audit/checkpoint-verify.js';
import { buildAuditExport } from '../../src/audit/export.js';
import { verifyAuditExport } from '../../src/audit/export-verify.js';
import { getAuditLedger, initializeAuditLedger } from '../../src/audit/index.js';
import { resetConfig } from '../../src/core/config.js';
import { getKeystore, parseSignature, resetKeystore, setKeystore } from '../../src/core/crypto.js';
import { closeDatabase, runMigrations } from '../../src/core/database.js';
import { bootstrapKeystore } from '../../src/core/keystore.js';
import { ActorType, EventType } from '../../src/core/types.js';

const base = mkdtempSync(join(tmpdir(), 'aegis-rotation-'));
const dbPath = join(base, `ledger-${randomUUID()}.db`);
const kept = join(base, 'kept');
// A synthetic key-encryption key and key store for this run only.
const keystoreDir = join(base, 'keys');
const kek = randomBytes(32).toString('hex');
let n = 0;
const add = async (count: number) => {
  for (let i = 0; i < count; i++) await getAuditLedger().record({ eventType: EventType.STEP_COMPLETED, workflowId: 'wfl-r', actorId: 'actor', actorType: ActorType.SYSTEM, action: `step_${n++}`, inputs: {}, success: true });
};
const write = (name: string, value: unknown): string => { const file = join(base, name); writeFileSync(file, JSON.stringify(value)); return file; };
const keyIds: string[] = [];
let beforeRotation: AuditCheckpoint;

beforeAll(async () => {
  process.env['DATABASE_PATH'] = dbPath;
  resetConfig();
  setKeystore(bootstrapKeystore({ nodeEnv: 'test', dir: keystoreDir, kekHex: kek, profile: 'ed25519' }).keystore);
  runMigrations();
  await initializeAuditLedger();
  keyIds.push(getKeystore().verificationKeys()[0]!.key_id);
  await add(3);
  beforeRotation = takeAuditCheckpoint();
  expect(keepAuditCheckpoint(kept, new Date('2031-06-01T00:00:00.000Z')).outcome).toBe('kept');
  keyIds.push(getKeystore().rotateSigningKey());
  await add(2);
  expect(keepAuditCheckpoint(kept, new Date('2031-06-01T01:00:00.000Z')).outcome).toBe('kept');
  keyIds.push(getKeystore().rotateSigningKey('ecdsa-p256'));
  await add(2);
  expect(keepAuditCheckpoint(kept, new Date('2031-06-01T02:00:00.000Z')).outcome).toBe('kept');
});
afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
  rmSync(base, { recursive: true, force: true });
  delete process.env['DATABASE_PATH'];
  resetConfig();
  resetKeystore();
});

describe('the signing key rotated twice in the middle of a ledger', () => {
  it('each stretch of events names the key that signed it, and the ledger verifies as a whole', async () => {
    const signedBy = getAuditLedger().allInOrder().map((e) => parseSignature(e.signature)!.keyId);
    expect(signedBy).toEqual([keyIds[0], keyIds[0], keyIds[0], keyIds[1], keyIds[1], keyIds[2], keyIds[2]]);
    expect(new Set(keyIds).size).toBe(3);
    expect(await getAuditLedger().verifyChain()).toMatchObject({ valid: true, eventsChecked: 7, errors: [] });
  });

  it('a checkpoint signed with a key since retired still holds', () => {
    expect(parseSignature(beforeRotation.signature)!.keyId).toBe(keyIds[0]);
    expect(checkAgainstCheckpoint(beforeRotation)).toEqual({ holds: true, problems: [], eventsSince: 4 });
  });

  it('the same after the key store is opened again from disk, as a restart does', async () => {
    setKeystore(bootstrapKeystore({ nodeEnv: 'test', dir: keystoreDir, kekHex: kek, profile: 'ecdsa-p256' }).keystore);
    expect(getKeystore().verificationKeys().map((k) => [k.key_id, k.retired_at === null])).toEqual([[keyIds[0], false], [keyIds[1], false], [keyIds[2], true]]);
    expect((await getAuditLedger().verifyChain()).valid).toBe(true);
    expect(checkAgainstCheckpoint(beforeRotation).holds).toBe(true);
  });

  it('kept checkpoints: a key file for each set of keys, and the directory verifies offline', () => {
    expect(readdirSync(kept).filter((f) => f.startsWith('verification-keys-'))).toHaveLength(3);
    const report = verifyKeptCheckpoints(kept);
    expect(report).toMatchObject({ ok: true, checkpoints: 3, eventsCovered: 7, problems: [] });
    expect(report.keys.signedWith).toEqual([...keyIds].sort());
  });

  it('an export carries all three public keys and verifies offline; with only the newest key, older events are "unknown key", not "changed"', () => {
    const exported = buildAuditExport();
    expect(exported.publicKeys.map((k) => k.key_id).sort()).toEqual([...keyIds].sort());
    expect(JSON.stringify(exported)).not.toMatch(/PRIVATE|private_key|wrapped/);
    const file = write('export.json', exported);
    expect(verifyAuditExport(file, { checkpointFile: write('cp.json', beforeRotation) })).toMatchObject({
      ok: true, events: 7, signatures: { verified: 7, failed: 0, unknownKey: 0 }, chainUnbroken: true, checkpoint: 'holds', eventsSinceCheckpoint: 4,
    });

    const newestOnly = write('newest.json', exported.publicKeys.filter((k) => k.key_id === keyIds[2]));
    const partial = verifyAuditExport(file, { trustedKeysFile: newestOnly });
    expect(partial).toMatchObject({ ok: false, signatures: { verified: 2, failed: 0, unknownKey: 5 }, chainUnbroken: true });
    expect(partial.keys.signedWith).toEqual([keyIds[2]]);
    // And the checkpoint from before the rotation cannot be vouched for with that key alone.
    expect(verifyAuditExport(file, { trustedKeysFile: newestOnly, checkpointFile: write('cp2.json', beforeRotation) }).checkpoint).toBe('does_not_hold');
  });
});
