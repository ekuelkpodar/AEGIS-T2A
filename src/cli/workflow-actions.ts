/**
 * What `aegis workflow approve|reject|cancel` does.
 *
 * The local command line has no signed-in identity: whoever can run it on
 * the host can use it. So it records no approval, and every change it makes
 * to a workflow is written to the audit ledger under the fixed actor
 * `cli-user` with an action name ending `_cli`, which says "someone at the
 * host's command line", not who. An authenticated person acts through the
 * API instead.
 */
import type { AuditLedger } from '../audit/index.js';
import { ActorType, EventType } from '../core/types.js';
import { explicitStateOf } from '../workflow/explicit-state.js';
import { attemptsOfWorkflow } from '../workflow/held.js';
import type { WorkflowEngine } from '../workflow/index.js';

export const CLI_ACTOR = 'cli-user';

type Engine = Pick<WorkflowEngine, 'getWorkflow' | 'approveWorkflow' | 'rejectWorkflow' | 'cancelWorkflow'>;
type Ledger = Pick<AuditLedger, 'record'>;

/** One line for the person at the terminal, and whether anything changed. */
export interface CliOutcome { changed: boolean; lines: string[] }

async function statusOf(engine: Engine, workflowId: string): Promise<string> {
  const workflow = await engine.getWorkflow(workflowId);
  if (!workflow) throw new Error(`Workflow not found: ${workflowId}`);
  return workflow.status;
}

/** What `aegis workflow status` prints: the workflow as stored, and the one explicit state the API gives for it. */
export async function cliStatus(engine: Engine, workflowId: string): Promise<Record<string, unknown>> {
  const workflow = await engine.getWorkflow(workflowId);
  if (!workflow) throw new Error(`Workflow not found: ${workflowId}`);
  return { ...workflow, explicitState: explicitStateOf(workflow, attemptsOfWorkflow(workflowId)) };
}

/** Releases a workflow from waiting. It is not an approval and none is recorded. */
export async function cliReleaseFromWaiting(engine: Engine, ledger: Ledger, workflowId: string): Promise<CliOutcome> {
  const before = await statusOf(engine, workflowId);
  await engine.approveWorkflow(workflowId, CLI_ACTOR);
  await ledger.record({
    eventType: EventType.WORKFLOW_RESUMED, workflowId, actorId: CLI_ACTOR, actorType: ActorType.USER, action: 'release_from_waiting_cli',
    inputs: { status: before, approvalRecorded: false }, success: true,
  });
  return {
    changed: true,
    lines: [
      'Workflow released from waiting. No approval was recorded: this command has no signed-in identity.',
      'Steps that need an approval run only after an approver other than the requester approves through the API (POST /api/v1/workflows/<id>/approve).',
    ],
  };
}

export async function cliReject(engine: Engine, ledger: Ledger, workflowId: string, reason: string): Promise<CliOutcome> {
  const before = await statusOf(engine, workflowId);
  await engine.rejectWorkflow(workflowId, CLI_ACTOR, reason);
  await ledger.record({
    eventType: EventType.APPROVAL_DENIED, workflowId, actorId: CLI_ACTOR, actorType: ActorType.USER, action: 'reject_workflow_cli',
    inputs: { status: before, rationale: reason }, success: true,
  });
  return { changed: true, lines: ['Workflow rejected'] };
}

export async function cliCancel(engine: Engine, ledger: Ledger, workflowId: string): Promise<CliOutcome> {
  const before = await statusOf(engine, workflowId);
  await engine.cancelWorkflow(workflowId);
  const after = await statusOf(engine, workflowId);
  // The engine leaves a workflow that has ended, or is held, as it is. Say so, and record only a change.
  if (after !== 'cancelled' || before === 'cancelled') {
    return { changed: false, lines: [`Nothing was changed: the workflow is ${after}${before === 'paused' ? ' (a held workflow is resolved or resumed, not cancelled)' : ''}`] };
  }
  await ledger.record({
    eventType: EventType.WORKFLOW_CANCELLED, workflowId, actorId: CLI_ACTOR, actorType: ActorType.USER, action: 'cancel_workflow_cli',
    inputs: { status: before }, success: true,
  });
  return { changed: true, lines: ['Workflow cancelled'] };
}
