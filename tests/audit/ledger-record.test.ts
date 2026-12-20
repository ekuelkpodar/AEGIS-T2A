import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AuditLedger } from '../../src/audit/index.js';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, runMigrations } from '../../src/core/database.js';
import { ActorType, EventType } from '../../src/core/types.js';

const dbPath = join(tmpdir(), `aegis-ledger-record-${randomUUID()}.db`);
let saved: string | undefined;

beforeAll(() => {
  saved = process.env['DATABASE_PATH'];
  process.env['DATABASE_PATH'] = dbPath;
  resetConfig();
  runMigrations();
});

afterAll(() => {
  closeDatabase();
  if (saved === undefined) delete process.env['DATABASE_PATH'];
  else process.env['DATABASE_PATH'] = saved;
  resetConfig();
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
  }
});

describe('AuditLedger.record', () => {
  it('persists events with every column and keeps the chain valid', async () => {
    const ledger = new AuditLedger();
    await ledger.initialize();

    const first = await ledger.record({
      eventType: EventType.APPROVAL_DENIED,
      workflowId: 'wfl-1',
      actorId: 'alice',
      actorType: ActorType.USER,
      action: 'self_approval_refused',
      inputs: { decision: 'approved' },
      success: false,
    });
    const second = await ledger.record({
      eventType: EventType.APPROVAL_GRANTED,
      workflowId: 'wfl-1',
      actorId: 'bob',
      actorType: ActorType.USER,
      action: 'approve_workflow',
      inputs: { decision: 'approved' },
      success: true,
      durationMs: 5,
    });

    const stored = await ledger.getEvent(first.eventId);
    expect(stored).toMatchObject({ actorId: 'alice', action: 'self_approval_refused', success: false });
    expect(stored?.signature).toBe(first.signature);
    expect(second.previousEventHash).not.toBe(first.previousEventHash);

    const chain = await ledger.verifyChain();
    expect(chain).toEqual({ valid: true, errors: [], eventsChecked: 2 });
  });
});
