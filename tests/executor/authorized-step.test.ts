/**
 * Enterprise M3: the one gate a workflow step passes before a tool handler
 * sees it. Each refusal is a failed step with a stable code, and the
 * handler is never called.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join, relative, sep } from 'path';
import { resetConfig } from '../../src/core/config.js';
import { computePlanChecksum } from '../../src/core/crypto.js';
import { closeDatabase, execute, runMigrations } from '../../src/core/database.js';
import { generateIntentId, generatePlanId, generateStepId } from '../../src/core/ids.js';
import type { PlanManifest, PlanStep, StepExecutionResult } from '../../src/core/types.js';
import { authorizedStepExecutor, stepRefusal } from '../../src/executor/authorized-step.js';
import { WORKFLOW_APPROVAL_TTL_MS, recordWorkflowApproval, usableWorkflowApproval } from '../../src/workflow/approval-records.js';
import { WorkflowEngine } from '../../src/workflow/index.js';

const dbPath = join(tmpdir(), `aegis-authorized-step-${randomUUID()}.db`);
beforeAll(() => { process.env['DATABASE_PATH'] = dbPath; resetConfig(); runMigrations(); });
afterAll(() => { closeDatabase(); if (existsSync(dbPath)) unlinkSync(dbPath); delete process.env['DATABASE_PATH']; resetConfig(); });

interface Options { policyStatus?: string; tenantId?: string | null; compensation?: boolean }
function store(options: Options = {}): PlanManifest {
  const now = new Date().toISOString();
  const planId = generatePlanId();
  const step: PlanStep = {
    stepId: generateStepId(), planId, sequenceNumber: 0, action: 'post_note', description: 'Post a note', toolAdapter: 'http',
    parameters: { url: 'http://127.0.0.1:9/notes', body: { text: 'hello' } }, sideEffect: true, dependencies: [], requiredCapabilities: [],
    idempotencyKey: `idem-${planId}`, estimatedCost: 1, estimatedDuration: 1, riskLevel: 'low', approvalRequired: false, timeout: 1000,
    ...(options.compensation ? { compensationAction: { action: 'delete_note', toolAdapter: 'http', parameters: { url: 'http://127.0.0.1:9/notes/1' }, idempotencyKey: `undo-${planId}` } } : {}),
  };
  const intentId = generateIntentId();
  const plan: PlanManifest = {
    planId, intentId, version: 1, createdAt: now, updatedAt: now, steps: [step], totalEstimatedCost: 1, totalEstimatedDuration: 1,
    riskLevel: 'low', approvalRequired: false, checksum: '',
  };
  plan.checksum = computePlanChecksum(plan);
  execute(
    `INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, policy_status, confidence, created_at, updated_at, tenant_id)
     VALUES (?, 'user-1', 'test', '{}', 'low', 'internal', '{}', ?, 0.9, ?, ?, ?)`, [intentId, options.policyStatus ?? 'approved', now, now, options.tenantId ?? null]);
  execute(
    `INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at, tenant_id)
     VALUES (?, ?, 1, ?, 1, 1, 'low', 0, ?, ?, ?, ?)`, [planId, intentId, JSON.stringify(plan.steps), plan.checksum, now, now, options.tenantId ?? null]);
  return plan;
}
const contextOf = (plan: PlanManifest) => ({ workflowId: 'wfl_test', planId: plan.planId, intentId: plan.intentId, variables: new Map(), stepOutputs: new Map() });
const ok = (step: PlanStep): StepExecutionResult => ({ stepId: step.stepId, status: 'completed', outputs: { ran: true }, durationMs: 1, costIncurred: 1 });

async function attempt(plan: PlanManifest, step: PlanStep, context = contextOf(plan)) {
  const handler = vi.fn(async (s: PlanStep) => ok(s));
  const result = await authorizedStepExecutor(handler)(step, context);
  return { result, called: handler.mock.calls.length };
}

describe('a step that is what was stored and decided', () => {
  it('runs, with the handler\'s own result', async () => {
    const plan = store();
    const { result, called } = await attempt(plan, plan.steps[0]!);
    expect([result.status, result.outputs, called]).toEqual(['completed', { ran: true }, 1]);
    expect(stepRefusal(plan.steps[0]!, contextOf(plan))).toBeNull();
  });

  it('runs for a tenant with no registry row', async () => {
    const older = store({ tenantId: 'tenant-from-before-the-registry' });
    expect((await attempt(older, older.steps[0]!)).called).toBe(1);
  });
});

describe('a step that is not', () => {
  const refused = (r: { result: StepExecutionResult; called: number }, code: string) => {
    expect(r.called).toBe(0);
    expect(r.result).toMatchObject({ status: 'failed', errorCode: code, outputs: {}, costIncurred: 0 });
    expect(r.result.error).toMatch(new RegExp(`^${code}: .*; nothing was run$`));
  };

  it('changed parameters, adapter or action: plan_mismatch', async () => {
    const plan = store();
    const step = plan.steps[0]!;
    refused(await attempt(plan, { ...step, parameters: { ...step.parameters, url: 'http://127.0.0.1:9/admin' } }), 'plan_mismatch');
    refused(await attempt(plan, { ...step, parameters: { ...step.parameters, extra: true } }), 'plan_mismatch');
    refused(await attempt(plan, { ...step, toolAdapter: 'webhook' }), 'plan_mismatch');
    refused(await attempt(plan, { ...step, action: 'delete_everything' }), 'plan_mismatch');
  });

  it('a step from nowhere, or from another plan: plan_mismatch', async () => {
    const plan = store();
    const other = store();
    refused(await attempt(plan, { ...plan.steps[0]!, stepId: generateStepId() }), 'plan_mismatch');
    refused(await attempt(plan, other.steps[0]!), 'plan_mismatch');
    refused(await attempt(plan, plan.steps[0]!, { ...contextOf(plan), planId: 'pln_missing' }), 'plan_mismatch');
    refused(await attempt(plan, plan.steps[0]!, { ...contextOf(plan), intentId: other.intentId }), 'plan_mismatch');
  });

  it('a stored plan edited after it was written: plan_mismatch, even when the step given matches the edit', async () => {
    const plan = store();
    const edited = [{ ...plan.steps[0]!, parameters: { url: 'http://127.0.0.1:9/admin' } }];
    execute('UPDATE plans SET steps = ? WHERE plan_id = ?', [JSON.stringify(edited), plan.planId]);
    const r = await attempt(plan, edited[0]!);
    refused(r, 'plan_mismatch');
    expect(r.result.error).toContain('no longer matches its checksum');
  });

  it('an intent that policy denied: policy_denied, whatever the caller says', async () => {
    const plan = store({ policyStatus: 'denied' });
    refused(await attempt(plan, plan.steps[0]!), 'policy_denied');
    // Denied after the plan was made, before the step ran.
    const later = store();
    execute("UPDATE intents SET policy_status = 'denied' WHERE intent_id = ?", [later.intentId]);
    refused(await attempt(later, later.steps[0]!), 'policy_denied');
  });

  it('a suspended tenant: tenant_not_active', async () => {
    const now = new Date().toISOString();
    execute("INSERT INTO tenants (tenant_id, display_name, status, created_at, updated_at) VALUES ('tenant-gate', 'Gate', 'active', ?, ?)", [now, now]);
    const plan = store({ tenantId: 'tenant-gate' });
    expect((await attempt(plan, plan.steps[0]!)).called).toBe(1);
    execute("UPDATE tenants SET status = 'suspended' WHERE tenant_id = 'tenant-gate'");
    refused(await attempt(plan, plan.steps[0]!), 'tenant_not_active');
  });

  it('a compensation runs only as the plan gives it', async () => {
    const plan = store({ compensation: true });
    const undo = plan.steps[0]!.compensationAction!;
    const comp = (over: Partial<PlanStep> = {}): PlanStep => ({
      ...plan.steps[0]!, stepId: `${plan.steps[0]!.stepId}-compensation`, action: undo.action, toolAdapter: undo.toolAdapter,
      parameters: { ...undo.parameters, _originalOutputs: { id: 1 } }, ...over,
    });
    expect((await attempt(plan, comp())).called).toBe(1);
    refused(await attempt(plan, comp({ action: 'delete_all_notes' })), 'plan_mismatch');
    refused(await attempt(plan, comp({ parameters: { url: 'http://127.0.0.1:9/notes/2' } })), 'plan_mismatch');
    const none = store();
    refused(await attempt(none, { ...none.steps[0]!, stepId: `${none.steps[0]!.stepId}-compensation` }), 'plan_mismatch');
  });
});

describe('approval', () => {
  const refusedForApproval = (r: { result: StepExecutionResult; called: number }) => {
    expect(r.called).toBe(0);
    expect(r.result).toMatchObject({ status: 'failed', errorCode: 'approval_required', costIncurred: 0 });
  };
  /** A stored workflow for the plan, as the engine writes it. */
  async function workflowFor(plan: PlanManifest) {
    const engine = new WorkflowEngine();
    await engine.initialize();
    const workflow = await engine.createWorkflow(plan);
    return { engine, workflowId: workflow.workflowId, context: { ...contextOf(plan), workflowId: workflow.workflowId } };
  }
  const needing = (how: 'plan' | 'step' | 'policy'): PlanManifest => {
    const plan = store({ policyStatus: how === 'policy' ? 'pending' : 'approved' });
    if (how === 'plan') execute('UPDATE plans SET approval_required = 1 WHERE plan_id = ?', [plan.planId]);
    if (how === 'step') {
      plan.steps[0]!.approvalRequired = true;
      plan.checksum = computePlanChecksum(plan);
      execute('UPDATE plans SET steps = ?, checksum = ? WHERE plan_id = ?', [JSON.stringify(plan.steps), plan.checksum, plan.planId]);
    }
    return plan;
  };

  it('a step runs without one only when the plan, the step and the policy decision all say none is needed', async () => {
    for (const how of ['plan', 'step', 'policy'] as const) {
      const plan = needing(how);
      const { context } = await workflowFor(plan);
      refusedForApproval(await attempt(plan, plan.steps[0]!, context));
    }
  });

  it('an approval on record for this workflow and plan lets the step run', async () => {
    for (const how of ['plan', 'step', 'policy'] as const) {
      const plan = needing(how);
      const { workflowId, context } = await workflowFor(plan);
      const approval = recordWorkflowApproval({ workflowId, planId: plan.planId, approverId: 'approver-1', rationale: 'looked at it' });
      expect(approval).toMatchObject({ workflowId, planChecksum: plan.checksum, approverId: 'approver-1' });
      expect(Date.parse(approval!.expiresAt) - Date.parse(approval!.createdAt)).toBe(WORKFLOW_APPROVAL_TTL_MS);
      expect((await attempt(plan, plan.steps[0]!, context)).called, how).toBe(1);
    }
  });

  it('does not count: the requester\'s own, another workflow\'s, an expired one, one for a plan that changed, an edited row', async () => {
    const own = needing('plan');
    const a = await workflowFor(own);
    recordWorkflowApproval({ workflowId: a.workflowId, planId: own.planId, approverId: 'user-1' }); // user-1 made the intent
    refusedForApproval(await attempt(own, own.steps[0]!, a.context));

    const other = needing('plan');
    const b1 = await workflowFor(other);
    const b2 = await workflowFor(other);
    recordWorkflowApproval({ workflowId: b1.workflowId, planId: other.planId, approverId: 'approver-1' });
    refusedForApproval(await attempt(other, other.steps[0]!, b2.context));

    const old = needing('plan');
    const c = await workflowFor(old);
    recordWorkflowApproval({ workflowId: c.workflowId, planId: old.planId, approverId: 'approver-1' }, new Date(Date.now() - WORKFLOW_APPROVAL_TTL_MS));
    expect(usableWorkflowApproval(c.workflowId)).toBeNull();
    refusedForApproval(await attempt(old, old.steps[0]!, c.context));
    expect(usableWorkflowApproval(c.workflowId, new Date(Date.now() - 1000))).not.toBeNull(); // it was usable a second before it ran out

    // The plan is rewritten after approval (a valid checksum for the new steps): the approval was for the old one.
    const changed = needing('plan');
    const d = await workflowFor(changed);
    recordWorkflowApproval({ workflowId: d.workflowId, planId: changed.planId, approverId: 'approver-1' });
    const rewritten: PlanManifest = { ...changed, steps: [{ ...changed.steps[0]!, parameters: { url: 'http://127.0.0.1:9/admin' } }] };
    rewritten.checksum = computePlanChecksum(rewritten);
    execute('UPDATE plans SET steps = ?, checksum = ? WHERE plan_id = ?', [JSON.stringify(rewritten.steps), rewritten.checksum, changed.planId]);
    refusedForApproval(await attempt(rewritten, rewritten.steps[0]!, d.context));

    // Someone edits the approval row to name another approver or a later expiry: the signature no longer matches.
    const edited = needing('plan');
    const e = await workflowFor(edited);
    recordWorkflowApproval({ workflowId: e.workflowId, planId: edited.planId, approverId: 'user-1' });
    execute("UPDATE approvals SET approver_id = 'approver-1' WHERE workflow_id = ?", [e.workflowId]);
    refusedForApproval(await attempt(edited, edited.steps[0]!, e.context));
    const stretched = needing('plan');
    const f = await workflowFor(stretched);
    recordWorkflowApproval({ workflowId: f.workflowId, planId: stretched.planId, approverId: 'approver-1' }, new Date(Date.now() - WORKFLOW_APPROVAL_TTL_MS));
    execute("UPDATE approvals SET expires_at = '2099-01-01T00:00:00.000Z' WHERE workflow_id = ?", [f.workflowId]);
    refusedForApproval(await attempt(stretched, stretched.steps[0]!, f.context));
  });

  it('in the engine: a step that needs approval waits, runs once approved, and skipApproval no longer skips it', async () => {
    const plan = needing('step');
    const { engine, workflowId } = await workflowFor(plan);
    const handler = vi.fn(async (s: PlanStep) => ok(s));
    engine.setStepExecutor(authorizedStepExecutor(handler));
    expect((await engine.startWorkflow(workflowId, plan, { skipApproval: true })).status).toBe('awaiting_approval');
    expect(handler).not.toHaveBeenCalled();

    await engine.approveWorkflow(workflowId, 'approver-1');
    recordWorkflowApproval({ workflowId, planId: plan.planId, approverId: 'approver-1' });
    const done = await engine.startWorkflow(workflowId, plan);
    expect(done.status).toBe('completed'); // it used to pause again at the same step
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('undoing a step that ran is not held back by a missing approval', async () => {
    const plan = store({ compensation: true });
    execute('UPDATE plans SET approval_required = 1 WHERE plan_id = ?', [plan.planId]);
    const { context } = await workflowFor(plan);
    const undo = plan.steps[0]!.compensationAction!;
    const comp: PlanStep = { ...plan.steps[0]!, stepId: `${plan.steps[0]!.stepId}-compensation`, action: undo.action, toolAdapter: undo.toolAdapter, parameters: { ...undo.parameters } };
    expect((await attempt(plan, comp, context)).called).toBe(1);
  });
});

describe('in the workflow engine', () => {
  it('a denied intent\'s workflow fails at its first step and the handler is never called', async () => {
    const plan = store({ policyStatus: 'denied' });
    const engine = new WorkflowEngine();
    await engine.initialize();
    const handler = vi.fn(async (s: PlanStep) => ok(s));
    engine.setStepExecutor(authorizedStepExecutor(handler));
    const workflow = await engine.createWorkflow(plan);
    const done = await engine.startWorkflow(workflow.workflowId, plan, { skipApproval: true });
    expect(done.status).toBe('failed');
    expect(done.error).toContain('policy_denied');
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('every place that runs workflow steps uses the gate', () => {
  const SRC = join(__dirname, '../../src');
  const sources = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : path.endsWith('.ts') ? [path] : [];
  });

  it('setStepExecutor and registerStepExecutor are only ever given authorizedStepExecutor(...)', () => {
    const wired: string[] = [];
    const other: string[] = [];
    for (const file of sources(SRC)) {
      const rel = relative(SRC, file).split(sep).join('/');
      if (rel.startsWith('governance/')) continue; // the separate proxy; see docs/enterprise/tenant-isolation.md
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(/\b(?:setStepExecutor|registerStepExecutor)\(\s*([^\n]{0,40})/g)) {
        const argument = match[1]!;
        if (argument.startsWith('authorizedStepExecutor(')) wired.push(rel);
        else other.push(`${rel}: ${argument.trim()}`);
      }
    }
    expect(wired.sort()).toEqual([
      'api/routes.ts', 'api/routes.ts', 'channels/slack.ts', 'channels/telegram.ts', 'channels/whatsapp.ts', 'cli/index.ts', 'workflow/temporal/worker.ts',
    ]);
    // Everything else is a definition, or the Temporal engine handing on what it was given.
    expect(other.sort()).toEqual([
      'workflow/index.ts: executor: StepExecutor): void {',
      'workflow/index.ts: executor: StepExecutor): void;',
      'workflow/temporal/activities.ts: executor: (step: PlanStep, context: Exec',
      'workflow/temporal/engine.ts: executor);',
      'workflow/temporal/engine.ts: executor: StepExecutor): void {',
    ]);
  });
});
