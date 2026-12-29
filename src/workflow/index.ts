/**
 * AEGIS-T2A Durable Workflow Engine
 *
 * Orchestrates plan execution with checkpointing, retries, and compensation.
 */

import { redactText } from '../release/redact.js';
import {
  WorkflowState,
  WorkflowStatus,
  PlanManifest,
  PlanStep,
  StepExecutionResult,
  ActorType,
  EventType,
} from '../core/types.js';
import { createHash } from 'crypto';
import { getAuditLedger } from '../audit/index.js';
import { generateWorkflowId, generateId } from '../core/ids.js';
import { componentLogger, logWorkflow, logStep } from '../core/logger.js';
import { usableWorkflowApproval } from './approval-records.js';
import { MAX_RECEIPT_REFERENCE, verifyStepFor } from '../executor/named-operations.js';
import { stepWrites } from '../executor/manifests.js';
import { RETRY_WINDOW_MS, backoffMs, isTransient } from './retry.js';
import { execute, transaction, queryOne, queryAll } from '../core/database.js';
import { getConfig } from '../core/config.js';
import { getMetricsRegistry } from '../observability/metrics.js';
import { TemporalWorkflowEngine } from './temporal/engine.js';

// Re-export Compensation Verifier
export {
  CompensationVerifier,
  getCompensationVerifier,
  initializeCompensationVerifier,
  defaultVerifierConfig,
} from './compensation-verifier.js';
export type {
  CompensationVerifierConfig,
  CompensationRule,
  VerificationResult,
  StepVerificationResult,
  CompensationGap,
  VerificationIssue,
  VerificationRecommendation,
  CompensationCoverage,
  CompensationRiskAssessment,
} from './compensation-verifier.js';

const logger = componentLogger('workflow');

// =============================================================================
// Types
// =============================================================================

export interface WorkflowOptions {
  skipApproval?: boolean;
  dryRun?: boolean;
  checkpointInterval?: number;
  approvalTimeoutHours?: number;
}

export interface ExecutionContext {
  workflowId: string;
  planId: string;
  intentId: string;
  variables: Map<string, unknown>;
  stepOutputs: Map<string, Record<string, unknown>>;
}

export type StepExecutor = (
  step: PlanStep,
  context: ExecutionContext
) => Promise<StepExecutionResult>;

// =============================================================================
// Workflow Engine
// =============================================================================

export interface WorkflowEngineAdapter {
  initialize(): Promise<void>;
  setStepExecutor(executor: StepExecutor): void;
  createWorkflow(plan: PlanManifest): Promise<WorkflowState>;
  startWorkflow(workflowId: string, plan: PlanManifest, options?: WorkflowOptions): Promise<WorkflowState>;
  approveWorkflow(workflowId: string, approverId: string): Promise<void>;
  rejectWorkflow(workflowId: string, approverId: string, reason: string): Promise<void>;
  cancelWorkflow(workflowId: string): Promise<void>;
  getWorkflow(workflowId: string): Promise<WorkflowState | null>;
  pauseWorkflow?(workflowId: string): Promise<void>;
  resumeWorkflow?(workflowId: string, plan: PlanManifest, options?: WorkflowOptions): Promise<WorkflowState>;
  /** Native engine only: what a person found out about a write whose outcome was not known. */
  resolveUncertainStep?(workflowId: string, plan: PlanManifest, resolution: { happened: boolean; resolvedBy: string; note: string }, options?: WorkflowOptions): Promise<WorkflowState>;
}

/** Thrown by resolveUncertainStep when the workflow is not waiting on a write with an unknown outcome. */
/**
 * Thrown out of a running workflow when another engine took the run for interrupted while this one stalled
 * between steps. This engine stops there: it sends nothing more and does not write its state over the other's.
 */
export class RunTakenOverError extends Error {
  constructor(workflowId: string) {
    super(`The run of workflow ${workflowId} was taken over by another engine; this engine stopped and recorded nothing more`);
    this.name = 'RunTakenOverError';
  }
}

/**
 * Thrown out of a running workflow when another engine found this engine's attempt abandoned and took the
 * step over. This engine stops there and stores nothing more: the workflow's record is the other engine's.
 */
export class AttemptTakenOverError extends Error {
  constructor(stepId: string) {
    super(`The attempt at step ${stepId} was taken over by another engine; this engine stopped and recorded nothing more`);
    this.name = 'AttemptTakenOverError';
  }
}

const COMPENSATION_SUFFIX = '-compensation';

/** The start of the error when a workflow that has ended is started again. Nothing is sent. */
/** How a workflow's error starts when a completed write has no audit record yet. */
export const EVIDENCE_NOT_RECORDED = 'evidence_not_recorded';
const EVIDENCE_UNAVAILABLE = 'evidence_unavailable: the audit record that a write is about to be sent could not be written';
export const WORKFLOW_ENDED = 'A workflow that has ended cannot be started again';

/** Starts the message of the error thrown when another workflow of the same plan is running. */
export const PLAN_IN_PROGRESS = 'plan_in_progress';
export const NOT_HELD_UNCERTAIN = 'The workflow is not held at a step whose outcome is not known';

export class WorkflowEngine implements WorkflowEngineAdapter {
  private initialized = false;
  private config = getConfig();
  private stepExecutor: StepExecutor | null = null;
  private runningWorkflows = new Map<string, AbortController>();
  /** The fencing token of each run this engine holds: the number its claim raised `workflow_runs.token` to. */
  private runTokens = new Map<string, number>();

  /** Raise a workflow's fencing token: whoever held the run before can no longer write its state. Returns the new number. */
  private raiseRunToken(workflowId: string): number {
    return queryOne<{ token: number }>(
      `INSERT INTO workflow_runs (workflow_id, token, owner, raised_at) VALUES (?, 1, ?, ?)
       ON CONFLICT(workflow_id) DO UPDATE SET token = token + 1, owner = excluded.owner, raised_at = excluded.raised_at
       RETURNING token`, [workflowId, this.engineId, new Date().toISOString()])!.token;
  }

  /** Throws when this engine holds a run of the workflow and its token is no longer the stored one. Call inside the transaction that writes. */
  private assertRunHeld(workflowId: string): void {
    const held = this.runTokens.get(workflowId);
    if (held === undefined) return;
    const stored = queryOne<{ token: number }>('SELECT token FROM workflow_runs WHERE workflow_id = ?', [workflowId])?.token;
    if (stored !== held) throw new RunTakenOverError(workflowId);
  }
  /** This engine, as written on the attempts it opens. A new one each time the process starts. */
  private readonly engineId = generateId();
  /** How often an open attempt says it is still being worked on, and how old that may be before it counts as abandoned. */
  private heartbeatMs = 5_000;
  private staleMs = 30_000;
  private recoveryTimer: NodeJS.Timeout | null = null;

  /** Set before `initialize`. For tests and for installations whose steps or pauses call for other values. */
  setAttemptTiming(timing: { heartbeatMs?: number; staleMs?: number }): void {
    if (timing.heartbeatMs !== undefined) this.heartbeatMs = timing.heartbeatMs;
    if (timing.staleMs !== undefined) this.staleMs = timing.staleMs;
  }

  /**
   * Initialize the workflow engine
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    // Recover any interrupted workflows
    await this.recoverInterruptedWorkflows();

    this.initialized = true;
    logger.info('Workflow engine initialized');
  }

  /**
   * Set the step executor function
   */
  setStepExecutor(executor: StepExecutor): void {
    this.stepExecutor = executor;
  }

  /**
   * Create a new workflow from a plan
   */
  async createWorkflow(plan: PlanManifest): Promise<WorkflowState> {
    const workflowId = generateWorkflowId();
    const now = new Date().toISOString();

    const workflow: WorkflowState = {
      workflowId,
      intentId: plan.intentId,
      planId: plan.planId,
      planVersion: plan.version,
      status: plan.approvalRequired ? 'awaiting_approval' : 'pending',
      currentStepId: undefined,
      completedSteps: [],
      failedSteps: [],
      compensationStack: [],
      checkpointData: {},
      approvalRequired: plan.approvalRequired,
      updatedAt: now,
    };

    await this.persistWorkflow(workflow);

    logWorkflow(workflowId, 'created', {
      planId: plan.planId,
      status: workflow.status,
    });

    return workflow;
  }

  /**
   * Start executing a workflow
   */
  async startWorkflow(
    workflowId: string,
    plan: PlanManifest,
    options: WorkflowOptions = {}
  ): Promise<WorkflowState> {
    const workflow = await this.getWorkflow(workflowId);
    if (!workflow) {
      throw new Error(`Workflow not found: ${workflowId}`);
    }

    if (workflow.status === 'awaiting_approval' && !options.skipApproval) {
      throw new Error('Workflow requires approval before execution');
    }

    if (workflow.status === 'running') {
      throw new Error('Workflow is already running');
    }

    if (workflow.status === 'completed') {
      throw new Error('Workflow has already completed');
    }

    // A workflow that failed, was cancelled or is being undone has ended. Started again it would run the step
    // that failed and those after it, although the earlier steps have been undone.
    if (workflow.status === 'failed' || workflow.status === 'cancelled' || workflow.status === 'compensating') {
      throw new Error(`${WORKFLOW_ENDED}: it is ${workflow.status}`);
    }

    // Held at an undo: the plan's steps are not run again. It waits for what a person finds about that undo.
    if (workflow.status === 'paused' && workflow.currentStepId?.endsWith(COMPENSATION_SUFFIX) && workflow.error?.startsWith('outcome_uncertain:')) {
      return workflow;
    }

    // Held because a completed write has no audit record: the record is written first, from the stored
    // step record. While that cannot be done the workflow stays held and nothing further is sent. The record
    // is written after the run is claimed below, so that of two resumes at the same moment only one writes it.
    let owedRecord: (() => Promise<boolean>) | undefined;
    if (workflow.status === 'paused' && workflow.error?.startsWith(`${EVIDENCE_NOT_RECORDED}:`)) {
      const step = plan.steps.find((s) => s.stepId === workflow.currentStepId);
      const row = queryOne<{ status: string; inputs: string; outputs: string; error: string | null; duration_ms: number; cost_incurred: number }>(
        'SELECT status, inputs, outputs, error, duration_ms, cost_incurred FROM step_executions WHERE workflow_id = ? AND step_id = ? ORDER BY rowid DESC LIMIT 1',
        [workflowId, workflow.currentStepId ?? '']);
      if (!step || !row) return workflow;
      const recorded = JSON.parse(row.inputs) as { parameters?: Record<string, unknown>; dlpFindings?: StepExecutionResult['dlpFindings'] };
      owedRecord = () => this.auditStep(step, { workflowId, planId: workflow.planId, intentId: workflow.intentId, variables: new Map(), stepOutputs: new Map() }, {
        stepId: step.stepId, status: 'completed', outputs: JSON.parse(row.outputs) as Record<string, unknown>, durationMs: row.duration_ms, costIncurred: row.cost_incurred,
        inputs: recorded.parameters ?? {}, dlpFindings: recorded.dlpFindings ?? [],
      });
    }

    // Set up abort controller for cancellation
    const abortController = new AbortController();
    this.runningWorkflows.set(workflowId, abortController);

    try {
      // Update status to running
      // The run is claimed in one statement: the stored status changes to running only if it is still what was
      // read above. Of two engines that start the same workflow at the same instant, one gets it; the other is
      // told so and changes nothing.
      const startedAt = new Date().toISOString();
      // The same statement refuses the run while another workflow of the same plan is running or being undone:
      // two requests to run one plan at the same moment would otherwise each send the plan's writes.
      const IN_PROGRESS = "o.plan_id = workflows.plan_id AND o.workflow_id <> workflows.workflow_id AND o.status IN ('running', 'compensating')";
      // With the claim, in its transaction, the run's fencing token is raised and kept by this engine.
      const claimed = transaction(() => {
        const got = execute(
          `UPDATE workflows SET status = ?, started_at = ?, updated_at = ? WHERE workflow_id = ? AND status = ?
              AND NOT EXISTS (SELECT 1 FROM workflows o WHERE ${IN_PROGRESS})`,
          ['running', startedAt, startedAt, workflowId, workflow.status]).changes === 1;
        if (got) this.runTokens.set(workflowId, this.raiseRunToken(workflowId));
        return got;
      });
      if (!claimed) {
        const other = queryOne<{ workflow_id: string }>(
          `SELECT o.workflow_id FROM workflows o JOIN workflows ON workflows.workflow_id = ? WHERE ${IN_PROGRESS} LIMIT 1`, [workflowId])?.workflow_id;
        const now = queryOne<{ status: string }>('SELECT status FROM workflows WHERE workflow_id = ?', [workflowId])?.status;
        if (other && now === workflow.status) throw new Error(`${PLAN_IN_PROGRESS}: workflow ${other} of this plan is running`);
        throw new Error(now === 'running' ? 'Workflow is already running' : now === 'completed' ? 'Workflow has already completed'
          : `Workflow changed while it was being started: it is ${now ?? 'gone'}`);
      }
      if (owedRecord) {
        if (!(await owedRecord())) {
          // Still cannot be written: held again as it was. The stored reason was not touched by the claim.
          execute("UPDATE workflows SET status = 'paused', updated_at = ? WHERE workflow_id = ? AND status = 'running'", [new Date().toISOString(), workflowId]);
          return await this.getWorkflow(workflowId) ?? workflow;
        }
        delete workflow.error;
      }
      workflow.status = 'running';
      workflow.startedAt = startedAt;
      workflow.updatedAt = workflow.startedAt;
      await this.persistWorkflow(workflow);

      logWorkflow(workflowId, 'started', { planId: plan.planId });

      // Execute the workflow
      await this.executeWorkflow(workflow, plan, abortController.signal, options);

      return await this.getWorkflow(workflowId) ?? workflow;
    } finally {
      this.runningWorkflows.delete(workflowId);
      this.runTokens.delete(workflowId);
    }
  }

  /**
   * Execute workflow steps
   */
  private async executeWorkflow(
    workflow: WorkflowState,
    plan: PlanManifest,
    signal: AbortSignal,
    options: WorkflowOptions
  ): Promise<void> {
    const context: ExecutionContext = {
      workflowId: workflow.workflowId,
      planId: plan.planId,
      intentId: plan.intentId,
      variables: new Map(),
      stepOutputs: new Map(),
    };

    // Load any existing step outputs from checkpoints
    if (workflow.checkpointData) {
      const checkpoint = workflow.checkpointData as { stepOutputs?: Record<string, Record<string, unknown>> };
      if (checkpoint.stepOutputs) {
        for (const [stepId, outputs] of Object.entries(checkpoint.stepOutputs)) {
          context.stepOutputs.set(stepId, outputs);
        }
      }
    }

    // Get execution order
    const executionOrder = this.topologicalSort(plan.steps);
    const completedSet = new Set(workflow.completedSteps);

    for (const step of executionOrder) {
      // Check for cancellation
      this.noteCancelFromElsewhere(workflow.workflowId);
      if (signal.aborted) {
        this.markCancelled(workflow);
        await this.persistWorkflow(workflow);
        return;
      }

      // Skip already completed steps
      if (completedSet.has(step.stepId)) {
        continue;
      }

      // Check if step needs approval
      // A step that needs approval waits, unless an approval for this workflow and plan is on record.
      if (step.approvalRequired && !usableWorkflowApproval(workflow.workflowId)) {
        workflow.status = 'awaiting_approval';
        workflow.currentStepId = step.stepId;
        workflow.updatedAt = new Date().toISOString();
        await this.persistWorkflow(workflow);

        logStep(step.stepId, workflow.workflowId, 'awaiting_approval', {
          riskLevel: step.riskLevel,
        });

        return;
      }

      // Check dependencies
      const depsReady = step.dependencies.every((depId) => completedSet.has(depId));
      if (!depsReady) {
        workflow.status = 'failed';
        workflow.error = `Dependencies not satisfied for step ${step.stepId}`;
        workflow.failedSteps.push(step.stepId);
        workflow.updatedAt = new Date().toISOString();
        await this.persistWorkflow(workflow);
        return;
      }

      // Execute the step
      workflow.currentStepId = step.stepId;
      workflow.updatedAt = new Date().toISOString();
      await this.persistWorkflow(workflow);
      // That write found the workflow cancelled by another engine: the step is not sent.
      if (signal.aborted && (workflow.status as string) === 'cancelled') return;

      let result = await this.executeStep(step, context, options);
      // An error's text comes from a tool or a remote service and can carry a credential. It is redacted here, once,
      // before it reaches the workflow's stored state, the step's record, the log or the ledger.
      if (result.error) result = { ...result, error: redactText(result.error) };
      // Looked at before this engine writes its own state again, which would otherwise write over the cancel.
      this.noteCancelFromElsewhere(workflow.workflowId);
      if (result.errorCode === 'outcome_uncertain') result = await this.reconcileByAsking(step, context, result);

      // Record step execution
      await this.recordStepExecution(workflow.workflowId, step.stepId, result);
      const audited = await this.auditStep(step, context, result);

      if (result.status === 'completed') {
        workflow.completedSteps.push(step.stepId);
        completedSet.add(step.stepId);
        context.stepOutputs.set(step.stepId, result.outputs);

        // Add to compensation stack if step has side effects
        if (stepWrites(step) && step.compensationAction) {
          workflow.compensationStack.push({
            stepId: step.stepId,
            compensationAction: step.compensationAction,
            executedAt: new Date().toISOString(),
            outputs: result.outputs,
            dependsOn: this.allDependencies(step, plan.steps),
          });
        }

        // Checkpoint
        await this.checkpoint(workflow, context);

        // A write happened and its audit record could not be written. The step record and the attempt say
        // it completed; nothing further is sent until the audit record exists (written when the workflow is resumed).
        if (!audited && stepWrites(step)) {
          workflow.status = 'paused';
          workflow.currentStepId = step.stepId;
          workflow.error = `${EVIDENCE_NOT_RECORDED}: step ${step.stepId} completed and its audit record could not be written; nothing further is sent until it is, when this workflow is resumed`;
          workflow.updatedAt = new Date().toISOString();
          await this.persistWorkflow(workflow);
          logStep(step.stepId, workflow.workflowId, 'evidence_not_recorded', {});
          return;
        }

        logStep(step.stepId, workflow.workflowId, 'completed', {
          durationMs: result.durationMs,
          cost: result.costIncurred,
        });
      } else {
        // Refused for want of an approval: nothing ran, so nothing failed and nothing is undone.
        // The workflow waits at this step, as it does for a step marked as needing approval.
        if (result.errorCode === 'approval_required') {
          // Cancelled meanwhile: it does not go back to waiting, where it could be approved and run.
          if (signal.aborted) {
            this.markCancelled(workflow);
            await this.persistWorkflow(workflow);
            return;
          }
          workflow.status = 'awaiting_approval';
          workflow.currentStepId = step.stepId;
          workflow.updatedAt = new Date().toISOString();
          await this.persistWorkflow(workflow);
          logStep(step.stepId, workflow.workflowId, 'awaiting_approval', { reason: result.error });
          return;
        }

        // A write was sent and how it ended is not known. Nothing is undone and nothing more is sent:
        // the workflow is held at this step until a person says what happened (resolveUncertainStep).
        if (result.errorCode === 'outcome_uncertain') {
          workflow.status = 'paused';
          workflow.currentStepId = step.stepId;
          workflow.error = result.error;
          workflow.updatedAt = new Date().toISOString();
          await this.persistWorkflow(workflow);
          logStep(step.stepId, workflow.workflowId, 'outcome_uncertain', { reason: result.error });
          return;
        }

        // The workflow was cancelled while this step ran, and the step then failed. Cancelling undoes nothing,
        // so this failure does not start the undo of earlier steps: the workflow ends cancelled, and says so.
        if (signal.aborted) {
          workflow.failedSteps.push(step.stepId);
          this.markCancelled(workflow);
          const failure = `step ${step.stepId} had failed when the cancel took effect: ${result.error ?? 'no reason given'}`;
          workflow.error = workflow.error ? `${workflow.error}; ${failure}` : `cancelled: ${failure}`;
          await this.persistWorkflow(workflow);
          logStep(step.stepId, workflow.workflowId, 'failed', { error: result.error, cancelled: true });
          return;
        }

        // Step failed
        workflow.failedSteps.push(step.stepId);
        workflow.status = 'failed';
        workflow.error = result.error;
        workflow.updatedAt = new Date().toISOString();
        await this.persistWorkflow(workflow);

        logStep(step.stepId, workflow.workflowId, 'failed', {
          error: result.error,
        });

        // Trigger compensation
        await this.compensate(workflow, context, options);
        return;
      }
    }

    // All steps completed
    workflow.status = 'completed';
    workflow.currentStepId = undefined;
    workflow.completedAt = new Date().toISOString();
    workflow.updatedAt = workflow.completedAt;
    await this.persistWorkflow(workflow);

    logWorkflow(workflow.workflowId, 'completed', {
      stepCount: workflow.completedSteps.length,
    });
  }

  /**
   * Execute a single step
   */
  private async executeStep(
    step: PlanStep,
    context: ExecutionContext,
    options: WorkflowOptions
  ): Promise<StepExecutionResult> {
    const startTime = Date.now();

    logStep(step.stepId, context.workflowId, 'started', {
      action: step.action,
      adapter: step.toolAdapter,
    });

    // If dry run, simulate success
    if (options.dryRun) {
      return {
        stepId: step.stepId,
        status: 'completed',
        outputs: { dryRun: true },
        durationMs: Date.now() - startTime,
        costIncurred: 0,
      };
    }

    // With no executor nothing can be run. Say so; a made-up success would be recorded as a real one.
    if (!this.stepExecutor) {
      logger.error({ stepId: step.stepId }, 'No step executor configured; the step was not run');
      return {
        stepId: step.stepId,
        status: 'failed',
        outputs: {},
        error: EXECUTOR_UNAVAILABLE,
        errorCode: 'executor_unavailable',
        durationMs: Date.now() - startTime,
        costIncurred: 0,
      };
    }

    // Execute with retry logic
    let lastError: string | undefined;
    const maxRetries = step.retryPolicy?.maxRetries ?? 3;

    const uncertain = (reason: string): StepExecutionResult => ({
      stepId: step.stepId,
      status: 'failed',
      outputs: {},
      error: `outcome_uncertain: ${reason}; the step writes, so it was not sent again`,
      errorCode: 'outcome_uncertain',
      durationMs: Date.now() - startTime,
      costIncurred: 0,
    });

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      // A workflow that was cancelled while this step failed, or while it waited to be asked again, is not asked again.
      if (attempt > 0) {
        this.noteCancelFromElsewhere(context.workflowId);
        if (this.runningWorkflows.get(context.workflowId)?.signal.aborted) break;
      }
      // A step that writes is not sent while an earlier send of it in this workflow has no known end, or ended well.
      // Looking for that earlier send and writing this attempt down happen under one write lock: two engines in
      // two processes that look at the same instant would otherwise both find nothing, and both send.
      const claim = transaction((): { attemptId: string } | { earlier: { attempt: number; state: string } } => {
        // Not sent by an engine whose run was taken over since it last looked.
        this.assertRunHeld(context.workflowId);
        if (stepWrites(step)) {
          const earlier = queryOne<{ attempt: number; state: string }>(
            "SELECT attempt, state FROM step_attempts WHERE workflow_id = ? AND step_id = ? AND state IN ('running', 'uncertain', 'completed') ORDER BY attempt LIMIT 1",
            [context.workflowId, step.stepId]);
          if (earlier?.state === 'running' && this.abandoned(context.workflowId, step.stepId)) {
            // Its engine has not said it is alive for too long. How the attempt ended is then simply not known.
            execute("UPDATE step_attempts SET state = 'uncertain', error_code = 'outcome_uncertain', ended_at = ? WHERE workflow_id = ? AND step_id = ? AND state = 'running'",
              [new Date().toISOString(), context.workflowId, step.stepId]);
          }
          if (earlier) return { earlier };
        }
        // The attempt is written down before the step is sent. A step that cannot be written down is not sent.
        return { attemptId: this.openAttempt(step, context) };
      });
      if ('earlier' in claim) {
        return uncertain(claim.earlier.state === 'completed'
          ? `attempt ${claim.earlier.attempt} at this step completed and the workflow did not record it`
          : `how attempt ${claim.earlier.attempt} at this step ended is not known`);
      }
      const attemptId = claim.attemptId;
      // So is the signed audit record that a write is about to be sent.
      if (stepWrites(step) && !(await this.evidenceBeforeSend(step, context))) {
        this.closeAttempt(attemptId, 'refused', 'evidence_unavailable');
        return {
          stepId: step.stepId, status: 'failed', outputs: {}, errorCode: 'evidence_unavailable',
          error: `${EVIDENCE_UNAVAILABLE}; nothing was run`, durationMs: Date.now() - startTime, costIncurred: 0,
        };
      }
      try {
        const result = await Promise.race([
          this.stepExecutor(step, context),
          this.timeout(step.timeout, step.stepId),
        ]);

        // A code on a failed result means nothing was run (refused), except the one that says the outcome is not known.
        if (!this.closeAttempt(attemptId, result.status === 'completed' ? 'completed'
          : result.errorCode === 'outcome_uncertain' ? 'uncertain' : result.errorCode ? 'refused' : 'failed', result.errorCode,
          stepWrites(step) ? result.outputs?.['receipt'] : undefined)) {
          throw new AttemptTakenOverError(step.stepId);
        }
        // A read that reported a failure which may pass by itself is asked again, within the step's retries.
        if (!stepWrites(step) && result.status === 'failed' && !result.errorCode && isTransient(result.error)
          && attempt < maxRetries && Date.now() - startTime < RETRY_WINDOW_MS) {
          lastError = result.error;
          const backoff = backoffMs(attempt, step.retryPolicy);
          logger.warn({ stepId: step.stepId, attempt, backoff, error: lastError }, 'A read failed in a way that may pass; retrying');
          await this.sleep(backoff);
          continue;
        }
        return result;
      } catch (error) {
        if (error instanceof AttemptTakenOverError) throw error;
        lastError = error instanceof Error ? error.message : 'Unknown error';

        // The send may have been accepted before the error or the timeout. Sending a write again could do it twice.
        if (stepWrites(step)) {
          if (!this.closeAttempt(attemptId, 'uncertain', 'outcome_uncertain')) throw new AttemptTakenOverError(step.stepId);
          logger.error({ stepId: step.stepId, attempt, error: lastError }, 'A step that writes ended without a known outcome; it is not sent again');
          return uncertain(lastError);
        }
        if (!this.closeAttempt(attemptId, 'failed')) throw new AttemptTakenOverError(step.stepId);

        // Only a failure that may pass by itself is tried again: an error in this program would fail the same way.
        if (!isTransient(lastError) || Date.now() - startTime >= RETRY_WINDOW_MS) break;

        if (attempt < maxRetries) {
          const backoff = backoffMs(attempt, step.retryPolicy);

          logger.warn(
            { stepId: step.stepId, attempt, backoff, error: lastError },
            'Step failed, retrying'
          );

          await this.sleep(backoff);
        }
      }
    }

    return {
      stepId: step.stepId,
      status: 'failed',
      outputs: {},
      error: lastError ?? 'Step execution failed',
      durationMs: Date.now() - startTime,
      costIncurred: 0,
    };
  }

  /** Writes down that a step is about to be handed to the executor. Throws when it cannot be written down. */
  private openAttempt(step: PlanStep, context: ExecutionContext): string {
    const attemptId = generateId();
    const operationId = createHash('sha256').update(`${context.planId}\n${step.stepId}\n${step.idempotencyKey}`).digest('hex');
    const now = new Date().toISOString();
    execute(
      `INSERT INTO step_attempts (attempt_id, workflow_id, step_id, operation_id, attempt, writes, state, started_at, owner, heartbeat_at,
                                  plan_checksum, deadline_at, approval_id)
       VALUES (?, ?, ?, ?, (SELECT COALESCE(MAX(attempt), 0) + 1 FROM step_attempts WHERE workflow_id = ? AND step_id = ?), ?, 'running', ?, ?, ?,
               (SELECT p.checksum FROM plans p JOIN workflows w ON w.plan_id = p.plan_id WHERE w.workflow_id = ?), ?, ?)`,
      [
        attemptId, context.workflowId, step.stepId, operationId, context.workflowId, step.stepId, stepWrites(step) ? 1 : 0, now, this.engineId, now,
        // What the attempt was made under: the stored plan as it is now, how long the engine waits, and the approval on record, if any.
        context.workflowId, new Date(Date.parse(now) + (step.timeout ?? 0)).toISOString(), usableWorkflowApproval(context.workflowId)?.approvalId ?? null,
      ],
    );
    // While the attempt is open, say so now and then: an engine that starts meanwhile can tell this one is alive.
    const beat = setInterval(() => {
      try {
        execute("UPDATE step_attempts SET heartbeat_at = ? WHERE attempt_id = ? AND state = 'running'", [new Date().toISOString(), attemptId]);
      } catch { /* the next beat, or the close, will say */ }
    }, this.heartbeatMs);
    beat.unref();
    this.beats.set(attemptId, beat);
    return attemptId;
  }
  private beats = new Map<string, NodeJS.Timeout>();
  /** The workflows this engine is undoing right now. */
  private compensating = new Set<string>();

  /**
   * Close an attempt this engine opened. False when it was no longer open: another engine found it abandoned
   * and took the step over, and what this engine learned about it must not be acted on.
   */
  private closeAttempt(attemptId: string, state: 'completed' | 'failed' | 'refused' | 'uncertain', errorCode?: string, receipt?: unknown): boolean {
    const beat = this.beats.get(attemptId);
    if (beat) { clearInterval(beat); this.beats.delete(attemptId); }
    return execute("UPDATE step_attempts SET state = ?, error_code = ?, ended_at = ?, provider_receipt = ? WHERE attempt_id = ? AND state = 'running'",
      [state, errorCode ?? null, new Date().toISOString(), this.receiptToKeep(state, receipt), attemptId]).changes > 0;
  }

  /** The provider receipt of a completed step as stored: a status and a short reference, and nothing else it may carry. */
  private receiptToKeep(state: string, receipt: unknown): string | null {
    if (state !== 'completed' || receipt === null || typeof receipt !== 'object') return null;
    const { status, reference } = receipt as { status?: unknown; reference?: unknown };
    if (typeof status !== 'number' || !Number.isInteger(status)) return null;
    return JSON.stringify({ status, reference: typeof reference === 'string' && reference.length <= MAX_RECEIPT_REFERENCE ? reference : null });
  }

  /**
   * Run compensation for failed workflow
   */
  async compensate(
    workflow: WorkflowState,
    context: ExecutionContext,
    _options: WorkflowOptions
  ): Promise<void> {
    if (workflow.compensationStack.length === 0) {
      logger.info({ workflowId: workflow.workflowId }, 'No compensation needed');
      return;
    }

    workflow.status = 'compensating';
    workflow.updatedAt = new Date().toISOString();
    await this.persistWorkflow(workflow);
    this.compensating.add(workflow.workflowId);
    try {
      await this.runCompensations(workflow, context);
    } finally {
      this.compensating.delete(workflow.workflowId);
    }
  }

  private async runCompensations(workflow: WorkflowState, context: ExecutionContext): Promise<void> {

    logWorkflow(workflow.workflowId, 'compensating', {
      stepsToCompensate: workflow.compensationStack.length,
    });

    // Execute compensations in reverse order
    const compensations = [...workflow.compensationStack].reverse();
    const notUndone: string[] = [];
    // Steps that something still in place depends on, with what that is. They are not undone: undoing them
    // would take away what a step that could not be undone still stands on.
    const neededBy = new Map<string, string>();
    const leftInPlace = (comp: { stepId: string; dependsOn?: string[] | undefined }, why: string): void => {
      notUndone.push(`${comp.stepId} (${why})`);
      for (const dependency of comp.dependsOn ?? []) if (!neededBy.has(dependency)) neededBy.set(dependency, comp.stepId);
    };

    for (const comp of compensations) {
      const undoId = `${comp.stepId}-compensation`;
      const dependant = neededBy.get(comp.stepId);
      if (dependant !== undefined) {
        leftInPlace(comp, `not sent: ${dependant} depends on it and is still in place`);
        logStep(comp.stepId, workflow.workflowId, 'compensation_skipped', { dependant });
        continue;
      }
      // What is on record about this undo from an earlier pass (the workflow was held at an undo, or the engine
      // stopped). An undo that completed is not sent again; one known not to have been done is listed, not retried.
      const earlier = queryOne<{ state: string; error_code: string | null; resolution: string | null; resolved_by: string | null }>(
        'SELECT state, error_code, resolution, resolved_by FROM step_attempts WHERE workflow_id = ? AND step_id = ? ORDER BY attempt DESC LIMIT 1',
        [workflow.workflowId, undoId]);
      if (earlier?.state === 'completed') continue;
      if (earlier?.state === 'running' || earlier?.state === 'uncertain') {
        await this.holdAtUndo(workflow, undoId, comp.stepId, 'how an earlier attempt at it ended is not known');
        return;
      }
      if (earlier) {
        leftInPlace(comp, `${earlier.resolution === 'did_not_happen' ? `did not happen, as found by ${earlier.resolved_by}` : earlier.error_code ?? 'failed in an earlier pass'}`);
        continue;
      }
      let unknown: string | null = null;
      try {
        logStep(comp.stepId, workflow.workflowId, 'compensation_started', {
          action: comp.compensationAction.action,
        });

        // Execute compensation
        if (this.stepExecutor) {
          const compensationStep: PlanStep = {
            stepId: `${comp.stepId}-compensation`,
            planId: workflow.planId,
            sequenceNumber: 0,
            action: comp.compensationAction.action,
            description: `Compensation for ${comp.stepId}`,
            toolAdapter: comp.compensationAction.toolAdapter,
            parameters: {
              ...comp.compensationAction.parameters,
              _originalOutputs: comp.outputs,
            },
            sideEffect: true,
            dependencies: [],
            requiredCapabilities: [],
            idempotencyKey: comp.compensationAction.idempotencyKey,
            estimatedCost: 0,
            estimatedDuration: 30000,
            riskLevel: 'medium',
            approvalRequired: false,
            timeout: comp.compensationAction.timeout ?? 60000,
          };

          // The undo is an attempt like any other write: written down first, closed with how it ended.
          const attemptId = this.openAttempt(compensationStep, context);
          if (!(await this.evidenceBeforeSend(compensationStep, context))) {
            this.closeAttempt(attemptId, 'refused', 'evidence_unavailable');
            throw new Error(`${EVIDENCE_UNAVAILABLE}; the undo was not sent`);
          }
          let result: StepExecutionResult;
          try {
            result = await Promise.race([this.stepExecutor(compensationStep, context), this.timeout(compensationStep.timeout, compensationStep.stepId)]);
          } catch (error) {
            // The undo may have been taken before the error or the timeout.
            this.closeAttempt(attemptId, 'uncertain', 'outcome_uncertain');
            unknown = error instanceof Error ? error.message : 'the undo gave no answer';
            throw error;
          }
          this.closeAttempt(attemptId, result.status === 'completed' ? 'completed'
            : result.errorCode === 'outcome_uncertain' ? 'uncertain' : result.errorCode ? 'refused' : 'failed', result.errorCode);
          if (result.errorCode === 'outcome_uncertain') unknown = result.error ?? 'the undo gave no answer';
          // An undo that was refused or failed did not undo anything, whether or not the executor threw.
          if (result.status !== 'completed') {
            throw new Error(result.error ?? 'the undo did not complete');
          }
        } else {
          // Nothing undid this step: it must not be logged as compensated.
          throw new Error(EXECUTOR_UNAVAILABLE);
        }

        logStep(comp.stepId, workflow.workflowId, 'compensation_completed', {});
      } catch (error) {
        logger.error(
          { error, stepId: comp.stepId, workflowId: workflow.workflowId },
          'Compensation failed'
        );

        logStep(comp.stepId, workflow.workflowId, 'compensation_failed', {
          error: error instanceof Error ? error.message : 'Unknown error',
        });
        // An undo that was sent and has no known end: the undos still to come wait. They undo earlier steps,
        // and a person may need this one settled before they should run.
        if (unknown !== null) {
          await this.holdAtUndo(workflow, undoId, comp.stepId, unknown);
          return;
        }
        leftInPlace(comp, error instanceof Error ? error.message : 'unknown error');

        // An undo known not to have been done does not stop the others, except those of the steps it depends on
      }
    }

    workflow.status = 'failed';
    if (notUndone.length > 0) {
      // The workflow's own record says what is still in place, not only the log.
      workflow.error = [workflow.error, `compensation_incomplete: not undone: ${notUndone.join('; ')}`].filter(Boolean).join(' | ');
    }
    workflow.updatedAt = new Date().toISOString();
    await this.persistWorkflow(workflow);

    logWorkflow(workflow.workflowId, notUndone.length > 0 ? 'compensation_incomplete' : 'compensation_completed', { notUndone: notUndone.length });
  }

  /**
   * Records what a person found out about a write whose outcome was not known, and moves the held
   * workflow on. "It happened": the step counts as completed (with no outputs, since none were seen) and
   * the rest of the plan runs. "It did not happen": the step failed, and the earlier steps are undone as
   * after any failure. The step itself is never sent again by this.
   */
  async resolveUncertainStep(
    workflowId: string,
    plan: PlanManifest,
    resolution: { happened: boolean; resolvedBy: string; note: string },
    options: WorkflowOptions = {}
  ): Promise<WorkflowState> {
    const workflow = await this.getWorkflow(workflowId);
    if (!workflow) {
      throw new Error(`Workflow not found: ${workflowId}`);
    }
    const stepId = workflow.currentStepId;
    // Held at an undo: the step is the one being undone.
    const isUndo = stepId?.endsWith(COMPENSATION_SUFFIX) === true && !plan.steps.some((s) => s.stepId === stepId);
    const step = plan.steps.find((s) => s.stepId === (isUndo ? stepId!.slice(0, -COMPENSATION_SUFFIX.length) : stepId));
    const open = stepId
      ? queryOne<{ attempt_id: string }>(
        "SELECT attempt_id FROM step_attempts WHERE workflow_id = ? AND step_id = ? AND state IN ('running', 'uncertain') ORDER BY attempt LIMIT 1", [workflowId, stepId])
      : undefined;
    // Held with no open attempt: the attempt completed and the workflow did not record it. That it happened is
    // on record already, so "it happened" is the one resolution there is.
    const recordedDone = !open && stepId && !isUndo
      ? queryOne<{ attempt_id: string }>(
        "SELECT attempt_id FROM step_attempts WHERE workflow_id = ? AND step_id = ? AND state = 'completed' AND writes = 1 AND resolution IS NULL LIMIT 1", [workflowId, stepId])
      : undefined;
    if (workflow.status !== 'paused' || !workflow.error?.startsWith('outcome_uncertain:') || plan.planId !== workflow.planId || !step
      || (!open && !(recordedDone && resolution.happened))) {
      throw new Error(NOT_HELD_UNCERTAIN);
    }

    const at = new Date().toISOString();
    // Only an attempt nobody has resolved yet, and still in the state it was found in. Of two people who resolve
    // the same held workflow at the same instant, in two processes, the first is taken; the second is told the
    // workflow is no longer held this way, and nothing of theirs is recorded or run.
    const taken = execute(
      `UPDATE step_attempts SET state = ?, resolution = ?, resolved_by = ?, resolved_at = ?, resolution_note = ?
        WHERE attempt_id = ? AND resolution IS NULL AND state IN (${open ? "'running', 'uncertain'" : "'completed'"})`,
      [resolution.happened ? 'completed' : 'failed', resolution.happened ? 'happened' : 'did_not_happen', resolution.resolvedBy, at, resolution.note, (open ?? recordedDone)!.attempt_id]).changes === 1;
    if (!taken) throw new Error(NOT_HELD_UNCERTAIN);
    await getAuditLedger().record({
      eventType: resolution.happened ? EventType.STEP_COMPLETED : EventType.STEP_FAILED,
      workflowId,
      stepId: isUndo ? stepId! : step.stepId,
      intentId: workflow.intentId,
      planId: workflow.planId,
      actorId: resolution.resolvedBy,
      actorType: ActorType.USER,
      action: 'resolve_uncertain_step',
      inputs: { happened: resolution.happened, note: resolution.note },
      outputs: { resolution: resolution.happened ? 'happened' : 'did_not_happen' },
      success: resolution.happened,
      ...(resolution.happened ? {} : { errorCode: 'did_not_happen' }),
    });

    workflow.updatedAt = at;
    if (isUndo) {
      // The undo is settled either way; what the workflow said before comes back, and the remaining undos run.
      const data = (workflow.checkpointData ?? {}) as { undoHeld?: { previousError: string | null } } & Record<string, unknown>;
      const { undoHeld, ...rest } = data;
      workflow.error = undoHeld?.previousError ?? undefined;
      workflow.checkpointData = rest;
      workflow.status = 'failed';
      await this.persistWorkflow(workflow);
      await this.compensate(workflow, { workflowId, planId: plan.planId, intentId: plan.intentId, variables: new Map(), stepOutputs: new Map() }, options);
      return (await this.getWorkflow(workflowId)) ?? workflow;
    }
    if (resolution.happened) {
      workflow.completedSteps.push(step.stepId);
      if (step.compensationAction) {
        workflow.compensationStack.push({ stepId: step.stepId, compensationAction: step.compensationAction, executedAt: at, outputs: {} });
      }
      workflow.status = 'pending';
      workflow.error = undefined;
      await this.persistWorkflow(workflow);
      return this.startWorkflow(workflowId, plan, options);
    }

    workflow.failedSteps.push(step.stepId);
    workflow.status = 'failed';
    workflow.error = `Step ${step.stepId} did not happen, as found by ${resolution.resolvedBy}`;
    await this.persistWorkflow(workflow);
    await this.compensate(workflow, { workflowId, planId: plan.planId, intentId: plan.intentId, variables: new Map(), stepOutputs: new Map() }, options);
    return (await this.getWorkflow(workflowId)) ?? workflow;
  }

  /**
   * Hold a workflow at an undo whose outcome is not known. It is held like a write with an unknown outcome:
   * on the held list, resolved by a person (resolveUncertainStep), after which the remaining undos run.
   */
  private async holdAtUndo(workflow: WorkflowState, undoId: string, stepId: string, reason: string): Promise<void> {
    const held = (workflow.checkpointData ?? {}) as Record<string, unknown>;
    // What the workflow said before, for when the undos go on.
    if (!('undoHeld' in held)) workflow.checkpointData = { ...held, undoHeld: { previousError: workflow.error ?? null } };
    workflow.status = 'paused';
    workflow.currentStepId = undoId;
    workflow.error = `outcome_uncertain: whether the undo of ${stepId} happened is not known (${reason.replace(/^outcome_uncertain: /, '')}); the undos still to come wait`;
    workflow.updatedAt = new Date().toISOString();
    await this.persistWorkflow(workflow);
    logStep(stepId, workflow.workflowId, 'compensation_outcome_uncertain', { reason });
  }

  /**
   * A write was sent and how it ended is not known. If its operation declares a read that tells whether it
   * happened, that read is run as a step of its own, through the same step executor (and so the same gate).
   * Only a completed read counts: then the write is recorded as having happened and the plan goes on.
   * Anything else, a "no" included, leaves the outcome unknown and the workflow held for a person: a write
   * that is still on its way would look the same as one that never arrived.
   * Not tried while the earlier attempt may still be running in another engine.
   */
  private async reconcileByAsking(step: PlanStep, context: ExecutionContext, unknown: StepExecutionResult): Promise<StepExecutionResult> {
    const verify = verifyStepFor(step);
    if (!verify || !this.stepExecutor) return unknown;
    const open = queryOne<{ attempt_id: string; state: string }>(
      "SELECT attempt_id, state FROM step_attempts WHERE workflow_id = ? AND step_id = ? AND state IN ('running', 'uncertain') ORDER BY attempt LIMIT 1",
      [context.workflowId, step.stepId]);
    if (!open || open.state !== 'uncertain') return unknown;

    const started = Date.now();
    const attemptId = this.openAttempt(verify, context);
    let asked: StepExecutionResult;
    try {
      asked = await Promise.race([this.stepExecutor(verify, context), this.timeout(verify.timeout, verify.stepId)]);
    } catch (error) {
      asked = { stepId: verify.stepId, status: 'failed', outputs: {}, error: error instanceof Error ? error.message : 'the read failed', durationMs: Date.now() - started, costIncurred: 0 };
    }
    this.closeAttempt(attemptId, asked.status === 'completed' ? 'completed' : asked.errorCode ? 'refused' : 'failed', asked.errorCode);
    await this.recordStepExecution(context.workflowId, verify.stepId, asked);
    await this.auditStep(verify, context, asked);

    if (asked.status !== 'completed') {
      const why = asked.errorCode ?? 'it did not confirm the write';
      logger.warn({ stepId: step.stepId, verify: verify.toolAdapter, why }, 'The read that tells whether a write happened did not confirm it; the workflow is held');
      return { ...unknown, error: `${unknown.error}; ${verify.toolAdapter} was asked and did not confirm it (${why})` };
    }
    const at = new Date().toISOString();
    execute(
      "UPDATE step_attempts SET state = 'completed', resolution = 'happened', resolved_by = ?, resolved_at = ?, resolution_note = ? WHERE attempt_id = ?",
      [`verify:${verify.toolAdapter}`, at, `${verify.toolAdapter} confirmed the write`, open.attempt_id]);
    logger.info({ stepId: step.stepId, verify: verify.toolAdapter }, 'A write with an unknown outcome was confirmed by its declared read');
    // The write's own answer was lost; what is known of it is that the read confirmed it.
    return {
      stepId: step.stepId, status: 'completed', outputs: { outcome: 'confirmed_after_unknown', confirmedBy: verify.toolAdapter },
      durationMs: unknown.durationMs + (Date.now() - started), costIncurred: 0,
    };
  }

  /**
   * Approve a workflow or step
   */
  async approveWorkflow(workflowId: string, approverId: string): Promise<void> {
    const workflow = await this.getWorkflow(workflowId);
    if (!workflow) {
      throw new Error(`Workflow not found: ${workflowId}`);
    }

    if (workflow.status !== 'awaiting_approval') {
      throw new Error('Workflow is not awaiting approval');
    }

    // Only the status changes, and only if the workflow still waits: what was read above may be out of date
    // (another process rejected or cancelled it meanwhile), and is not written back.
    if (this.moveStatus(workflowId, ['awaiting_approval'], 'pending') === 0) {
      throw new Error('Workflow is not awaiting approval');
    }

    logWorkflow(workflowId, 'approved', { approverId });
  }

  /**
   * Reject a workflow
   */
  async rejectWorkflow(workflowId: string, approverId: string, reason: string): Promise<void> {
    const workflow = await this.getWorkflow(workflowId);
    if (!workflow) {
      throw new Error(`Workflow not found: ${workflowId}`);
    }

    // Rejecting is for a request that has not run. Whoever calls this (the API, the host CLI), it does not
    // dismiss a workflow held for a write with an unknown outcome, or rewrite one that has run or ended.
    if (workflow.status !== 'awaiting_approval' && workflow.status !== 'pending') {
      throw new Error(`A workflow that is ${workflow.status} cannot be rejected`);
    }

    // As for an approval: a conditional change of the status and the note, not the workflow as read above.
    if (this.moveStatus(workflowId, ['awaiting_approval', 'pending'], 'cancelled', `Rejected by ${approverId}: ${reason}`) === 0) {
      const now = queryOne<{ status: string }>('SELECT status FROM workflows WHERE workflow_id = ?', [workflowId])?.status;
      throw new Error(`A workflow that is ${now ?? 'gone'} cannot be rejected`);
    }

    logWorkflow(workflowId, 'rejected', { approverId, reason });
  }

  /**
   * Cancel a running workflow
   */
  async cancelWorkflow(workflowId: string): Promise<void> {
    const controller = this.runningWorkflows.get(workflowId);
    if (controller) {
      controller.abort();
    }

    // A workflow that has not started, or waits for an approval, is cancelled too: otherwise it could still be
    // approved and run later. A held workflow is not: what holds it is settled or resumed, not dismissed.
    // One that has ended stays as it ended.
    const workflow = await this.getWorkflow(workflowId);
    if (workflow && (workflow.status === 'running' || workflow.status === 'pending' || workflow.status === 'awaiting_approval')) {
      this.markCancelled(workflow);
      // Only the status and the note, and only if the workflow is still one that can be cancelled: one that
      // completed, failed or came to be held since it was read above stays as it is, with all it recorded.
      if (this.moveStatus(workflowId, ['running', 'pending', 'awaiting_approval'], 'cancelled', workflow.error) === 1) {
        logWorkflow(workflowId, 'cancelled', {});
      }
    }
  }

  /**
   * Changes a workflow's status if it is one of `from`, in one statement, and with it the note if one is given.
   * Nothing else in the row is touched. Returns how many rows changed: 0 when the workflow has moved on.
   */
  private moveStatus(workflowId: string, from: WorkflowState['status'][], to: WorkflowState['status'], note?: string): number {
    return execute(
      `UPDATE workflows SET status = ?, error = COALESCE(?, error), updated_at = ? WHERE workflow_id = ? AND status IN (${from.map(() => '?').join(', ')})`,
      [to, note ?? null, new Date().toISOString(), workflowId, ...from]).changes;
  }

  /**
   * A cancel given to another engine on the same database (the host's command line, another instance of the
   * API) only changes the stored status: that engine does not hold this run. The engine that does looks at
   * the stored status here, and treats `cancelled` there as its own cancel.
   */
  private noteCancelFromElsewhere(workflowId: string): void {
    const controller = this.runningWorkflows.get(workflowId);
    if (!controller || controller.signal.aborted) return;
    const stored = queryOne<{ status: string }>('SELECT status FROM workflows WHERE workflow_id = ?', [workflowId]);
    if (stored?.status === 'cancelled') controller.abort();
  }

  /** Cancelled: nothing further is sent. Nothing is undone, so the workflow says which steps stay done. */
  private markCancelled(workflow: WorkflowState): void {
    workflow.status = 'cancelled';
    workflow.updatedAt = new Date().toISOString();
    if (workflow.completedSteps.length > 0) {
      workflow.error = `cancelled: ${workflow.completedSteps.length} step(s) already done were left in place, not undone: ${workflow.completedSteps.join(', ')}`;
    }
  }

  /**
   * Pause a running workflow
   */
  async pauseWorkflow(workflowId: string): Promise<void> {
    const workflow = await this.getWorkflow(workflowId);
    if (!workflow) {
      throw new Error(`Workflow not found: ${workflowId}`);
    }

    if (workflow.status !== 'running') {
      throw new Error('Can only pause running workflows');
    }

    workflow.status = 'paused';
    workflow.updatedAt = new Date().toISOString();
    await this.persistWorkflow(workflow);

    logWorkflow(workflowId, 'paused', {});
  }

  /**
   * Resume a paused workflow
   */
  async resumeWorkflow(
    workflowId: string,
    plan: PlanManifest,
    options: WorkflowOptions = {}
  ): Promise<WorkflowState> {
    const workflow = await this.getWorkflow(workflowId);
    if (!workflow) {
      throw new Error(`Workflow not found: ${workflowId}`);
    }

    if (workflow.status !== 'paused' && workflow.status !== 'pending') {
      throw new Error('Can only resume paused or pending workflows');
    }

    return this.startWorkflow(workflowId, plan, options);
  }

  /**
   * Save checkpoint
   */
  private async checkpoint(
    workflow: WorkflowState,
    context: ExecutionContext
  ): Promise<void> {
    const checkpointData = {
      stepOutputs: Object.fromEntries(context.stepOutputs),
      variables: Object.fromEntries(context.variables),
      timestamp: new Date().toISOString(),
    };

    workflow.checkpointData = checkpointData;
    workflow.updatedAt = new Date().toISOString();

    await this.persistWorkflow(workflow);
  }

  /**
   * Recover interrupted workflows on startup
   */
  private async recoverInterruptedWorkflows(): Promise<void> {
    const now = new Date().toISOString();
    const interrupted = queryAll<{ workflow_id: string }>(
      "SELECT workflow_id FROM workflows WHERE status = 'running'"
    );

    let maybeAlive = 0;
    for (const row of interrupted) {
      // This engine's own work is not interrupted work. Nor is another engine's that showed it was alive lately:
      // that one is looked at again once its last sign of life is old enough.
      if (this.runningWorkflows.has(row.workflow_id)) continue;
      if (this.aliveElsewhere(row.workflow_id)) { maybeAlive += 1; continue; }
      // From here the run is this engine's to end or hold. Should its engine only have stalled, it finds the
      // token changed at its next write and stops.
      this.raiseRunToken(row.workflow_id);
      // What was in flight when the engine stopped. A write that was being sent may have been acted on:
      // the workflow is held at that step, as for any write with an unknown outcome, and not called failed.
      const inFlight = queryAll<{ attempt_id: string; step_id: string; attempt: number; writes: number }>(
        "SELECT attempt_id, step_id, attempt, writes FROM step_attempts WHERE workflow_id = ? AND state = 'running' ORDER BY started_at",
        [row.workflow_id]);
      for (const a of inFlight) {
        execute('UPDATE step_attempts SET state = ?, error_code = ?, ended_at = ? WHERE attempt_id = ?',
          [a.writes ? 'uncertain' : 'failed', a.writes ? 'outcome_uncertain' : 'interrupted', now, a.attempt_id]);
      }
      const write = inFlight.find((a) => a.writes === 1);
      // Or a write whose answer arrived and was written down, and the engine stopped before the workflow recorded it.
      const unrecorded = write ? undefined : this.completedButUnrecorded(row.workflow_id);
      const heldAt = write ?? unrecorded;
      if (heldAt) {
        const reason = write
          ? `the engine stopped while attempt ${write.attempt} at this step was being sent; the step writes, so it was not sent again`
          : `attempt ${unrecorded!.attempt} at this step completed and the engine stopped before the workflow recorded it`;
        logger.warn({ workflowId: row.workflow_id, stepId: heldAt.step_id }, 'Found a workflow interrupted at a write; holding it');
        execute(
          "UPDATE workflows SET status = 'paused', current_step_id = ?, error = ?, updated_at = ? WHERE workflow_id = ?",
          [heldAt.step_id, `outcome_uncertain: ${reason}`, now, row.workflow_id]);
        continue;
      }

      logger.warn(
        { workflowId: row.workflow_id },
        'Found interrupted workflow, marking as failed'
      );

      execute(
        "UPDATE workflows SET status = 'failed', error = 'Interrupted by system restart', updated_at = ? WHERE workflow_id = ?",
        [now, row.workflow_id]
      );
    }

    // An undo that was being sent when the engine stopped: whether it happened is not known. The workflow is
    // held at that undo, as when an undo's answer is lost.
    const undos = queryAll<{ attempt_id: string; workflow_id: string; step_id: string }>(
      "SELECT a.attempt_id, a.workflow_id, a.step_id FROM step_attempts a JOIN workflows w ON w.workflow_id = a.workflow_id WHERE a.state = 'running' AND w.status <> 'running'");
    for (const a of undos) {
      if (this.beats.has(a.attempt_id)) continue;
      if (this.aliveElsewhere(a.workflow_id)) { maybeAlive += 1; continue; }
      this.raiseRunToken(a.workflow_id);
      execute("UPDATE step_attempts SET state = 'uncertain', error_code = 'outcome_uncertain', ended_at = ? WHERE attempt_id = ?", [now, a.attempt_id]);
      logger.warn({ workflowId: a.workflow_id, stepId: a.step_id }, 'Found a step interrupted outside a running workflow; its outcome is not known');
      const workflow = await this.getWorkflow(a.workflow_id);
      if (workflow && a.step_id.endsWith(COMPENSATION_SUFFIX)) {
        await this.holdAtUndo(workflow, a.step_id, a.step_id.slice(0, -COMPENSATION_SUFFIX.length), 'the engine stopped while it was being sent');
      }
    }
    // Undoing, with nothing in flight: the engine stopped between two undos. The rest were not sent.
    for (const row of queryAll<{ workflow_id: string }>("SELECT workflow_id FROM workflows WHERE status = 'compensating'")) {
      if (this.runningWorkflows.has(row.workflow_id) || this.compensating.has(row.workflow_id)) continue;
      if (this.aliveElsewhere(row.workflow_id)) { maybeAlive += 1; continue; }
      this.raiseRunToken(row.workflow_id);
      execute(
        "UPDATE workflows SET status = 'failed', error = COALESCE(error || ' | ', '') || ?, updated_at = ? WHERE workflow_id = ?",
        ['compensation_incomplete: the engine stopped while undoing; undos with no completed attempt on record were not sent', now, row.workflow_id]);
    }

    if (this.recoveryTimer) { clearTimeout(this.recoveryTimer); this.recoveryTimer = null; }
    if (maybeAlive > 0) {
      this.recoveryTimer = setTimeout(() => {
        this.recoveryTimer = null;
        this.recoverInterruptedWorkflows().catch((error) => logger.error({ error }, 'Looking again at workflows that may have been interrupted failed'));
      }, this.staleMs);
      this.recoveryTimer.unref();
    }
  }

  /** Whether another engine has worked on this workflow recently enough to count as alive. */
  private aliveElsewhere(workflowId: string): boolean {
    const cutoff = new Date(Date.now() - this.staleMs).toISOString();
    // A run that was claimed a moment ago and has not opened its first attempt yet has no attempt to show.
    // Its own row, written when it was claimed, is the sign of life then.
    if (queryOne(
      `SELECT 1 AS one FROM workflows w WHERE w.workflow_id = ? AND w.status = 'running' AND w.updated_at > ?
          AND NOT EXISTS (SELECT 1 FROM step_attempts a WHERE a.workflow_id = w.workflow_id)`, [workflowId, cutoff]) !== undefined) return true;
    return queryOne(
      `SELECT 1 AS one FROM step_attempts WHERE workflow_id = ? AND owner IS NOT NULL AND owner <> ?
         AND MAX(COALESCE(heartbeat_at, ''), COALESCE(ended_at, '')) > ? LIMIT 1`, [workflowId, this.engineId, cutoff]) !== undefined;
  }

  /** Whether the open attempt at this step belongs to an engine that has not said it is alive for too long. */
  private abandoned(workflowId: string, stepId: string): boolean {
    const cutoff = new Date(Date.now() - this.staleMs).toISOString();
    return queryOne(
      "SELECT 1 AS one FROM step_attempts WHERE workflow_id = ? AND step_id = ? AND state = 'running' AND owner IS NOT NULL AND owner <> ? AND heartbeat_at <= ? LIMIT 1",
      [workflowId, stepId, this.engineId, cutoff]) !== undefined;
  }

  /** A writing step of this workflow with a completed attempt that the workflow does not list as completed. */
  private completedButUnrecorded(workflowId: string): { step_id: string; attempt: number } | undefined {
    const row = queryOne<{ completed_steps: string }>('SELECT completed_steps FROM workflows WHERE workflow_id = ?', [workflowId]);
    let recorded: string[] = [];
    try { recorded = JSON.parse(row?.completed_steps ?? '[]') as string[]; } catch { /* treated as none recorded */ }
    return queryAll<{ step_id: string; attempt: number }>(
      "SELECT step_id, attempt FROM step_attempts WHERE workflow_id = ? AND state = 'completed' AND writes = 1 ORDER BY started_at", [workflowId],
    ).find((a) => !recorded.includes(a.step_id) && !a.step_id.endsWith('-compensation'));
  }

  /**
   * Topological sort of steps
   */
  /** Every step `step` depends on, directly or through other steps. */
  private allDependencies(step: PlanStep, steps: PlanStep[]): string[] {
    const byId = new Map(steps.map((s) => [s.stepId, s]));
    const found = new Set<string>();
    const walk = (ids: string[]): void => {
      for (const id of ids) {
        if (found.has(id)) continue;
        found.add(id);
        walk(byId.get(id)?.dependencies ?? []);
      }
    };
    walk(step.dependencies);
    return [...found];
  }

  private topologicalSort(steps: PlanStep[]): PlanStep[] {
    const result: PlanStep[] = [];
    const visited = new Set<string>();
    const stepMap = new Map(steps.map((s) => [s.stepId, s]));

    const visit = (step: PlanStep) => {
      if (visited.has(step.stepId)) return;
      visited.add(step.stepId);

      for (const depId of step.dependencies) {
        const depStep = stepMap.get(depId);
        if (depStep) visit(depStep);
      }

      result.push(step);
    };

    for (const step of steps) {
      visit(step);
    }

    return result;
  }

  /**
   * Get workflow by ID
   */
  async getWorkflow(workflowId: string): Promise<WorkflowState | null> {
    const row = queryOne<{
      workflow_id: string;
      intent_id: string;
      plan_id: string;
      plan_version: number;
      status: string;
      current_step_id: string | null;
      completed_steps: string;
      failed_steps: string;
      compensation_stack: string;
      checkpoint_data: string | null;
      error: string | null;
      started_at: string | null;
      updated_at: string;
      completed_at: string | null;
    }>('SELECT * FROM workflows WHERE workflow_id = ?', [workflowId]);

    if (!row) return null;

    return {
      workflowId: row.workflow_id,
      intentId: row.intent_id,
      planId: row.plan_id,
      planVersion: row.plan_version,
      status: row.status as WorkflowStatus,
      currentStepId: row.current_step_id ?? undefined,
      completedSteps: JSON.parse(row.completed_steps),
      failedSteps: JSON.parse(row.failed_steps),
      compensationStack: JSON.parse(row.compensation_stack),
      checkpointData: row.checkpoint_data ? JSON.parse(row.checkpoint_data) : undefined,
      approvalRequired: false,
      error: row.error ?? undefined,
      startedAt: row.started_at ?? undefined,
      updatedAt: row.updated_at,
      completedAt: row.completed_at ?? undefined,
    };
  }

  /**
   * Persist workflow to database
   */
  private async persistWorkflow(workflow: WorkflowState): Promise<void> {
    // The stored status is read and the state written under one write lock. A run that is about to write
    // `running` over a `cancelled` it has not seen (a cancel given to another engine) takes the cancel instead.
    transaction(() => {
      // A run that another engine took over while this one stalled writes nothing.
      this.assertRunHeld(workflow.workflowId);
      const controller = this.runningWorkflows.get(workflow.workflowId);
      // Only a cancel this run has not seen yet: one it has seen is already being acted on by the step loop.
      if (workflow.status === 'running' && controller && !controller.signal.aborted) {
        const stored = queryOne<{ status: string }>('SELECT status FROM workflows WHERE workflow_id = ?', [workflow.workflowId]);
        if (stored?.status === 'cancelled') {
          controller.abort();
          this.markCancelled(workflow);
        }
      }
      execute(
        `INSERT OR REPLACE INTO workflows
         (workflow_id, intent_id, plan_id, plan_version, status, current_step_id,
          completed_steps, failed_steps, compensation_stack, checkpoint_data,
          error, started_at, updated_at, completed_at, tenant_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT tenant_id FROM intents WHERE intent_id = ?))`,
        [
          workflow.workflowId,
          workflow.intentId,
          workflow.planId,
          workflow.planVersion,
          workflow.status,
          workflow.currentStepId ?? null,
          JSON.stringify(workflow.completedSteps),
          JSON.stringify(workflow.failedSteps),
          JSON.stringify(workflow.compensationStack),
          workflow.checkpointData ? JSON.stringify(workflow.checkpointData) : null,
          workflow.error ?? null,
          workflow.startedAt ?? null,
          workflow.updatedAt,
          workflow.completedAt ?? null,
          workflow.intentId,
        ]
      );
    });
  }

  /**
   * Record step execution
   */
  /**
   * Audit one step: the inputs hash covers the redacted parameters and the
   * DLP findings, never raw values (F15).
   */
  /**
   * The signed audit record that a write is about to be handed to the executor. False when it could not be
   * written: the write is then not handed over. It does not say the write was sent: the step gate may still
   * refuse it, and the step's next event says how it ended. No parameter values, only the idempotency key.
   */
  private async evidenceBeforeSend(step: PlanStep, context: ExecutionContext): Promise<boolean> {
    try {
      await getAuditLedger().record({
        eventType: EventType.STEP_STARTED, workflowId: context.workflowId, planId: context.planId, intentId: context.intentId, stepId: step.stepId,
        actorId: 'aegis-executor', actorType: ActorType.SYSTEM, action: step.action, targetResource: step.toolAdapter,
        inputs: { idempotencyKey: step.idempotencyKey ?? null }, success: true, riskLevel: step.riskLevel,
      });
      return true;
    } catch (error) {
      getMetricsRegistry().inc('aegis_audit_record_failures_total', 1);
      logger.error({ error, stepId: step.stepId }, 'The audit record before a write could not be written; the write is not sent');
      return false;
    }
  }

  /** Whether the audit record was written. */
  private async auditStep(
    step: PlanStep,
    context: ExecutionContext,
    result: StepExecutionResult
  ): Promise<boolean> {
    const completed = result.status === 'completed';
    try {
      await getAuditLedger().record({
        // A step held for an approval did not fail: nothing ran. It is recorded as the request for one.
        eventType: completed ? EventType.STEP_COMPLETED : result.errorCode === 'approval_required' ? EventType.APPROVAL_REQUESTED : EventType.STEP_FAILED,
        workflowId: context.workflowId,
        planId: context.planId,
        intentId: context.intentId,
        stepId: step.stepId,
        actorId: 'aegis-executor',
        actorType: ActorType.SYSTEM,
        action: step.action,
        targetResource: step.toolAdapter,
        inputs: { parameters: result.inputs ?? {}, dlpFindings: result.dlpFindings ?? [] },
        outputs: result.outputs,
        success: completed,
        errorCode: result.errorCode,
        errorMessage: result.error,
        // The decision made on this step just before it ran or was refused.
        policyDecision: result.policyDecision
          ? `${result.policyDecision.policyId ?? 'none'}${result.policyDecision.policyRevision ? `@${result.policyDecision.policyRevision}` : ''}/${result.policyDecision.ruleId}/${result.policyDecision.outcome}${result.policyDecision.obligations?.length ? `+${result.policyDecision.obligations.join(',')}` : ''}`
          : undefined,
        riskLevel: step.riskLevel,
        costIncurred: result.costIncurred,
        durationMs: result.durationMs,
      });
      return true;
    } catch (error) {
      getMetricsRegistry().inc('aegis_audit_record_failures_total', 1);
      logger.error({ error, stepId: step.stepId }, 'Failed to audit step execution');
      return false;
    }
  }

  private async recordStepExecution(
    workflowId: string,
    stepId: string,
    result: StepExecutionResult
  ): Promise<void> {
    const now = new Date().toISOString();
    execute(
      `INSERT INTO step_executions
       (execution_id, workflow_id, step_id, status, inputs, outputs, error,
        started_at, completed_at, duration_ms, cost_incurred)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        generateId(),
        workflowId,
        stepId,
        result.status,
        // Redacted by input DLP (F15); never the raw parameters unless DLP is off.
        JSON.stringify({ parameters: result.inputs ?? {}, dlpFindings: result.dlpFindings ?? [] }),
        JSON.stringify(result.outputs),
        result.error ?? null,
        now,
        now,
        result.durationMs,
        result.costIncurred,
      ]
    );
  }

  /**
   * Create a timeout promise
   */
  private timeout(ms: number, stepId: string): Promise<never> {
    return new Promise((_, reject) => {
      setTimeout(() => reject(new Error(`Step ${stepId} timed out after ${ms}ms`)), ms);
    });
  }

  /**
   * Sleep helper
   */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

// =============================================================================
// Singleton Instance
// =============================================================================

let engine: WorkflowEngineAdapter | null = null;

export function getWorkflowEngine(): WorkflowEngineAdapter {
  if (!engine) {
    const config = getConfig();
    engine = config.temporalEnabled ? new TemporalWorkflowEngine() : new WorkflowEngine();
  }
  return engine;
}

export async function initializeWorkflowEngine(): Promise<WorkflowEngineAdapter> {
  const e = getWorkflowEngine();
  await e.initialize();
  return e;
}

/** The error a step carries when there is nothing to run it with. */
export const EXECUTOR_UNAVAILABLE = 'executor_unavailable: no step executor is configured; nothing was run';

