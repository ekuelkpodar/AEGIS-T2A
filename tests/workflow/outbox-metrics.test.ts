/**
 * Enterprise M4: the first consumer of the workflow outbox counts status
 * changes made by any process, once each, and old delivered rows are purged
 * without losing what the next announcement depends on.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, execute, queryAll, runMigrations } from '../../src/core/database.js';
import type { StepExecutionResult } from '../../src/core/types.js';
import { getMetricsRegistry } from '../../src/observability/metrics.js';
import { WorkflowEngine } from '../../src/workflow/index.js';
import { consumeOnce, drainOutbox, outboxBacklog, purgeDeliveredOutbox } from '../../src/workflow/outbox.js';
import { setOutboxGauges, startOutboxMetricsConsumer } from '../../src/workflow/outbox-metrics.js';
import { seedWorkflow } from '../helpers/workflow-seed.js';

const dbPath = join(tmpdir(), `aegis-outbox-metrics-${randomUUID()}.db`);
let engine: WorkflowEngine;
beforeAll(async () => {
  process.env['DATABASE_PATH'] = dbPath;
  resetConfig();
  runMigrations();
  engine = new WorkflowEngine();
  await engine.initialize();
  engine.setStepExecutor(async (s): Promise<StepExecutionResult> => ({ stepId: s.stepId, status: 'completed', outputs: {}, durationMs: 1, costIncurred: 0 }));
});
afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
  delete process.env['DATABASE_PATH'];
  resetConfig();
});

/** What the metrics page shows for one series; 0 when the series is not there. */
const shown = (series: string): number => {
  const line = getMetricsRegistry().renderPrometheus().split('\n').find((l) => l.startsWith(`${series} `));
  return line ? Number(line.slice(series.length + 1)) : 0;
};
const changes = (status: string) => shown(`aegis_workflow_status_changes_total{status="${status}"}`);
const setStatus = (workflowId: string, status: string) => execute('UPDATE workflows SET status = ?, updated_at = ? WHERE workflow_id = ?', [status, new Date().toISOString(), workflowId]);
const seqs = (workflowId: string) => queryAll<{ seq: number }>('SELECT seq FROM workflow_outbox WHERE workflow_id = ? ORDER BY seq', [workflowId]).map((r) => r.seq);

describe('the metrics consumer of the workflow outbox', () => {
  it('counts each status change once, also one made without this process\'s engine, and shows the backlog', async () => {
    const consumer = startOutboxMetricsConsumer({ timer: false });
    const before = { pending: changes('pending'), running: changes('running'), completed: changes('completed'), cancelled: changes('cancelled'), other: changes('other') };

    const ran = await seedWorkflow(engine);
    expect((await engine.startWorkflow(ran.workflowId, ran.plan)).status).toBe('completed');
    // As a command-line cancel or a second server would: a statement on the table, with no engine of this process involved.
    const elsewhere = await seedWorkflow(engine);
    setStatus(elsewhere.workflowId, 'cancelled');
    // A status this version does not know is counted under one fixed label.
    const odd = await seedWorkflow(engine);
    execute('PRAGMA ignore_check_constraints = ON');
    setStatus(odd.workflowId, 'status-from-a-later-version');
    execute('PRAGMA ignore_check_constraints = OFF');

    setOutboxGauges();
    expect(shown('aegis_workflow_outbox_undelivered')).toBe(7);
    await consumer.tick();
    expect({ pending: changes('pending') - before.pending, running: changes('running') - before.running, completed: changes('completed') - before.completed, cancelled: changes('cancelled') - before.cancelled, other: changes('other') - before.other })
      .toEqual({ pending: 3, running: 1, completed: 1, cancelled: 1, other: 1 });
    expect(getMetricsRegistry().renderPrometheus()).not.toContain('status-from-a-later-version');

    // Nothing waits, and asking again counts nothing twice.
    await consumer.tick();
    expect(changes('completed') - before.completed).toBe(1);
    setOutboxGauges();
    expect([shown('aegis_workflow_outbox_undelivered'), shown('aegis_workflow_outbox_oldest_seconds')]).toEqual([0, 0]);
    await consumer.stop();
  });

  it('runs on a timer when started so, and takes nothing after it is stopped', async () => {
    const consumer = startOutboxMetricsConsumer({ intervalMs: 10 });
    const w = await seedWorkflow(engine);
    for (let i = 0; i < 200 && outboxBacklog().undelivered > 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(outboxBacklog().undelivered).toBe(0);
    await consumer.stop();
    setStatus(w.workflowId, 'running');
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(outboxBacklog().undelivered).toBe(1);
    await drainOutbox('clearing', () => undefined);
  });

  it('a tick that cannot reach the table is counted and does not throw', async () => {
    const consumer = startOutboxMetricsConsumer({ timer: false });
    const errors = shown('aegis_workflow_outbox_consumer_errors_total');
    execute('ALTER TABLE workflow_outbox RENAME TO workflow_outbox_away');
    try {
      await expect(consumer.tick()).resolves.toBeUndefined();
    } finally {
      execute('ALTER TABLE workflow_outbox_away RENAME TO workflow_outbox');
    }
    expect(shown('aegis_workflow_outbox_consumer_errors_total') - errors).toBe(1);
    await consumer.stop();
  });
});

describe('purging delivered rows', () => {
  it('removes old delivered rows and their marks, and keeps each workflow\'s newest row and anything undelivered', async () => {
    const done = await seedWorkflow(engine);
    setStatus(done.workflowId, 'running');
    setStatus(done.workflowId, 'completed');
    const waiting = await seedWorkflow(engine);
    await drainOutbox('p', (event) => { consumeOnce('projection', event, () => undefined); });
    setStatus(waiting.workflowId, 'running'); // announced after the drain: undelivered
    const marks = () => queryAll<{ outbox_id: string }>("SELECT outbox_id FROM workflow_outbox_consumed WHERE consumer = 'projection' AND outbox_id LIKE ?", [`${done.workflowId}:%`]).map((r) => r.outbox_id);
    expect(marks()).toHaveLength(3);

    // Nothing is older than a moment ago minus a day.
    expect(purgeDeliveredOutbox(new Date(Date.now() - 86_400_000))).toBe(0);
    const removed = purgeDeliveredOutbox(new Date(Date.now() + 1000));
    expect(removed).toBeGreaterThanOrEqual(2);
    expect(seqs(done.workflowId)).toEqual([3]);
    expect(marks()).toEqual([`${done.workflowId}:3`]);
    // The other workflow's delivered first row went only because a newer row exists; that newer, undelivered row stays.
    expect(seqs(waiting.workflowId)).toEqual([2]);

    // What the kept row is for: storing the same status again announces nothing, and the next change gets the next number.
    setStatus(done.workflowId, 'completed');
    expect(seqs(done.workflowId)).toEqual([3]);
    execute('UPDATE workflows SET status = ?, updated_at = ? WHERE workflow_id = ?', ['failed', new Date().toISOString(), done.workflowId]);
    expect(seqs(done.workflowId)).toEqual([3, 4]);
    expect(queryAll<{ payload: string }>('SELECT payload FROM workflow_outbox WHERE outbox_id = ?', [`${done.workflowId}:4`]).map((r) => JSON.parse(r.payload).previousStatus)).toEqual(['completed']);
  });

  it('the consumer purges on its own every so many ticks', async () => {
    const w = await seedWorkflow(engine);
    setStatus(w.workflowId, 'running');
    let clock = Date.now();
    const consumer = startOutboxMetricsConsumer({ timer: false, purgeEveryTicks: 2, retentionMs: 1000, now: () => new Date(clock) });
    await consumer.tick(); // delivers both rows; no purge yet
    expect(seqs(w.workflowId)).toEqual([1, 2]);
    clock += 5000;
    await consumer.tick(); // second tick: purges what was delivered more than a second before
    expect(seqs(w.workflowId)).toEqual([2]);
    await consumer.stop();
  });
});
