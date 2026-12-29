/**
 * Several processes recording registry events for one tenant at the same
 * time (two instances of the API). Each must get the next sequence number;
 * none may fail because another wrote first.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'child_process';
import { randomBytes, randomUUID } from 'crypto';
import { existsSync, mkdtempSync, rmSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resetConfig } from '../../src/core/config.js';
import { resetKeystore, setKeystore } from '../../src/core/crypto.js';
import { closeDatabase, runMigrations } from '../../src/core/database.js';
import { bootstrapKeystore } from '../../src/core/keystore.js';
import { checkRegistryChain, listRegistryEvents } from '../../src/release/registry.js';

const dbPath = join(tmpdir(), `aegis-registry-procs-${randomUUID()}.db`);
const root = join(__dirname, '../..');
const keystoreDir = mkdtempSync(join(tmpdir(), 'aegis-registry-procs-keys-'));
// A synthetic key-encryption key made for this run; the keystore is created here and opened by each writer.
const shared = { DATABASE_PATH: dbPath, AEGIS_KEYSTORE_DIR: keystoreDir, AEGIS_KEK: randomBytes(32).toString('hex') };
const before: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [k, v] of Object.entries(shared)) { before[k] = process.env[k]; process.env[k] = v; }
  resetConfig();
  setKeystore(bootstrapKeystore({ nodeEnv: 'test', dir: keystoreDir, kekHex: shared.AEGIS_KEK, profile: 'ed25519' }).keystore);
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

const writer = (tenant: string, name: string, count: number, startAt: number) => new Promise<{ code: number | null; stderr: string }>((resolve) => {
  const child = spawn(join(root, 'node_modules/.bin/tsx'), [join(root, 'tests/tools/registry-writer.ts'), tenant, name, String(count), String(startAt)], {
    cwd: root, env: { ...process.env, ...shared, LOG_LEVEL: 'fatal' }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  child.on('close', (code) => resolve({ code, stderr: stderr.slice(-500) }));
});

describe('several processes recording registry events for one tenant at once', () => {
  it('every event is recorded, numbered without a gap, and the chain checks', async () => {
    const EACH = 150;
    const names = ['alpha', 'beta', 'gamma'];
    const startAt = Date.now() + 3000;
    const results = await Promise.all(names.map((name) => writer('tenant-procs', name, EACH, startAt)));
    expect(results.map((r) => r.code), results.map((r) => r.stderr).join('\n')).toEqual([0, 0, 0]);

    const events = listRegistryEvents('tenant-procs');
    expect(events).toHaveLength(names.length * EACH);
    expect(checkRegistryChain(events)).toEqual([]);
    for (const name of names) {
      expect(events.filter((e) => e.actor.id === name).map((e) => e.subject)).toEqual(Array.from({ length: EACH }, (_, i) => `${name}-${i}`));
    }
  }, 90_000);
});
