/**
 * One explicit state for a native workflow, worked out from what is already
 * stored: its status, the note the engine left on it, and its attempts.
 * Nothing is stored for it and no existing status changes meaning.
 *
 * The stored status alone does not tell a workflow held because a write's
 * outcome is unknown from one a person paused, nor a failure that was undone
 * from one that was not. This does.
 */
import { EVIDENCE_NOT_RECORDED } from './index.js';

export const EXPLICIT_STATES = [
  'pending', // created, not started
  'pending_review', // waiting for an approval
  'running',
  'paused', // paused by a person or the engine for a reason other than the two below
  'uncertain', // a write or an undo was sent and whether it happened is not known; held
  'manual_review', // a write completed and its audit record could not be written; held until a person resumes
  'recovering', // undoing the steps already done
  'recovered', // failed, and every undo that was due reported that it completed
  'partially_recovered', // failed, some undos completed and at least one step is still in place
  'failed', // failed, and nothing was undone (there was nothing to undo, or no undo completed)
  'denied', // an approver rejected it
  'canceled',
  'completed',
] as const;
export type ExplicitState = (typeof EXPLICIT_STATES)[number];

const UNDO_SUFFIX = '-compensation';

export function explicitStateOf(
  workflow: { status: string; error?: string | null | undefined },
  attempts: ReadonlyArray<{ stepId: string; state: string; resolution: string | null }>,
): ExplicitState {
  const note = workflow.error ?? '';
  switch (workflow.status) {
    case 'pending': return 'pending';
    case 'awaiting_approval': return 'pending_review';
    case 'running': return 'running';
    case 'compensating': return 'recovering';
    // A rejection is stored as cancelled, with the approver's name in the note.
    case 'cancelled': return note.startsWith('Rejected by ') ? 'denied' : 'canceled';
    case 'completed': return 'completed';
    case 'paused':
      if (note.startsWith('outcome_uncertain:')) return 'uncertain';
      if (note.startsWith(`${EVIDENCE_NOT_RECORDED}:`)) return 'manual_review';
      return 'paused';
    case 'failed': {
      // An undo counts as done when it reported so, or when a person found that it happened.
      const undone = attempts.some((a) => a.stepId.endsWith(UNDO_SUFFIX) && (a.state === 'completed' || a.resolution === 'happened'));
      const leftInPlace = note.includes('compensation_incomplete:');
      if (undone) return leftInPlace ? 'partially_recovered' : 'recovered';
      return 'failed';
    }
    default: return 'failed';
  }
}
