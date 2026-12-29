/**
 * Enterprise M5, the offline verifier: "Test changed content, wrong key,
 * missing records, reordered records, legacy ranges, partial exports and
 * unavailable trust anchors." One test for each, on one copy of a ledger.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateKeyPairSync, randomUUID } from 'crypto';
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { takeAuditCheckpoint } from '../../src/audit/checkpoint.js';
import { buildAuditExport } from '../../src/audit/export.js';
import { verifyAuditExport, type AuditExportFile } from '../../src/audit/export-verify.js';
import { AuditLedger } from '../../src/audit/index.js';
import { resetConfig } from '../../src/core/config.js';
import { resetKeystore } from '../../src/core/crypto.js';
import { computeKeyId } from '../../src/core/keystore.js';
import { closeDatabase, runMigrations } from '../../src/core/database.js';
import { ActorType, EventType } from '../../src/core/types.js';

const dbPath = join(tmpdir(), `aegis-export-cases-${randomUUID()}.db`);
const dir = mkdtempSync(join(tmpdir(), 'aegis-export-cases-'));
const write = (name: string, value: unknown): string => { const file = join(dir, name); writeFileSync(file, JSON.stringify(value)); return file; };
let copy: AuditExportFile;
let checkpointFile: string;
const withEvents = (events: AuditExportFile['events']): AuditExportFile => ({ ...copy, events, eventCount: events.length });

beforeAll(async () => {
  process.env['DATABASE_PATH'] = dbPath;
  resetConfig();
  resetKeystore();
  runMigrations();
  const ledger = new AuditLedger();
  await ledger.initialize();
  for (let i = 0; i < 6; i++) {
    await ledger.record({ eventType: EventType.STEP_COMPLETED, workflowId: 'wfl-c', actorId: 'actor', actorType: ActorType.SYSTEM, action: `step-${i}`, inputs: { i }, success: true });
  }
  copy = buildAuditExport();
  checkpointFile = write('checkpoint.json', takeAuditCheckpoint());
});
afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
  rmSync(dir, { recursive: true, force: true });
  delete process.env['DATABASE_PATH'];
  resetConfig();
  resetKeystore();
});

describe('the offline verifier of an audit export, case by case', () => {
  it('as taken: everything verifies and the checkpoint holds', () => {
    expect(verifyAuditExport(write('good.json', copy), { checkpointFile })).toMatchObject({
      ok: true, events: 6, signatures: { verified: 6, failed: 0, unknownKey: 0, legacy: 0 }, startsAtFirstEvent: true, chainUnbroken: true, checkpoint: 'holds', problems: [],
    });
  });

  it('changed content: the event is named, and the chain is not blamed', () => {
    const events = copy.events.map((e, i) => (i === 2 ? { ...e, action: 'something-else' } : e));
    const report = verifyAuditExport(write('changed.json', withEvents(events)));
    expect(report).toMatchObject({ ok: false, signatures: { verified: 5, failed: 1 }, chainUnbroken: true });
    expect(report.problems).toEqual([`Event ${copy.events[2]!.eventId}: the signature does not match: the event was changed after it was written`]);
  });

  it('wrong key: a key file that lists another key vouches for nothing', () => {
    const pair = generateKeyPairSync('ed25519');
    const other = { keyId: computeKeyId(pair.publicKey), publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(), algorithm: 'ed25519' };
    const wrong = write('wrong-keys.json', [{ ...copy.publicKeys[0]!, key_id: other.keyId, public_key_pem: other.publicKeyPem, algorithm: other.algorithm }]);
    const report = verifyAuditExport(write('good2.json', copy), { trustedKeysFile: wrong, checkpointFile });
    expect(report).toMatchObject({ ok: false, signatures: { verified: 0, failed: 0, unknownKey: 6 }, chainUnbroken: true, checkpoint: 'does_not_hold' });
    // A known key id put on another key's material: the id is not the hash of that key, so the key is not used at all.
    const forged = write('forged-keys.json', [{ ...copy.publicKeys[0]!, public_key_pem: other.publicKeyPem, algorithm: other.algorithm }]);
    const withForged = verifyAuditExport(write('good3.json', copy), { trustedKeysFile: forged });
    expect(withForged).toMatchObject({ ok: false, signatures: { verified: 0 } });
    expect(withForged.problems.join(' ')).toMatch(/its id is not the hash of the key/);
  });

  it('missing records: from the middle the chain breaks there; from the end only a checkpoint shows it', () => {
    const middle = verifyAuditExport(write('middle.json', withEvents(copy.events.filter((_, i) => i !== 3))));
    expect(middle).toMatchObject({ ok: false, signatures: { verified: 5, failed: 0 }, chainUnbroken: false, startsAtFirstEvent: true });
    expect(middle.problems).toEqual([`Event ${copy.events[4]!.eventId}: does not follow the event before it: an event was removed, added or moved here`]);
    const end = write('end.json', withEvents(copy.events.slice(0, 4)));
    const alone = verifyAuditExport(end);
    expect(alone.ok).toBe(true);
    expect(alone.limits.join(' ')).toMatch(/No checkpoint was given/);
    expect(verifyAuditExport(end, { checkpointFile })).toMatchObject({ ok: false, checkpoint: 'does_not_hold', chainUnbroken: true });
  });

  it('reordered records: two events swapped are found though every signature is good', () => {
    const events = [...copy.events];
    [events[1], events[2]] = [events[2]!, events[1]!];
    const report = verifyAuditExport(write('swapped.json', withEvents(events)));
    expect(report).toMatchObject({ ok: false, signatures: { verified: 6, failed: 0, unknownKey: 0, legacy: 0 }, chainUnbroken: false });
    expect(report.problems[0]).toBe(`Event ${copy.events[2]!.eventId}: does not follow the event before it: an event was removed, added or moved here`);
  });

  it('a partial export: said to start in the middle, with its own events still in order; never passed as the whole', () => {
    const part = write('part.json', withEvents(copy.events.slice(2)));
    const report = verifyAuditExport(part);
    expect(report).toMatchObject({ ok: false, events: 4, signatures: { verified: 4, failed: 0 }, startsAtFirstEvent: false, chainUnbroken: true });
    expect(report.problems).toEqual([`Event ${copy.events[2]!.eventId}: the copy does not start at the ledger's first event: it is a part of the ledger, or events were removed from its start`]);
    // A part with one of its own events removed: both are said.
    expect(verifyAuditExport(write('part-cut.json', withEvents(copy.events.slice(2).filter((_, i) => i !== 1))))).toMatchObject({ startsAtFirstEvent: false, chainUnbroken: false });
    // And a checkpoint of the whole ledger does not hold for a part.
    expect(verifyAuditExport(part, { checkpointFile }).checkpoint).toBe('does_not_hold');
  });

  it('legacy records: a signature that names no key is counted as that, not as verified and not as changed', () => {
    const events = copy.events.map((e, i) => (i < 2 ? { ...e, signature: 'a'.repeat(64) } : e));
    const report = verifyAuditExport(write('legacy.json', withEvents(events)));
    expect(report).toMatchObject({ ok: false, signatures: { verified: 4, failed: 0, unknownKey: 0, legacy: 2 } });
    expect(report.problems.slice(0, 2)).toEqual([0, 1].map((i) => `Event ${copy.events[i]!.eventId}: its signature is in an older form that names no key: it cannot be checked`));
    // The link out of a record depends on its signature, so the first record after the legacy ones cannot be tied to them.
    expect(report.problems.join(' ')).not.toMatch(/was changed after it was written/);
  });

  it('unavailable trust anchors: no keys at all is said plainly, and nothing counts as verified', () => {
    const report = verifyAuditExport(write('nokeys.json', { ...copy, publicKeys: [] }));
    expect(report).toMatchObject({ ok: false, signatures: { verified: 0 } });
    expect(report.problems.join(' ')).toMatch(/No usable public key was found/);
    expect(verifyAuditExport(write('good4.json', copy), { trustedKeysFile: join(dir, 'not-there.json') }).ok).toBe(false);
    // Keys read from the copy itself: the report says what that does and does not show.
    expect(verifyAuditExport(write('good5.json', copy)).limits.join(' ')).toMatch(/read from the export itself: whoever wrote the file could have written both/);
  });
});
