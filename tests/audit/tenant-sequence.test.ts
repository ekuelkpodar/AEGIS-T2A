/**
 * Enterprise M5: "versioned append-only records with tenant, monotonic
 * stream sequence". Each tenant's events carry the tenant's own count,
 * inside what the signature covers (ADR 0004).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { takeAuditCheckpoint, takeTenantCheckpoint } from '../../src/audit/checkpoint.js';
import { buildAuditExport } from '../../src/audit/export.js';
import { verifyAuditExport } from '../../src/audit/export-verify.js';
import { AuditLedger } from '../../src/audit/index.js';
import { resetConfig } from '../../src/core/config.js';
import { resetKeystore } from '../../src/core/crypto.js';
import { closeDatabase, execute, queryAll, runMigrations } from '../../src/core/database.js';
import { ActorType, EventType } from '../../src/core/types.js';

const dbPath = join(tmpdir(), `aegis-tenant-seq-${randomUUID()}.db`);
let ledger: AuditLedger;
const add = async (tenantId?: string) => ledger.record({
  eventType: EventType.STEP_COMPLETED, workflowId: 'wfl-s', actorId: 'actor', actorType: ActorType.SYSTEM, action: 'step', inputs: {}, success: true, ...(tenantId ? { tenantId } : {}),
});
const ids: Record<string, string[]> = { a: [], b: [], none: [] };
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

describe('a sequence number for each tenant\'s audit events', () => {
  it('each tenant counts its own events from 1; an event of no tenant carries no number', async () => {
    const order = ['a', 'b', 'none', 'a', 'a', 'b', 'none', 'a'];
    const numbers: Array<number | undefined> = [];
    for (const who of order) {
      const event = await add(who === 'none' ? undefined : `tenant-${who}`);
      ids[who]!.push(event.eventId);
      numbers.push(event.tenantSeq);
    }
    expect(numbers).toEqual([1, 1, undefined, 2, 3, 2, undefined, 4]);
    // As stored, and as read back.
    expect(queryAll<{ tenant_seq: number | null }>('SELECT tenant_seq FROM audit_events ORDER BY rowid').map((r) => r.tenant_seq)).toEqual([1, 1, null, 2, 3, 2, null, 4]);
    expect((await ledger.getEvent(ids['a']![2]!))!.tenantSeq).toBe(3);
    expect((await ledger.getEvent(ids['none']![0]!))!.tenantSeq).toBeUndefined();
    expect(await ledger.verifyChain()).toEqual({ valid: true, errors: [], eventsChecked: 8 });
    expect(await ledger.verifyChain(undefined, undefined, 'tenant-a')).toMatchObject({ valid: true, tenantEvents: 4 });
  });

  it('another ledger on the same database carries on from the stored numbers', async () => {
    const second = new AuditLedger();
    await second.initialize();
    const event = await second.record({ eventType: EventType.STEP_COMPLETED, workflowId: 'wfl-s', actorId: 'actor', actorType: ActorType.SYSTEM, action: 'step', inputs: {}, success: true, tenantId: 'tenant-b' });
    ids['b']!.push(event.eventId);
    expect(event.tenantSeq).toBe(3);
  });

  it('a copy of one tenant\'s events verifies by itself, by signatures and the tenant\'s numbers; a missing event shows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aegis-tenant-export-'));
    try {
      const write = (name: string, value: unknown): string => { const file = join(dir, name); writeFileSync(file, JSON.stringify(value)); return file; };
      const copy = buildAuditExport(new Date(), 'tenant-a');
      expect([copy.tenantId, copy.eventCount, copy.events.map((e) => e['tenantSeq'])]).toEqual(['tenant-a', 4, [1, 2, 3, 4]]);
      expect(copy.events.every((e) => e['tenantId'] === 'tenant-a')).toBe(true);
      const good = verifyAuditExport(write('a.json', copy));
      expect(good).toMatchObject({ ok: true, events: 4, signatures: { verified: 4, failed: 0, unknownKey: 0 }, chainUnbroken: null, tenantSequence: { unbroken: true, numbered: 4, unnumbered: 0 } });
      expect(good.limits.join(' ')).toMatch(/whether events are missing from its end is not shown/);

      // The second event taken out: every signature that is left is good, and the numbers skip.
      const cut = verifyAuditExport(write('cut.json', { ...copy, events: copy.events.filter((_, i) => i !== 1), eventCount: 3 }));
      expect(cut).toMatchObject({ ok: false, signatures: { verified: 3, failed: 0 }, tenantSequence: { unbroken: false } });
      expect(cut.problems.join(' ')).toMatch(/is number 3 where 2 was expected/);
      // The last one taken out: not shown, as the report's limits say.
      expect(verifyAuditExport(write('short.json', { ...copy, events: copy.events.slice(0, 3), eventCount: 3 })).ok).toBe(true);
      // Another tenant's event slipped in, or the copy relabelled as another tenant's.
      const other = buildAuditExport(new Date(), 'tenant-b');
      expect(verifyAuditExport(write('mixed.json', { ...copy, events: [...copy.events, other.events[0]], eventCount: 5, publicKeys: copy.publicKeys })).problems.join(' ')).toMatch(/is not an event of tenant tenant-a/);
      expect(verifyAuditExport(write('relabelled.json', { ...copy, tenantId: 'tenant-b' })).ok).toBe(false);
      // Against the tenant's own checkpoint: a copy that reaches it holds; one cut short of it does not.
      const cp = takeTenantCheckpoint('tenant-a', new Date('2031-07-01T00:00:00.000Z'));
      expect(cp).toMatchObject({ version: 1, kind: 'tenant', tenantId: 'tenant-a', tenantSeq: 4, lastEventId: ids['a']![3], takenAt: '2031-07-01T00:00:00.000Z' });
      const cpFile = write('tenant-cp.json', cp);
      expect(verifyAuditExport(write('a3.json', copy), { checkpointFile: cpFile })).toMatchObject({ ok: true, checkpoint: 'holds', eventsSinceCheckpoint: 0 });
      const cutShort = verifyAuditExport(write('short2.json', { ...copy, events: copy.events.slice(0, 3), eventCount: 3 }), { checkpointFile: cpFile });
      expect([cutShort.ok, cutShort.checkpoint]).toEqual([false, 'does_not_hold']);
      expect(cutShort.problems.join(' ')).toMatch(/reaches number 3 and the checkpoint names 4: events are missing from the end of the copy/);
      // A checkpoint changed after signing, another tenant's, and one of an earlier moment.
      expect(verifyAuditExport(write('a4.json', copy), { checkpointFile: write('forged.json', { ...cp, tenantSeq: 3, lastEventId: ids['a']![2] }) }).checkpoint).toBe('does_not_hold');
      expect(verifyAuditExport(write('a5.json', copy), { checkpointFile: write('b-cp.json', takeTenantCheckpoint('tenant-b')) }).problems.join(' ')).toMatch(/another tenant's/);
      expect(takeTenantCheckpoint('tenant-with-no-events')).toMatchObject({ tenantSeq: 0, lastEventId: null });
      // A tenant's checkpoint says nothing a copy of the whole ledger can be checked against.
      expect(verifyAuditExport(write('all2.json', buildAuditExport()), { checkpointFile: cpFile }).checkpoint).toBe('does_not_hold');
      // A checkpoint is of the whole ledger and is refused for one tenant's copy, so that it cannot seem to vouch for it.
      const withCheckpoint = verifyAuditExport(write('a2.json', copy), { checkpointFile: write('cp.json', takeAuditCheckpoint()) });
      expect([withCheckpoint.ok, withCheckpoint.checkpoint]).toEqual([false, 'does_not_hold']);
      // The copy of the whole ledger is unchanged in kind: no tenant, and the chain is followed.
      expect(verifyAuditExport(write('all.json', buildAuditExport()))).toMatchObject({ ok: true, chainUnbroken: true, tenantSequence: null });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the database refuses a number a tenant already has', () => {
    expect(() => execute(
      `INSERT INTO audit_events (event_id, timestamp, event_type, actor_id, actor_type, action, inputs_hash, success, signature, previous_event_hash, tenant_id, tenant_seq)
       VALUES ('evt_dup', '2031-01-01T00:00:00.000Z', 'step_completed', 'x', 'system', 'step', 'h', 1, 's', 'p', 'tenant-a', 2)`)).toThrow(/UNIQUE/);
  });

  it('the number is inside the signature: renumbering an event is found', async () => {
    execute('DROP TRIGGER audit_events_no_update');
    execute('UPDATE audit_events SET tenant_seq = 9 WHERE event_id = ?', [ids['a']![3]!]);
    const whole = await ledger.verifyChain();
    expect(whole.valid).toBe(false);
    expect(whole.errors).toContain(`Signature does not verify at event ${ids['a']![3]}: its stored fields were changed after it was written`);
    expect(whole.errors).toContain(`Tenant tenant-a's events are not in sequence at event ${ids['a']![3]}: number 9 where 4 was expected`);
    execute('UPDATE audit_events SET tenant_seq = 4 WHERE event_id = ?', [ids['a']![3]!]);
    expect((await ledger.verifyChain()).valid).toBe(true);
  });

  it('an event of a tenant removed from the middle: the tenant is told its own numbers skip, and another tenant only that something is wrong elsewhere', async () => {
    execute('DROP TRIGGER audit_events_no_delete');
    execute('DELETE FROM audit_events WHERE event_id = ?', [ids['a']![1]!]);
    const own = await ledger.verifyChain(undefined, undefined, 'tenant-a');
    expect(own.valid).toBe(false);
    expect(own.errors).toContain(`Your events are not in sequence at event ${ids['a']![2]}: number 3 where 2 was expected; an event of yours is missing, or was added or moved`);
    expect(own.tenantEvents).toBe(3);
    const other = await ledger.verifyChain(undefined, undefined, 'tenant-b');
    expect(other.valid).toBe(false);
    expect(other.errors.join(' ')).not.toContain(ids['a']![2]!);
    expect(other.errors.join(' ')).toMatch(/outside your tenant/);
    // A part of the chain that starts after the gap: the numbers run on from the first one seen.
    const part = await ledger.verifyChain(ids['a']![2]!, undefined);
    expect(part.errors.filter((e) => e.includes('not in sequence'))).toEqual([]);
  });
});
