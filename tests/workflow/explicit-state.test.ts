/**
 * Enterprise M4: "Explicit states must distinguish pending review, denied,
 * running, uncertain, ... Map these onto existing enums compatibly."
 * One state worked out from a native workflow's stored status, its note and
 * its attempts.
 */
import { describe, expect, it } from 'vitest';
import { EXPLICIT_STATES, explicitStateOf } from '../../src/workflow/explicit-state.js';

const undo = (state: string, resolution: string | null = null) => ({ stepId: 'stp_1-compensation', state, resolution });
const step = (state: string, resolution: string | null = null) => ({ stepId: 'stp_1', state, resolution });

describe('explicitStateOf', () => {
  it.each([
    ['pending', undefined, [], 'pending'],
    ['awaiting_approval', undefined, [], 'pending_review'],
    ['running', undefined, [step('running')], 'running'],
    ['completed', undefined, [step('completed')], 'completed'],
    ['compensating', 'http_status_422: refused', [step('completed')], 'recovering'],
    ['cancelled', 'cancelled: 1 step(s) already done were left in place, not undone: stp_1', [step('completed')], 'canceled'],
    // Held, and why.
    ['paused', 'outcome_uncertain: the answer was lost; the step writes, so it was not sent again', [step('uncertain')], 'uncertain'],
    ['paused', 'outcome_uncertain: whether the undo of stp_1 happened is not known', [undo('uncertain')], 'uncertain'],
    ['paused', 'evidence_not_recorded: step stp_1 completed and its audit record could not be written', [step('completed')], 'manual_review'],
    ['paused', undefined, [], 'paused'],
    ['paused', 'Paused by operator', [], 'paused'],
    // Failed, and what became of the steps already done.
    ['cancelled', 'Rejected by approver-1: not now', [], 'denied'],
    ['failed', 'http_status_422: refused', [step('failed')], 'failed'],
    ['failed', 'http_status_422: refused', [step('completed'), undo('completed')], 'recovered'],
    ['failed', 'http_status_422: refused | compensation_incomplete: not undone: stp_2 (refused)', [undo('completed')], 'partially_recovered'],
    ['failed', 'http_status_422: refused | compensation_incomplete: not undone: stp_1 (refused)', [undo('failed')], 'failed'],
    // A person's finding counts as the undo's end.
    ['failed', 'http_status_422: refused', [undo('uncertain', 'happened')], 'recovered'],
    ['failed', 'http_status_422: refused | compensation_incomplete: not undone: stp_1', [undo('uncertain', 'did_not_happen')], 'failed'],
  ] as const)('%s with note %j gives %s', (status, error, attempts, expected) => {
    expect(explicitStateOf({ status, error }, attempts)).toBe(expected);
  });

  it('a note that only mentions a marker further on is not taken for it, and an unknown status is not called a success', () => {
    expect(explicitStateOf({ status: 'paused', error: 'Paused by operator: see outcome_uncertain: in the log' }, [])).toBe('paused');
    expect(explicitStateOf({ status: 'cancelled', error: 'cancelled: 1 step(s) were left in place after it was Rejected by someone' }, [])).toBe('canceled');
    // A step's own failure that begins with the same words is a failure, not a rejection.
    expect(explicitStateOf({ status: 'failed', error: 'Rejected by the service' }, [])).toBe('failed');
    expect(explicitStateOf({ status: 'something_new', error: null }, [])).toBe('failed');
  });

  it('never gives a state outside its list', () => {
    for (const status of ['pending', 'running', 'paused', 'awaiting_approval', 'completed', 'failed', 'compensating', 'cancelled']) {
      expect(EXPLICIT_STATES).toContain(explicitStateOf({ status }, []));
    }
  });
});
