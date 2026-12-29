/**
 * `aegis workflow approve|reject|cancel`: the local command line has no
 * signed-in identity, so it records no approval, and each change it makes
 * is in the audit ledger as made at the command line.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AuditLedger } from '../../src/audit/index.js';
import { CLI_ACTOR, cliCancel, cliReject, cliReleaseFromWaiting, cliStatus } from '../../src/cli/workflow-actions.js';
import { resetConfig } from '../../src/core/config.js';
import { computePlanChecksum } from '../../src/core/crypto.js';
import { closeDatabase, execute, queryAll, runMigrations } from '../../src/core/database.js';
import { generateIntentId, generatePlanId, generateStepId } from '../../src/core/ids.js';
import type { PlanManifest, PlanStep } from '../../src/core/types.js';
import { usableWorkflowApproval } from '../../src/workflow/approval-records.js';
import { explicitStateOf } from '../../src/workflow/explicit-state.js';
import { WorkflowEngine } from '../../src/workflow/index.js';

const dbPath = join(tmpdir(), `aegis-cli-actions-${randomUUID()}.db`);
let ledger: AuditLedger;
beforeAll(async () => { process.env['DATABASE_PATH'] = dbPath; resetConfig(); runMigrations(); ledger = new AuditLedger(); await ledger.initialize(); });
afterAll(() => { closeDatabase(); if (existsSync(dbPath)) unlinkSync(dbPath); delete process.env['DATABASE_PATH']; resetConfig(); });

/** A workflow that waits for approval and has sent nothing. */
async function waiting() {
  const now = new Date().toISOString();
  const planId = generatePlanId();
  const intentId = generateIntentId();
  const step: PlanStep = {
    stepId: generateStepId(), planId, sequenceNumber: 0, action: 'write', description: 'write', toolAdapter: 'capture', parameters: {}, sideEffect: true, dependencies: [],
    requiredCapabilities: [], idempotencyKey: `idem-${planId}`, estimatedCost: 0, estimatedDuration: 1, riskLevel: 'low', approvalRequired: false, timeout: 2000,
  };
  const plan: PlanManifest = { planId, intentId, version: 1, createdAt: now, updatedAt: now, steps: [step], totalEstimatedCost: 0, totalEstimatedDuration: 1, riskLevel: 'low', approvalRequired: true, checksum: '' };
  plan.checksum = computePlanChecksum(plan);
  execute(
    `INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, policy_status, confidence, created_at, updated_at)
     VALUES (?, 'user-1', 'test', '{}', 'low', 'internal', '{}', 'approved', 0.9, ?, ?)`, [intentId, now, now]);
  execute(
    `INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at)
     VALUES (?, ?, 1, ?, 0, 1, 'low', 1, ?, ?, ?)`, [planId, intentId, JSON.stringify(plan.steps), plan.checksum, now, now]);
  const engine = new WorkflowEngine();
  await engine.initialize();
  const workflow = await engine.createWorkflow(plan);
  return { engine, workflowId: workflow.workflowId };
}
const eventsOf = (workflowId: string) => queryAll<{ event_type: string; actor_id: string; action: string }>(
  'SELECT event_type, actor_id, action FROM audit_events WHERE workflow_id = ? ORDER BY rowid', [workflowId]);

describe('the workflow commands of the local command line', () => {
  it('approve releases the workflow from waiting, records no approval, and says so in the ledger', async () => {
    const { engine, workflowId } = await waiting();
    const outcome = await cliReleaseFromWaiting(engine, ledger, workflowId);
    expect(outcome.lines[0]).toBe('Workflow released from waiting. No approval was recorded: this command has no signed-in identity.');
    expect((await engine.getWorkflow(workflowId))!.status).toBe('pending');
    expect(usableWorkflowApproval(workflowId)).toBeNull();
    // Until this change nothing was written to the ledger for any of the three commands.
    expect(eventsOf(workflowId)).toEqual([{ event_type: 'workflow_resumed', actor_id: CLI_ACTOR, action: 'release_from_waiting_cli' }]);
    // It is not an approval event, and no approval event names the command line.
    expect(queryAll("SELECT 1 FROM audit_events WHERE event_type = 'approval_granted' AND actor_id = ?", [CLI_ACTOR])).toEqual([]);
  });

  it('reject ends the workflow and is recorded with its reason hashed, not stored', async () => {
    const { engine, workflowId } = await waiting();
    expect((await cliReject(engine, ledger, workflowId, 'not this week, token=CANARY-cli-4410')).lines).toEqual(['Workflow rejected']);
    // Stored as cancelled with the rejection in its note; the explicit state tells it from a plain cancel.
    const rejected = (await engine.getWorkflow(workflowId))!;
    expect([rejected.status, explicitStateOf(rejected, [])]).toEqual(['cancelled', 'denied']);
    expect(eventsOf(workflowId)).toEqual([{ event_type: 'approval_denied', actor_id: CLI_ACTOR, action: 'reject_workflow_cli' }]);
    expect(JSON.stringify(queryAll('SELECT * FROM audit_events WHERE workflow_id = ?', [workflowId]))).not.toContain('CANARY-cli-4410');
  });

  it('cancel is recorded when it changes something, and says so when it does not', async () => {
    const { engine, workflowId } = await waiting();
    expect(await cliCancel(engine, ledger, workflowId)).toEqual({ changed: true, lines: ['Workflow cancelled'] });
    expect(eventsOf(workflowId)).toEqual([{ event_type: 'workflow_cancelled', actor_id: CLI_ACTOR, action: 'cancel_workflow_cli' }]);
    // A second time, and on a workflow that has ended: nothing changes, nothing more is recorded, and it no longer prints "cancelled".
    expect(await cliCancel(engine, ledger, workflowId)).toEqual({ changed: false, lines: ['Nothing was changed: the workflow is cancelled'] });
    const ended = await waiting();
    await cliReject(ended.engine, ledger, ended.workflowId, 'no');
    expect(await cliCancel(ended.engine, ledger, ended.workflowId)).toEqual({ changed: false, lines: ['Nothing was changed: the workflow is cancelled'] });
    expect(eventsOf(workflowId)).toHaveLength(1);
    expect(eventsOf(ended.workflowId).map((e) => e.action)).toEqual(['reject_workflow_cli']);
  });

  it('status prints the workflow as stored and adds its explicit state', async () => {
    const { engine, workflowId } = await waiting();
    const stored = (await engine.getWorkflow(workflowId))!;
    expect(await cliStatus(engine, workflowId)).toEqual({ ...stored, explicitState: 'pending_review' });
    await cliReject(engine, ledger, workflowId, 'no');
    expect(await cliStatus(engine, workflowId)).toMatchObject({ status: 'cancelled', explicitState: 'denied' });
    await expect(cliStatus(engine, 'wfl_missing')).rejects.toThrow('Workflow not found: wfl_missing');
  });

  it('a workflow that does not exist is an error, and nothing is recorded', async () => {
    const { engine } = await waiting();
    for (const act of [() => cliReleaseFromWaiting(engine, ledger, 'wfl_missing'), () => cliReject(engine, ledger, 'wfl_missing', 'x'), () => cliCancel(engine, ledger, 'wfl_missing')]) {
      await expect(act()).rejects.toThrow('Workflow not found: wfl_missing');
    }
    expect(eventsOf('wfl_missing')).toEqual([]);
    expect((await ledger.verifyChain()).valid).toBe(true);
  });
});
