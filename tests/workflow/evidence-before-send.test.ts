/**
 * Enterprise M4/M5: a write and its evidence.
 *
 * "If mandatory evidence cannot be persisted before dispatch, block the
 * write. If the provider has already accepted a write, durably record
 * uncertainty, alert and reconcile before continuing."
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { getAuditLedger } from '../../src/audit/index.js';
import { resetConfig } from '../../src/core/config.js';
import { computePlanChecksum } from '../../src/core/crypto.js';
import { closeDatabase, execute, queryAll, runMigrations } from '../../src/core/database.js';
import { generateIntentId, generatePlanId, generateStepId } from '../../src/core/ids.js';
import type { AuditEventInput } from '../../src/audit/index.js';
import type { PlanManifest, PlanStep, StepExecutionResult } from '../../src/core/types.js';
import { WorkflowEngine } from '../../src/workflow/index.js';

const dbPath = join(tmpdir(), `aegis-evidence-first-${randomUUID()}.db`);
beforeAll(() => { process.env['DATABASE_PATH'] = dbPath; resetConfig(); runMigrations(); });
afterAll(() => { closeDatabase(); if (existsSync(dbPath)) unlinkSync(dbPath); delete process.env['DATABASE_PATH']; resetConfig(); });
afterEach(() => { vi.restoreAllMocks(); });

/** Two steps; the first has an undo. `writes` says whether they write. */
async function workflowOf(writes: boolean) {
  const now = new Date().toISOString();
  const planId = generatePlanId();
  const intentId = generateIntentId();
  const steps: PlanStep[] = ['first', 'second'].map((action, i) => ({
    stepId: generateStepId(), planId, sequenceNumber: i, action, description: action, toolAdapter: 'capture', parameters: { n: i },
    sideEffect: writes, dependencies: [], requiredCapabilities: [], idempotencyKey: `idem-${planId}-${i}`, estimatedCost: 0, estimatedDuration: 1,
    riskLevel: 'low', approvalRequired: false, timeout: 1000,
    ...(writes && i === 0 ? { compensationAction: { action: 'undo_first', toolAdapter: 'capture', parameters: {}, idempotencyKey: `undo-${planId}` } } : {}),
  }));
  const plan: PlanManifest = { planId, intentId, version: 1, createdAt: now, updatedAt: now, steps, totalEstimatedCost: 0, totalEstimatedDuration: 1, riskLevel: 'low', approvalRequired: false, checksum: '' };
  plan.checksum = computePlanChecksum(plan);
  execute(
    `INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, policy_status, confidence, created_at, updated_at)
     VALUES (?, 'user-1', 'test', '{}', 'low', 'internal', '{}', 'approved', 0.9, ?, ?)`, [intentId, now, now]);
  execute(
    `INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at)
     VALUES (?, ?, 1, ?, 0, 1, 'low', 0, ?, ?, ?)`, [planId, intentId, JSON.stringify(steps), plan.checksum, now, now]);
  const sent: string[] = [];
  const engine = new WorkflowEngine();
  await engine.initialize();
  engine.setStepExecutor(async (s): Promise<StepExecutionResult> => { sent.push(s.action); return { stepId: s.stepId, status: 'completed', outputs: { ok: true }, durationMs: 1, costIncurred: 0 }; });
  const workflow = await engine.createWorkflow(plan);
  const events = () => queryAll<{ event_type: string; step_id: string | null }>(
    "SELECT event_type, step_id FROM audit_events WHERE workflow_id = ? AND event_type LIKE 'step_%' ORDER BY rowid", [workflow.workflowId]).map((e) => e.event_type);
  return { engine, plan, workflowId: workflow.workflowId, sent, events, start: () => engine.startWorkflow(workflow.workflowId, plan) };
}
/** The audit ledger fails for the events `when` picks; the others are recorded as usual. */
function ledgerFails(when: (input: AuditEventInput) => boolean) {
  const ledger = getAuditLedger();
  const record = ledger.record.bind(ledger);
  vi.spyOn(ledger, 'record').mockImplementation(async (input) => {
    if (when(input)) throw new Error('database or disk is full');
    return record(input);
  });
}

describe('a write and its evidence', () => {
  it('a signed record that the write is about to be sent comes first; a read has none', async () => {
    const a = await workflowOf(true);
    expect((await a.start()).status).toBe('completed');
    expect(a.events()).toEqual(['step_started', 'step_completed', 'step_started', 'step_completed']);
    const started = queryAll<{ signature: string | null; inputs_hash: string }>(
      "SELECT signature, inputs_hash FROM audit_events WHERE workflow_id = ? AND event_type = 'step_started'", [a.workflowId]);
    expect(started.every((e) => typeof e.signature === 'string' && e.signature.length > 0)).toBe(true);

    const reads = await workflowOf(false);
    expect((await reads.start()).status).toBe('completed');
    expect(reads.events()).toEqual(['step_completed', 'step_completed']);
  });

  it('that record cannot be written: the write is not sent', async () => {
    // Until this change both writes were sent, the workflow completed, and nothing but a log line said the audit trail was empty.
    const a = await workflowOf(true);
    ledgerFails(() => true);
    const state = await a.start();
    expect(a.sent).toEqual([]);
    expect(state.status).toBe('failed');
    expect(state.error).toBe('evidence_unavailable: the audit record that a write is about to be sent could not be written; nothing was run');
    expect(queryAll<{ state: string; error_code: string }>('SELECT state, error_code FROM step_attempts WHERE workflow_id = ?', [a.workflowId]))
      .toEqual([{ state: 'refused', error_code: 'evidence_unavailable' }]);
  });

  it('it fails at the second write: that one is not sent, and the undo of the first is not sent without its own record either', async () => {
    const a = await workflowOf(true);
    let started = 0;
    ledgerFails((input) => input.eventType === 'step_started' && ++started >= 2);
    const state = await a.start();
    expect(a.sent).toEqual(['first']);
    expect(state.status).toBe('failed');
    expect(state.error).toContain(`compensation_incomplete: not undone: ${a.plan.steps[0]!.stepId} (evidence_unavailable:`);
    expect(state.error).toContain('the undo was not sent');
  });

  it('a read is not held back by the ledger', async () => {
    const reads = await workflowOf(false);
    ledgerFails(() => true);
    expect((await reads.start()).status).toBe('completed');
    expect(reads.sent).toEqual(['first', 'second']);
  });

  it('the write happened and its record cannot be written: the workflow is held, and goes on once the record exists', async () => {
    const a = await workflowOf(true);
    ledgerFails((input) => input.eventType === 'step_completed');
    const held = await a.start();
    expect(a.sent).toEqual(['first']);
    expect(held).toMatchObject({ status: 'paused', currentStepId: a.plan.steps[0]!.stepId, completedSteps: [a.plan.steps[0]!.stepId] });
    expect(held.error).toMatch(/^evidence_not_recorded: step \S+ completed and its audit record could not be written/);
    expect(a.events()).toEqual(['step_started']);

    // Resumed while the ledger still fails: still held, nothing sent.
    expect((await a.engine.resumeWorkflow(a.workflowId, a.plan)).status).toBe('paused');
    expect(a.sent).toEqual(['first']);

    // The ledger works again: the missing record is written from the stored step record, then the workflow goes on.
    vi.restoreAllMocks();
    const done = await a.engine.resumeWorkflow(a.workflowId, a.plan);
    expect(done.status).toBe('completed');
    expect(done.error).toBeUndefined();
    expect(a.sent).toEqual(['first', 'second']);
    expect(a.events()).toEqual(['step_started', 'step_completed', 'step_started', 'step_completed']);
  });

  it('resumed twice at the same moment once the ledger works: the missing record is written once', async () => {
    // Until this change the record was written before the run was claimed, so each resume wrote it:
    // the ledger then said the first write had completed twice.
    const a = await workflowOf(true);
    ledgerFails((input) => input.eventType === 'step_completed');
    expect((await a.start()).status).toBe('paused');
    vi.restoreAllMocks();
    const both = await Promise.allSettled([a.engine.resumeWorkflow(a.workflowId, a.plan), a.engine.resumeWorkflow(a.workflowId, a.plan)]);
    expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(String((both.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason)).toMatch(/Workflow is already running|has already completed/);
    expect((await a.engine.getWorkflow(a.workflowId))!.status).toBe('completed');
    expect(a.sent).toEqual(['first', 'second']);
    expect(a.events()).toEqual(['step_started', 'step_completed', 'step_started', 'step_completed']);
  });
});
