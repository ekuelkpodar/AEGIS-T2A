/**
 * Several operating-system processes writing audit events to one database
 * file at the same time, as the API and a worker do. They must build one
 * chain. The second test is the 1,000 concurrent appends the enterprise
 * brief asks for (M5): four processes, 250 events each.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'child_process';
import { randomBytes, randomUUID } from 'crypto';
import { existsSync, mkdtempSync, rmSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AuditLedger } from '../../src/audit/index.js';
import { resetConfig } from '../../src/core/config.js';
import { resetKeystore, setKeystore } from '../../src/core/crypto.js';
import { bootstrapKeystore } from '../../src/core/keystore.js';
import { closeDatabase, queryAll, runMigrations } from '../../src/core/database.js';

const dbPath = join(tmpdir(), `aegis-audit-procs-${randomUUID()}.db`);
const root = join(__dirname, '../..');
// The three processes share one keystore, as an installation's processes do: a synthetic key-encryption key
// made for this run, and a keystore file created here before the writers start.
const keystoreDir = mkdtempSync(join(tmpdir(), 'aegis-audit-procs-keys-'));
const shared = { DATABASE_PATH: dbPath, AEGIS_KEYSTORE_DIR: keystoreDir, AEGIS_KEK: randomBytes(32).toString('hex') };
const before: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [k, v] of Object.entries(shared)) { before[k] = process.env[k]; process.env[k] = v; }
  resetConfig();
  // Created here, opened by each writer: the application's start does the same with its persisted keystore.
  const made = bootstrapKeystore({ nodeEnv: 'test', dir: keystoreDir, kekHex: shared.AEGIS_KEK, profile: 'ed25519' });
  if (made.source !== 'created') throw new Error('the keystore for this test was not created');
  setKeystore(made.keystore);
  runMigrations();
});
afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
  for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(keystoreDir, { recursive: true, force: true });
  resetConfig();
  resetKeystore();
});

const writer = (name: string, count: number, startAt: number, tenant?: string) => new Promise<{ code: number | null; stderr: string }>((resolve) => {
  const child = spawn(join(root, 'node_modules/.bin/tsx'), [join(root, 'tests/tools/audit-writer.ts'), name, String(count), String(startAt)], {
    cwd: root, env: { ...process.env, ...shared, LOG_LEVEL: 'fatal', ...(tenant ? { WRITER_TENANT: tenant } : {}) }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  child.on('close', (code) => resolve({ code, stderr: stderr.slice(-500) }));
});

describe('two processes writing audit events at once', () => {
  it('every event is written, each follows another, and the chain verifies', async () => {
    const COUNT = 300;
    // Both get ready, then start writing at the same moment.
    const startAt = Date.now() + 2500;
    const results = await Promise.all([writer('alpha', COUNT, startAt), writer('beta', COUNT, startAt)]);
    expect(results.map((r) => r.code), results.map((r) => r.stderr).join('\n')).toEqual([0, 0]);

    const rows = queryAll<{ actor_id: string; previous_event_hash: string }>('SELECT actor_id, previous_event_hash FROM audit_events ORDER BY rowid');
    expect(rows).toHaveLength(2 * COUNT);
    // No two events claim the same predecessor.
    expect(new Set(rows.map((r) => r.previous_event_hash)).size).toBe(2 * COUNT);
    // The two really did write at the same time: somewhere one's event sits between two of the other's.
    const switches = rows.filter((r, i) => i > 0 && r.actor_id.split('-')[0] !== rows[i - 1]!.actor_id.split('-')[0]).length;
    expect(switches).toBeGreaterThan(3);

    const ledger = new AuditLedger();
    await ledger.initialize();
    expect(await ledger.verifyChain()).toEqual({ valid: true, errors: [], eventsChecked: 2 * COUNT });
  }, 60_000);

  it('1,000 appends from four processes at once: no gap, no fork, and the chain verifies', async () => {
    const before = queryAll<{ n: number }>('SELECT COUNT(*) AS n FROM audit_events')[0]!.n;
    const EACH = 250;
    const names = ['north', 'south', 'east', 'west'];
    const startAt = Date.now() + 3000;
    // Two tenants, two processes each: each tenant's own numbers are given out by two processes at once.
    const tenantOf = (name: string) => (name === 'north' || name === 'south' ? 'tenant-ns' : 'tenant-ew');
    const results = await Promise.all(names.map((name) => writer(name, EACH, startAt, tenantOf(name))));
    expect(results.map((r) => r.code), results.map((r) => r.stderr).join('\n')).toEqual([0, 0, 0, 0]);
    // Each tenant's 500 events are numbered 1 to 500, in the order written, with no gap and no repeat.
    for (const tenant of ['tenant-ns', 'tenant-ew']) {
      const numbers = queryAll<{ tenant_seq: number }>('SELECT tenant_seq FROM audit_events WHERE tenant_id = ? ORDER BY rowid', [tenant]).map((r) => r.tenant_seq);
      expect(numbers).toEqual(Array.from({ length: 2 * EACH }, (_, i) => i + 1));
    }

    const rows = queryAll<{ actor_id: string; previous_event_hash: string }>('SELECT actor_id, previous_event_hash FROM audit_events ORDER BY rowid');
    const added = rows.slice(before);
    // No gap: every one of the 1,000 was written, and each writer's own events are all there, in its order.
    expect(added).toHaveLength(names.length * EACH);
    for (const name of names) {
      expect(added.filter((r) => r.actor_id.startsWith(`${name}-`)).map((r) => r.actor_id)).toEqual(Array.from({ length: EACH }, (_, i) => `${name}-${i}`));
    }
    // No fork: no two events anywhere in the table claim the same predecessor.
    expect(new Set(rows.map((r) => r.previous_event_hash)).size).toBe(rows.length);

    const ledger = new AuditLedger();
    await ledger.initialize();
    expect(await ledger.verifyChain()).toEqual({ valid: true, errors: [], eventsChecked: rows.length });
  }, 90_000);
});
