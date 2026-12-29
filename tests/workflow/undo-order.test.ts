/**
 * Enterprise M4: "Compensation is ... ordered by dependency. Record partial
 * recovery."
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resetConfig } from '../../src/core/config.js';
import { computePlanChecksum } from '../../src/core/crypto.js';
import { closeDatabase, execute, runMigrations } from '../../src/core/database.js';
import { generateIntentId, generatePlanId, generateStepId } from '../../src/core/ids.js';
import type { PlanManifest, PlanStep, StepExecutionResult } from '../../src/core/types.js';
import { explicitStateOf } from '../../src/workflow/explicit-state.js';
import { attemptsOfWorkflow } from '../../src/workflow/held.js';
import { WorkflowEngine } from '../../src/workflow/index.js';

const dbPath = join(tmpdir(), `aegis-undo-order-${randomUUID()}.db`);
beforeAll(() => { process.env['DATABASE_PATH'] = dbPath; resetConfig(); runMigrations(); });
afterAll(() => { closeDatabase(); if (existsSync(dbPath)) unlinkSync(dbPath); delete process.env['DATABASE_PATH']; resetConfig(); });

interface Spec { action: string; dependsOn?: string[]; undo?: boolean; reads?: boolean }
/** Steps as listed; `failing` names the actions (steps or undos) that fail. The last step listed usually fails, to start the undos. */
async function run(specs: Spec[], failing: string[]) {
  const now = new Date().toISOString();
  const planId = generatePlanId();
  const intentId = generateIntentId();
  const idOf = new Map(specs.map((s) => [s.action, generateStepId()]));
  const steps: PlanStep[] = specs.map((spec, i) => ({
    stepId: idOf.get(spec.action)!, planId, sequenceNumber: i, action: spec.action, description: spec.action, toolAdapter: 'capture', parameters: {}, sideEffect: spec.reads !== true,
    dependencies: (spec.dependsOn ?? []).map((a) => idOf.get(a)!), requiredCapabilities: [], idempotencyKey: `idem-${planId}-${i}`, estimatedCost: 0, estimatedDuration: 1,
    riskLevel: 'low', approvalRequired: false, timeout: 1000, retryPolicy: { maxRetries: 0, backoffMs: 1, backoffMultiplier: 1 },
    ...(spec.undo !== false && spec.reads !== true ? { compensationAction: { action: `undo_${spec.action}`, toolAdapter: 'capture', parameters: {}, idempotencyKey: `undo-${planId}-${i}` } } : {}),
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
  engine.setStepExecutor(async (s): Promise<StepExecutionResult> => {
    sent.push(s.action);
    return failing.includes(s.action)
      ? { stepId: s.stepId, status: 'failed', outputs: {}, error: `http_status_422: ${s.action} was refused by the service`, durationMs: 1, costIncurred: 0 }
      : { stepId: s.stepId, status: 'completed', outputs: { ok: true }, durationMs: 1, costIncurred: 0 };
  });
  const workflow = await engine.createWorkflow(plan);
  const state = await engine.startWorkflow(workflow.workflowId, plan);
  // The error with step ids replaced by their actions, to read.
  const error = [...idOf].reduce((text, [action, id]) => text.split(id).join(action), state.error ?? '');
  return { status: state.status, sent, error, explicit: explicitStateOf(state, attemptsOfWorkflow(workflow.workflowId)) };
}

const refused = (action: string) => `http_status_422: ${action} was refused by the service`;

describe('the order of undos', () => {
  it('a step is undone before the steps it depends on, also when the plan lists them the other way round', async () => {
    const r = await run([{ action: 'attach', dependsOn: ['vm'] }, { action: 'vm' }, { action: 'boom', dependsOn: ['attach'] }], ['boom']);
    expect(r.sent).toEqual(['vm', 'attach', 'boom', 'undo_attach', 'undo_vm']);
    expect(r.error).toBe(refused('boom'));
    // Stored as failed; every undo that was due completed.
    expect([r.status, r.explicit]).toEqual(['failed', 'recovered']);
  });

  it('a step whose undo failed stays in place, and so does what it depends on; unrelated steps are still undone', async () => {
    // Until this change undo_vm was sent although attach, which depends on vm, could not be undone.
    const r = await run([{ action: 'vm' }, { action: 'attach', dependsOn: ['vm'] }, { action: 'other' }, { action: 'boom' }], ['boom', 'undo_attach']);
    expect(r.sent).toEqual(['vm', 'attach', 'other', 'boom', 'undo_other', 'undo_attach']);
    expect(r.status).toBe('failed');
    expect(r.explicit).toBe('partially_recovered');
    expect(r.error).toBe(`${refused('boom')} | compensation_incomplete: not undone: attach (${refused('undo_attach')}); vm (not sent: attach depends on it and is still in place)`);
  });

  it('through a step in between: network <- vm <- attach, attach cannot be undone, so neither vm nor network is', async () => {
    const r = await run([{ action: 'network' }, { action: 'vm', dependsOn: ['network'] }, { action: 'attach', dependsOn: ['vm'] }, { action: 'boom' }], ['boom', 'undo_attach']);
    expect(r.sent).toEqual(['network', 'vm', 'attach', 'boom', 'undo_attach']);
    expect(r.error).toContain('vm (not sent: attach depends on it and is still in place)');
    expect(r.error).toContain('network (not sent: attach depends on it and is still in place)');
  });

  it('also through a read in between, which has no undo of its own', async () => {
    const r = await run([{ action: 'vm' }, { action: 'lookup', dependsOn: ['vm'], reads: true }, { action: 'attach', dependsOn: ['lookup'] }, { action: 'boom' }], ['boom', 'undo_attach']);
    expect(r.sent).toEqual(['vm', 'lookup', 'attach', 'boom', 'undo_attach']);
    expect(r.error).toContain('vm (not sent: attach depends on it and is still in place)');
  });

  it('characterization: a completed write that has no undo does not hold back the undo of what it depends on', async () => {
    // notify depends on order and cannot be undone. Whether order should then stay in place is the owner's decision
    // (docs/enterprise/STATUS.md); today it is undone, and the workflow's error does not mention notify.
    const r = await run([{ action: 'order' }, { action: 'notify', dependsOn: ['order'], undo: false }, { action: 'boom' }], ['boom']);
    expect(r.sent).toEqual(['order', 'notify', 'boom', 'undo_order']);
    expect(r.error).toBe(refused('boom'));
  });

  it('a step that failed, or that has no dependants left in place, does not hold anything back', async () => {
    // boom depends on vm and failed: it is not in place, so vm is undone.
    const failed = await run([{ action: 'vm' }, { action: 'boom', dependsOn: ['vm'] }], ['boom']);
    expect(failed.sent).toEqual(['vm', 'boom', 'undo_vm']);
    // attach was undone, so vm is too.
    const undone = await run([{ action: 'vm' }, { action: 'attach', dependsOn: ['vm'] }, { action: 'boom' }], ['boom']);
    expect(undone.sent).toEqual(['vm', 'attach', 'boom', 'undo_attach', 'undo_vm']);
    expect(undone.error).toBe(refused('boom'));
  });
});
