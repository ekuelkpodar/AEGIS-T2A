/**
 * Enterprise M5: "versioned append-only records with tenant, monotonic
 * stream sequence". Each tenant's events carry the tenant's own count,
 * inside what the signature covers (ADR 0004).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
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
