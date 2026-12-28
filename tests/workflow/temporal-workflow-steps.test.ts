/**
 * Enterprise M4: how the Temporal workflow function runs steps, retried or not.
 *
 * NOT run against a Temporal service: none can be started here. The workflow function is called
 * directly with `@temporalio/workflow` replaced by stand-ins, so this pins the function's own logic
 * and the retry settings it asks Temporal for. It is not evidence of what a Temporal server does.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanManifest, PlanStep } from '../../src/core/types.js';

type Result = { status: string; outputs: Record<string, unknown>; durationMs: number; costIncurred: number; error?: string; errorCode?: string };
const state = vi.hoisted(() => ({
  proxies: [] as { retry: { maximumAttempts?: number } | undefined; calls: string[] }[],
  run: (async () => ({ status: 'completed', outputs: {}, durationMs: 1, costIncurred: 0 })) as (action: string, kind: string) => Promise<unknown>,
}));

vi.mock('@temporalio/workflow', () => ({
  condition: async () => undefined,
  defineQuery: (name: string) => name,
  defineSignal: (name: string) => name,
  setHandler: () => undefined,
  sleep: async () => undefined,
  workflowInfo: () => ({ workflowId: 'wf-test' }),
  proxyActivities: (options: { retry?: { maximumAttempts?: number } }) => {
    const proxy = { retry: options.retry, calls: [] as string[] };
    state.proxies.push(proxy);
    const call = (kind: string) => async (request: { step: PlanStep }) => { proxy.calls.push(`${kind}:${request.step.action}`); return state.run(request.step.action, kind); };
    return { executePlanStep: call('run'), compensateStep: call('undo'), fetchPlanPayload: async () => null };
  },
}));

const { planWorkflow } = await import('../../src/workflow/temporal/workflows.js');

const step = (action: string, over: Partial<PlanStep> = {}): PlanStep => ({
  stepId: `step-${action}`, planId: 'plan-1', sequenceNumber: 0, action, description: action, toolAdapter: 'http', parameters: {}, sideEffect: true,
  dependencies: [], requiredCapabilities: [], idempotencyKey: `idem-${action}`, estimatedCost: 0, estimatedDuration: 1, riskLevel: 'low', approvalRequired: false, timeout: 1000,
  ...over,
});
const plan = (...steps: PlanStep[]): PlanManifest => ({
  planId: 'plan-1', intentId: 'int-1', version: 1, createdAt: 'now', updatedAt: 'now', steps, totalEstimatedCost: 0, totalEstimatedDuration: 1,
  riskLevel: 'low', approvalRequired: false, checksum: 'c',
});
const ok: Result = { status: 'completed', outputs: {}, durationMs: 1, costIncurred: 0 };
const calls = () => state.proxies.flatMap((p) => p.calls.map((c) => `${c}@${p.retry?.maximumAttempts ?? 'default'}`));

beforeEach(() => {
  for (const p of state.proxies) p.calls.length = 0;
  state.run = async () => ok;
});

const reserve = () => step('reserve', { compensationAction: { action: 'release', toolAdapter: 'http', parameters: {}, idempotencyKey: 'undo-reserve' } });

describe('the Temporal workflow function (stand-ins for Temporal; not run against a server)', () => {
  it('a step that writes is scheduled for one attempt; one that reads keeps the five-attempt retry', async () => {
    const done = await planWorkflow({ plan: plan(step('look', { sideEffect: false }), step('charge')) });
    expect(done.status).toBe('completed');
    expect(calls()).toEqual(['run:charge@1', 'run:look@5']); // until this change: 'run:charge@5'
  });

  it('a write reported as an unknown outcome ends the workflow with nothing undone and nothing more run', async () => {
    state.run = async (action) => (action === 'charge'
      ? { status: 'failed', outputs: {}, durationMs: 1, costIncurred: 0, error: 'outcome_uncertain: lost', errorCode: 'outcome_uncertain' }
      : ok);
    const done = await planWorkflow({ plan: plan(reserve(), step('charge'), step('notify')) });
    expect(calls()).toEqual(['run:reserve@1', 'run:charge@1']); // until this change the engine went on to 'undo:release'
    expect(done).toMatchObject({ status: 'failed', completedSteps: ['step-reserve'], failedSteps: ['step-charge'] });
    expect(done.error).toMatch(/^outcome_uncertain: lost \| nothing was undone/);
  });

  it('a write whose one attempt gives no result is treated the same way', async () => {
    state.run = async (action) => { if (action === 'charge') throw new Error('activity StartToClose timeout'); return ok; };
    const done = await planWorkflow({ plan: plan(reserve(), step('charge')) });
    expect(calls()).toEqual(['run:reserve@1', 'run:charge@1']);
    expect(done.status).toBe('failed');
    expect(done.error).toMatch(/^outcome_uncertain: activity StartToClose timeout; the step writes, so it was not run again/);
  });

  it('an undo that is refused, fails, or gives no result is written on the workflow as not undone', async () => {
    const failCharge = (undo: () => Promise<unknown>) => async (action: string) => (action === 'charge'
      ? { status: 'failed', outputs: {}, durationMs: 1, costIncurred: 0, error: 'http_status_422' } : action === 'release' ? undo() : ok);
    state.run = failCharge(async () => ({ status: 'failed', outputs: {}, durationMs: 1, costIncurred: 0, error: 'policy_denied: undo refused', errorCode: 'policy_denied' }));
    const refused = await planWorkflow({ plan: plan(reserve(), step('charge')) });
    expect(refused.status).toBe('failed');
    // Until this change the error was just 'http_status_422'.
    expect(refused.error).toBe('http_status_422 | compensation_incomplete: not undone: step-reserve (policy_denied: undo refused)');

    state.run = failCharge(async () => { throw new Error('activity retries used up'); });
    const lost = await planWorkflow({ plan: plan(reserve(), step('charge')) });
    expect(lost.error).toBe('http_status_422 | compensation_incomplete: not undone: step-reserve (activity retries used up)');

    state.run = failCharge(async () => ok);
    expect((await planWorkflow({ plan: plan(reserve(), step('charge')) })).error).toBe('http_status_422');
  });

  it('a write that failed with a known answer is undone as before', async () => {
    state.run = async (action) => (action === 'charge' ? { status: 'failed', outputs: {}, durationMs: 1, costIncurred: 0, error: 'http_status_422' } : ok);
    const done = await planWorkflow({ plan: plan(reserve(), step('charge')) });
    expect(done.status).toBe('failed');
    expect(calls()).toEqual(['run:reserve@1', 'run:charge@1', 'undo:release@5']);
  });
});
