/**
 * Enterprise M5, legal holds (ADR 0005): a hold is placed and released on
 * the record, and while it is in force this program's own removals pass
 * over what it covers.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { getAuditLedger } from '../../src/audit/index.js';
import { holdCovers, LegalHoldError, listLegalHolds, placeLegalHold, releaseLegalHold } from '../../src/audit/legal-hold.js';
import { resetConfig } from '../../src/core/config.js';
import { resetKeystore } from '../../src/core/crypto.js';
import { closeDatabase, execute, queryAll, runMigrations } from '../../src/core/database.js';
import { purgeDeliveredOutbox } from '../../src/workflow/outbox.js';
import { loadPlanPayload, purgeExpiredPayloads } from '../../src/workflow/temporal/payload-store.js';

const dbPath = join(tmpdir(), `aegis-legal-hold-${randomUUID()}.db`);
const OLD = '2020-01-01T00:00:00.000Z';
/** Two delivered rows for a workflow of this tenant (the newest of a workflow always stays, so one can go). */
const outboxRows = (workflowId: string, tenantId: string | null) => {
  for (const seq of [1, 2]) {
    execute(`INSERT INTO workflow_outbox (outbox_id, workflow_id, tenant_id, seq, topic, payload, created_at, delivered_at) VALUES (?, ?, ?, ?, 'workflow.status', '{}', ?, ?)`,
      [`${workflowId}:${seq}`, workflowId, tenantId, seq, OLD, OLD]);
  }
};
const payload = (id: string, tenantId: string | null) => {
  execute(`INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at, tenant_id)
           VALUES (?, 'int', 1, '[]', 0, 0, 'low', 0, 'c', ?, ?, ?)`, [`plan-${id}`, OLD, OLD, tenantId]);
  execute(`INSERT INTO workflow_payloads (payload_id, plan_id, intent_id, payload_json, size_bytes, created_at, expires_at) VALUES (?, ?, 'int', '{}', 2, ?, ?)`, [`pay-${id}`, `plan-${id}`, OLD, OLD]);
};
const outboxLeft = () => queryAll<{ outbox_id: string }>('SELECT outbox_id FROM workflow_outbox ORDER BY outbox_id').map((r) => r.outbox_id);
const payloadsLeft = () => queryAll<{ payload_id: string }>('SELECT payload_id FROM workflow_payloads ORDER BY payload_id').map((r) => r.payload_id);
const lastEvents = async (n: number) => (await getAuditLedger().query({ limit: n })).map((e) => [e.eventType, e.actorId, e.tenantId ?? null]);

beforeAll(async () => {
  process.env['DATABASE_PATH'] = dbPath;
  resetConfig();
  resetKeystore();
  runMigrations();
  await getAuditLedger().initialize();
  execute('PRAGMA foreign_keys = OFF'); // rows are seeded without their intents
});
afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
  delete process.env['DATABASE_PATH'];
  resetConfig();
  resetKeystore();
});

describe('legal holds', () => {
  let holdA = '';
  it('placing one is on the ledger as that tenant\'s event, without the reason; a hold needs a reason', async () => {
    const hold = await placeLegalHold({ tenantId: 'tenant-a', reason: '  Matter 7: preserve everything  ', by: 'root.admin' }, new Date('2031-02-03T04:05:06.000Z'));
    holdA = hold.holdId;
    expect(hold).toEqual({ holdId: holdA, tenantId: 'tenant-a', reason: 'Matter 7: preserve everything', placedBy: 'root.admin', placedAt: '2031-02-03T04:05:06.000Z', releasedBy: null, releasedAt: null });
    expect(await lastEvents(1)).toEqual([['legal_hold_placed', 'root.admin', 'tenant-a']]);
    expect(JSON.stringify(getAuditLedger().allInOrder())).not.toContain('Matter 7');
    expect([holdCovers('tenant-a'), holdCovers('tenant-b'), holdCovers(null)]).toEqual([true, false, false]);
    await expect(placeLegalHold({ tenantId: null, reason: '   ', by: 'root.admin' })).rejects.toThrow(LegalHoldError);
    expect(listLegalHolds()).toHaveLength(1);
  });

  it('both purges pass over the held tenant\'s rows and remove the others\'', () => {
    outboxRows('wf-a', 'tenant-a');
    outboxRows('wf-b', 'tenant-b');
    outboxRows('wf-none', null);
    payload('a', 'tenant-a');
    payload('b', 'tenant-b');
    payload('none', null);
    expect(purgeDeliveredOutbox(new Date())).toBe(2);
    expect(outboxLeft()).toEqual(['wf-a:1', 'wf-a:2', 'wf-b:2', 'wf-none:2']);
    // An expired payload under a hold reads as expired, and is still there.
    expect(loadPlanPayload('pay-a')).toBeNull();
    expect(purgeExpiredPayloads()).toBe(2);
    expect(payloadsLeft()).toEqual(['pay-a']);
  });

  it('released: on the ledger, never deleted, not released twice; the purges then take the rows', async () => {
    const released = await releaseLegalHold(holdA, 'root.second', new Date('2031-03-03T00:00:00.000Z'));
    expect([released.releasedBy, released.releasedAt]).toEqual(['root.second', '2031-03-03T00:00:00.000Z']);
    expect(await lastEvents(1)).toEqual([['legal_hold_released', 'root.second', 'tenant-a']]);
    await expect(releaseLegalHold(holdA, 'root.second')).rejects.toMatchObject({ code: 'already_released' });
    await expect(releaseLegalHold('hold_nope', 'root.second')).rejects.toMatchObject({ code: 'not_found' });
    expect(listLegalHolds()).toHaveLength(1);
    expect(listLegalHolds({ activeOnly: true })).toEqual([]);
    expect(holdCovers('tenant-a')).toBe(false);
    expect(purgeDeliveredOutbox(new Date())).toBe(1);
    expect(purgeExpiredPayloads()).toBe(1);
    expect([outboxLeft(), payloadsLeft()]).toEqual([['wf-a:2', 'wf-b:2', 'wf-none:2'], []]);
  });

  it('a hold on the installation covers every tenant\'s rows and rows of no tenant; two holds: both must be released', async () => {
    const all = await placeLegalHold({ tenantId: null, reason: 'Everything', by: 'root.admin' });
    expect((await lastEvents(1))[0]).toEqual(['legal_hold_placed', 'root.admin', null]);
    const alsoB = await placeLegalHold({ tenantId: 'tenant-b', reason: 'Matter 9', by: 'root.admin' });
    execute('DELETE FROM workflow_outbox');
    outboxRows('wf-b2', 'tenant-b');
    outboxRows('wf-none2', null);
    payload('b2', 'tenant-b');
    payload('none2', null);
    expect([holdCovers('tenant-b'), holdCovers('tenant-z'), holdCovers(null)]).toEqual([true, true, true]);
    expect([purgeDeliveredOutbox(new Date()), purgeExpiredPayloads()]).toEqual([0, 0]);
    await releaseLegalHold(all.holdId, 'root.admin');
    expect([purgeDeliveredOutbox(new Date()), purgeExpiredPayloads()]).toEqual([1, 1]); // tenant-b is still held by its own
    expect([outboxLeft(), payloadsLeft()]).toEqual([['wf-b2:1', 'wf-b2:2', 'wf-none2:2'], ['pay-b2']]);
    await releaseLegalHold(alsoB.holdId, 'root.admin');
    expect([purgeDeliveredOutbox(new Date()), purgeExpiredPayloads()]).toEqual([1, 1]);
    expect((await getAuditLedger().verifyChain()).valid).toBe(true);
  });
});
