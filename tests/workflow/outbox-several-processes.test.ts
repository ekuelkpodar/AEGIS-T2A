/**
 * Enterprise M4: several consumer processes on one outbox, one of them
 * killed while it holds a row. Every row must be acted on once, in order
 * within its workflow, and nothing may be left held for good.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, execute, queryAll, runMigrations } from '../../src/core/database.js';
import { WorkflowEngine } from '../../src/workflow/index.js';
import { outboxBacklog } from '../../src/workflow/outbox.js';
import { seedWorkflow } from '../helpers/workflow-seed.js';

const dbPath = join(tmpdir(), `aegis-outbox-procs-${randomUUID()}.db`);
const root = join(__dirname, '../..');
const children: ChildProcess[] = [];
beforeAll(() => {
  process.env['DATABASE_PATH'] = dbPath;
  resetConfig();
  runMigrations();
  execute('CREATE TABLE test_consumed (outbox_id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, seq INTEGER NOT NULL, consumer TEXT NOT NULL, attempt INTEGER NOT NULL)');
});
afterAll(() => {
  for (const child of children) if (child.exitCode === null && child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } }
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
  delete process.env['DATABASE_PATH'];
  resetConfig();
});

const consumer = (name: string, startAt: number, env: Record<string, string> = {}) => {
  const child = spawn(join(root, 'node_modules/.bin/tsx'), [join(root, 'tests/tools/outbox-consumer.ts'), name, String(startAt)], {
    cwd: root, env: { ...process.env, DATABASE_PATH: dbPath, LOG_LEVEL: 'fatal', OUTBOX_LEASE_MS: '500', ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  });
  children.push(child);
  let [stdout, stderr] = ['', ''];
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  return {
    child,
    said: (text: string) => stdout.includes(text),
    out: () => stdout,
    done: new Promise<{ code: number | null; stderr: string }>((resolve) => child.on('close', (code) => resolve({ code, stderr: stderr.slice(-500) }))),
  };
};

describe('several consumer processes on one outbox', () => {
  it('200 rows, three consumers, one killed while holding a row: each row acted on once and in order', async () => {
    const engine = new WorkflowEngine();
    await engine.initialize();
    const WORKFLOWS = 40;
    const path = ['running', 'paused', 'running', 'completed']; // after `pending`: five rows a workflow
    const ids: string[] = [];
    for (let i = 0; i < WORKFLOWS; i++) ids.push((await seedWorkflow(engine)).workflowId);
    for (const status of path) for (const id of ids) execute('UPDATE workflows SET status = ?, updated_at = ? WHERE workflow_id = ?', [status, new Date().toISOString(), id]);
    const TOTAL = WORKFLOWS * (path.length + 1);
    expect(outboxBacklog().undelivered).toBe(TOTAL);

    const startAt = Date.now() + 3000;
    const victim = consumer('victim', startAt, { OUTBOX_HANG_AT: '7' });
    const others = [consumer('alpha', startAt), consumer('beta', startAt)];
    // The victim takes its seventh row and stops there; it is killed with the row in its hands.
    for (let i = 0; i < 400 && !victim.said('hanging '); i++) await new Promise((resolve) => setTimeout(resolve, 25));
    expect(victim.said('hanging '), 'the victim never reached its seventh row').toBe(true);
    const heldId = /hanging (\S+)/.exec(victim.out())![1]!;
    // Still running, with the row in its hands; killed with its whole process group.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(victim.child.exitCode).toBeNull();
    process.kill(-victim.child.pid!, 'SIGKILL');
    expect((await victim.done).code).toBeNull(); // ended by the signal, not by itself

    const results = await Promise.all(others.map((o) => o.done));
    expect(results.map((r) => r.code), results.map((r) => r.stderr).join('\n')).toEqual([0, 0]);

    const consumed = queryAll<{ outbox_id: string; workflow_id: string; seq: number; consumer: string; attempt: number }>('SELECT outbox_id, workflow_id, seq, consumer, attempt FROM test_consumed ORDER BY rowid');
    // Each row once (the table's primary key would have refused a second), and none missing.
    expect(consumed).toHaveLength(TOTAL);
    expect(outboxBacklog().undelivered).toBe(0);
    // In order within each workflow, whoever handled which row.
    for (const id of ids) expect(consumed.filter((c) => c.workflow_id === id).map((c) => c.seq), id).toEqual([1, 2, 3, 4, 5]);
    // The row the victim held was handed out again after its lease, to one of the others.
    const held = consumed.find((c) => c.outbox_id === heldId)!;
    expect(held.attempt).toBeGreaterThanOrEqual(2);
    expect(['alpha', 'beta']).toContain(held.consumer);
    // All three took part before the kill, so the rows really were shared out.
    const by = (name: string) => consumed.filter((c) => c.consumer === name).length;
    expect(by('victim')).toBe(6);
    expect(by('alpha')).toBeGreaterThan(0);
    expect(by('beta')).toBeGreaterThan(0);
  }, 120_000);
});
