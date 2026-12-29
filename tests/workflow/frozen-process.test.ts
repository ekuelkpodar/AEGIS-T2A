/**
 * Enterprise M4, "short leases with fencing", with a process that is really
 * frozen: a runner stops (SIGSTOP) between two steps, as a paused container
 * or a suspended virtual machine would. Its heartbeats stop with it. An
 * engine in another process takes the run for interrupted and ends it. The
 * runner is then woken (SIGCONT) and must send nothing more and leave the
 * stored state alone.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import { existsSync, readFileSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, execute, queryAll, queryOne, runMigrations } from '../../src/core/database.js';
import { WorkflowEngine } from '../../src/workflow/index.js';
import { seedWorkflow } from '../helpers/workflow-seed.js';

const dbPath = join(tmpdir(), `aegis-frozen-${randomUUID()}.db`);
const root = join(__dirname, '../..');
const children: ChildProcess[] = [];
beforeAll(() => {
  process.env['DATABASE_PATH'] = dbPath;
  resetConfig();
  runMigrations();
  execute('CREATE TABLE test_sends (runner TEXT NOT NULL, step_id TEXT NOT NULL, at TEXT NOT NULL)');
});
afterAll(() => {
  for (const child of children) if (child.exitCode === null && child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } }
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
  delete process.env['DATABASE_PATH'];
  resetConfig();
});

/** The state letter of a process as the kernel reports it: T is stopped. */
const processState = (pid: number): string => readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]![0]!;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const frozenRunner = async (workflowId: string, freezeAfter: number) => {
  const name = `sleeper-${randomUUID().slice(0, 8)}`;
  const child = spawn(join(root, 'node_modules/.bin/tsx'), [join(root, 'tests/tools/engine-runner.ts'), workflowId, name, '0'], {
    cwd: root, env: { ...process.env, DATABASE_PATH: dbPath, LOG_LEVEL: 'fatal', RUNNER_FREEZE_AFTER: String(freezeAfter) }, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  });
  children.push(child);
  let stdout = '';
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
  const done = new Promise<string>((resolve) => child.on('close', () => resolve(/RESULT (.*)/.exec(stdout)?.[1] ?? '')));
  const marker = () => queryOne<{ at: string }>("SELECT at FROM test_sends WHERE runner = ? AND step_id = 'FROZEN'", [name]);
  for (let i = 0; i < 600 && !marker(); i++) await sleep(25);
  const pid = Number(marker()?.at);
  expect(pid, 'the runner never reached the point where it freezes').toBeGreaterThan(0);
  for (let i = 0; i < 80 && processState(pid) !== 'T'; i++) await sleep(25);
  expect(processState(pid)).toBe('T');
  return { pid, done, wake: () => process.kill(pid, 'SIGCONT') };
};
const sends = (workflowId: string) => queryAll<{ step_id: string }>(
  "SELECT s.step_id FROM test_sends s WHERE s.step_id <> 'FROZEN' AND s.step_id IN (SELECT a.step_id FROM step_attempts a WHERE a.workflow_id = ?) ORDER BY s.rowid", [workflowId]).length;
const storedRow = (workflowId: string) => queryOne<{ status: string; error: string | null; completed_steps: string; updated_at: string }>(
  'SELECT status, error, completed_steps, updated_at FROM workflows WHERE workflow_id = ?', [workflowId])!;

describe('a runner frozen between two steps', () => {
  it('taken over while frozen: on waking it sends nothing more and the stored state stays as the other engine left it', async () => {
    const seeder = new WorkflowEngine();
    const w = await seedWorkflow(seeder, 4);
    const runner = await frozenRunner(w.workflowId, 1);
    expect(sends(w.workflowId)).toBe(1);
    expect(storedRow(w.workflowId).status).toBe('running');

    // Another process's engine starts once the frozen one has been silent long enough, and ends the run.
    await sleep(150);
    const other = new WorkflowEngine();
    other.setAttemptTiming({ staleMs: 100 });
    await other.initialize();
    const left = storedRow(w.workflowId);
    expect(left).toMatchObject({ status: 'failed', error: 'Interrupted by system restart' });
    expect(processState(runner.pid)).toBe('T'); // still frozen while all that happened

    runner.wake();
    expect(await runner.done).toBe(`threw: The run of workflow ${w.workflowId} was taken over by another engine; this engine stopped and recorded nothing more`);
    expect(sends(w.workflowId)).toBe(1);
    expect(storedRow(w.workflowId)).toEqual(left);
    expect(queryOne<{ token: number }>('SELECT token FROM workflow_runs WHERE workflow_id = ?', [w.workflowId])!.token).toBe(2);
  }, 60_000);

  it('not taken over while frozen: on waking it carries on and completes', async () => {
    const seeder = new WorkflowEngine();
    const w = await seedWorkflow(seeder, 3);
    const runner = await frozenRunner(w.workflowId, 2);
    expect(sends(w.workflowId)).toBe(2);
    await sleep(150);
    runner.wake();
    expect(await runner.done).toBe('completed');
    expect(sends(w.workflowId)).toBe(3);
    expect(storedRow(w.workflowId).status).toBe('completed');
  }, 60_000);
});
