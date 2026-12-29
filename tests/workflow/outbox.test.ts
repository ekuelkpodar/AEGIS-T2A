/**
 * Enterprise M4: the workflow outbox. A change of a workflow's stored status
 * and its announcement are stored together; rows are handed out at least
 * once, in order within a workflow, under a lease with a fencing token; and
 * a consumer can act once on a row handed out twice.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, execute, queryAll, runMigrations, transaction } from '../../src/core/database.js';
import type { StepExecutionResult } from '../../src/core/types.js';
import { WorkflowEngine } from '../../src/workflow/index.js';
import { claimNextOutboxEvent, consumeOnce, drainOutbox, markOutboxDelivered, markOutboxFailed, outboxBacklog } from '../../src/workflow/outbox.js';
import { seedWorkflow } from '../helpers/workflow-seed.js';

const dbPath = join(tmpdir(), `aegis-outbox-${randomUUID()}.db`);
let engine: WorkflowEngine;
beforeAll(async () => {
  process.env['DATABASE_PATH'] = dbPath;
  resetConfig();
  runMigrations();
  engine = new WorkflowEngine();
  await engine.initialize();
  engine.setStepExecutor(async (s): Promise<StepExecutionResult> => ({ stepId: s.stepId, status: 'completed', outputs: { ok: true }, durationMs: 1, costIncurred: 0 }));
});
afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
  delete process.env['DATABASE_PATH'];
  resetConfig();
});

type Stored = { outbox_id: string; seq: number; topic: string; payload: string; delivered_at: string | null; attempts: number; last_error: string | null };
const rows = (workflowId: string) => queryAll<Stored>('SELECT outbox_id, seq, topic, payload, delivered_at, attempts, last_error FROM workflow_outbox WHERE workflow_id = ? ORDER BY seq', [workflowId]);
const statuses = (workflowId: string) => rows(workflowId).map((r) => (JSON.parse(r.payload) as { status: string }).status);
const setStatus = (workflowId: string, status: string) => execute('UPDATE workflows SET status = ?, updated_at = ? WHERE workflow_id = ?', [status, new Date().toISOString(), workflowId]);
/** Deliver everything that waits, so that a test starts from an empty backlog. */
const clear = () => drainOutbox('clearing', () => undefined);
const at = (ms: number) => new Date(Date.UTC(2031, 0, 1) + ms);

describe('what is written to the outbox', () => {
  it('one row for each change of status of a run, none for a checkpoint that changes nothing', async () => {
    const w = await seedWorkflow(engine, 3);
    expect(statuses(w.workflowId)).toEqual(['pending']);
    expect((await engine.startWorkflow(w.workflowId, w.plan)).status).toBe('completed');
    // The engine stored the workflow many more times than this (before and after each of three steps).
    expect(statuses(w.workflowId)).toEqual(['pending', 'running', 'completed']);

    const stored = rows(w.workflowId);
    expect(stored.map((r) => [r.outbox_id, r.seq, r.topic])).toEqual([[`${w.workflowId}:1`, 1, 'workflow.status'], [`${w.workflowId}:2`, 2, 'workflow.status'], [`${w.workflowId}:3`, 3, 'workflow.status']]);
    const last = JSON.parse(stored[2]!.payload) as Record<string, unknown>;
    expect(Object.keys(last).sort()).toEqual(['at', 'currentStepId', 'intentId', 'planId', 'previousStatus', 'status', 'workflowId']);
    expect(last).toMatchObject({ workflowId: w.workflowId, planId: w.plan.planId, intentId: w.plan.intentId, status: 'completed', previousStatus: 'running' });
    expect((JSON.parse(stored[0]!.payload) as { previousStatus: unknown }).previousStatus).toBeNull();
  });

  it('a change made outside the step loop (a cancel) is announced too, and a failure\'s text is not in the row', async () => {
    const cancelled = await seedWorkflow(engine);
    await engine.cancelWorkflow(cancelled.workflowId);
    expect(statuses(cancelled.workflowId)).toEqual(['pending', 'cancelled']);

    const failing = await seedWorkflow(engine);
    const sick = new WorkflowEngine();
    await sick.initialize();
    sick.setStepExecutor(async (s): Promise<StepExecutionResult> => ({ stepId: s.stepId, status: 'failed', outputs: {}, error: 'password=hunter2 refused by host', durationMs: 1, costIncurred: 0 }));
    expect((await sick.startWorkflow(failing.workflowId, failing.plan)).status).toBe('failed');
    expect(statuses(failing.workflowId).slice(-1)).toEqual(['failed']);
    expect(JSON.stringify(rows(failing.workflowId))).not.toContain('hunter2');
  });

  it('the change and its row are stored together: a change that is rolled back leaves no row', async () => {
    const w = await seedWorkflow(engine);
    expect(() => transaction(() => { setStatus(w.workflowId, 'running'); throw new Error('stopped before commit'); })).toThrow('stopped before commit');
    expect(statuses(w.workflowId)).toEqual(['pending']);
    transaction(() => { setStatus(w.workflowId, 'running'); });
    expect(statuses(w.workflowId)).toEqual(['pending', 'running']);
    // Storing the same status again announces nothing.
    setStatus(w.workflowId, 'running');
    expect(statuses(w.workflowId)).toEqual(['pending', 'running']);
  });
});

describe('handing rows out', () => {
  it('in order within a workflow: a later row waits for the earlier one, while other workflows go on', async () => {
    await clear();
    const a = await seedWorkflow(engine);
    setStatus(a.workflowId, 'running');
    const b = await seedWorkflow(engine);
    const first = claimNextOutboxEvent('one', { now: at(0) })!;
    expect([first.id, first.attempt, first.payload['status']]).toEqual([`${a.workflowId}:1`, 1, 'pending']);
    // a:2 is older than b:1, and is not handed out while a:1 is held.
    const second = claimNextOutboxEvent('two', { now: at(1) })!;
    expect(second.id).toBe(`${b.workflowId}:1`);
    expect(claimNextOutboxEvent('three', { now: at(2) })).toBeNull();
    expect(markOutboxDelivered(first, 'one', at(3))).toBe(true);
    expect(claimNextOutboxEvent('three', { now: at(4) })!.id).toBe(`${a.workflowId}:2`);
    expect(markOutboxDelivered(second, 'two', at(5))).toBe(true);
    expect(outboxBacklog(at(6))).toMatchObject({ undelivered: 1 });
    await clear(); // a:2 is still held by "three" until its lease ends; see the next test
  });

  it('a consumer that stops holding a row loses it when the lease ends, and cannot report it afterwards', async () => {
    await drainOutbox('later', () => undefined, { now: () => at(10 * 60_000) });
    const w = await seedWorkflow(engine);
    const held = claimNextOutboxEvent('stopped', { now: at(20 * 60_000), leaseMs: 1000 })!;
    expect(claimNextOutboxEvent('other', { now: at(20 * 60_000 + 999) })).toBeNull();
    const again = claimNextOutboxEvent('other', { now: at(20 * 60_000 + 1000) })!;
    expect([again.id, again.attempt]).toEqual([held.id, 2]);
    // The first consumer wakes up and reports: refused, either way.
    expect(markOutboxDelivered(held, 'stopped')).toBe(false);
    expect(markOutboxFailed(held, 'stopped', 'handler_failed')).toBe(false);
    expect(rows(w.workflowId)[0]).toMatchObject({ delivered_at: null, attempts: 2 });
    // Nor can the holder report under another attempt number, or someone else under its name.
    expect(markOutboxDelivered({ id: again.id, attempt: 1 }, 'other')).toBe(false);
    expect(markOutboxDelivered(again, 'stopped')).toBe(false);
    expect(markOutboxDelivered(again, 'other')).toBe(true);
    expect(markOutboxDelivered(again, 'other')).toBe(false); // once
  });

  it('a row that could not be handled waits longer each time, and records a code and no text', async () => {
    const w = await seedWorkflow(engine);
    const t0 = 40 * 60_000;
    const one = claimNextOutboxEvent('c', { now: at(t0) })!;
    expect(markOutboxFailed(one, 'c', 'receiver_unavailable', at(t0))).toBe(true);
    expect(claimNextOutboxEvent('c', { now: at(t0 + 999) })).toBeNull();
    const two = claimNextOutboxEvent('c', { now: at(t0 + 1000) })!;
    expect(two.attempt).toBe(2);
    expect(markOutboxFailed(two, 'c', 'HTTP 500 <html>password=hunter2</html>', at(t0 + 1000))).toBe(true);
    expect(rows(w.workflowId)[0]!.last_error).toBe('failed');
    expect(claimNextOutboxEvent('c', { now: at(t0 + 1000 + 1999) })).toBeNull();
    const three = claimNextOutboxEvent('c', { now: at(t0 + 1000 + 2000) })!;
    expect(markOutboxDelivered(three, 'c', at(t0 + 4000))).toBe(true);
    expect(rows(w.workflowId)[0]).toMatchObject({ attempts: 3, last_error: null });
  });

  it('draining: a handler that throws leaves its workflow\'s rows for later and the others are delivered', async () => {
    await drainOutbox('later', () => undefined, { now: () => at(60 * 60_000) });
    const bad = await seedWorkflow(engine);
    setStatus(bad.workflowId, 'running');
    const good = await seedWorkflow(engine);
    setStatus(good.workflowId, 'running');
    const handled: string[] = [];
    const counts = await drainOutbox('d', (event) => {
      if (event.workflowId === bad.workflowId) throw new Error('receiver down');
      handled.push(event.id);
    });
    expect(counts).toEqual({ delivered: 2, failed: 1, lost: 0 });
    expect(handled).toEqual([`${good.workflowId}:1`, `${good.workflowId}:2`]);
    expect(rows(bad.workflowId).map((r) => [r.delivered_at, r.attempts, r.last_error])).toEqual([[null, 1, 'handler_failed'], [null, 0, null]]);
    // Later, with the receiver back, both go out in order.
    const later: string[] = [];
    expect(await drainOutbox('d', (event) => { later.push(event.id); }, { now: () => at(48 * 3600_000) })).toEqual({ delivered: 2, failed: 0, lost: 0 });
    expect(later).toEqual([`${bad.workflowId}:1`, `${bad.workflowId}:2`]);
  });

  it('draining: a handler slower than its lease does not mark a row that someone else has taken', async () => {
    const w = await seedWorkflow(engine);
    let clock = 72 * 3600_000;
    const counts = await drainOutbox('slow', () => {
      clock += 5000; // the handler took 5 s on a 1 s lease
      expect(claimNextOutboxEvent('fast', { now: at(clock) })!.id).toBe(`${w.workflowId}:1`);
    }, { leaseMs: 1000, now: () => at(clock), limit: 1 });
    expect(counts).toEqual({ delivered: 0, failed: 0, lost: 1 });
    expect(rows(w.workflowId)[0]).toMatchObject({ delivered_at: null, attempts: 2 });
  });
});

describe('acting once on a row handed out twice', () => {
  it('the effect and its mark are one transaction', async () => {
    const w = await seedWorkflow(engine);
    execute('CREATE TABLE IF NOT EXISTS test_effects (outbox_id TEXT, n INTEGER)');
    const event = { id: `${w.workflowId}:1` };
    const effect = () => { execute('INSERT INTO test_effects (outbox_id, n) VALUES (?, 1)', [event.id]); };
    const count = () => queryAll('SELECT 1 FROM test_effects WHERE outbox_id = ?', [event.id]).length;

    // An effect that fails leaves no mark, so the next handing-out tries it again.
    expect(() => consumeOnce('projection', event, () => { effect(); throw new Error('disk full'); })).toThrow('disk full');
    expect(count()).toBe(0);
    expect(consumeOnce('projection', event, effect)).toBe(true);
    expect(consumeOnce('projection', event, effect)).toBe(false);
    expect(count()).toBe(1);
    // Another consumer has its own mark.
    expect(consumeOnce('another', event, effect)).toBe(true);
    expect(count()).toBe(2);
  });
});
