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

describe('the Temporal workflow function (stand-ins for Temporal; not run against a server)', () => {
  it('TODAY: a step that writes is scheduled with the same five-attempt retry as one that reads', async () => {
    const done = await planWorkflow({ plan: plan(step('look', { sideEffect: false }), step('charge')) });
    expect(done.status).toBe('completed');
    expect(calls()).toEqual(['run:look@5', 'run:charge@5']);
  });

  it('TODAY: a write reported as an unknown outcome fails the workflow and the earlier step is undone', async () => {
    state.run = async (action) => (action === 'charge'
      ? { status: 'failed', outputs: {}, durationMs: 1, costIncurred: 0, error: 'outcome_uncertain: lost', errorCode: 'outcome_uncertain' }
      : ok);
    const done = await planWorkflow({ plan: plan(
      step('reserve', { compensationAction: { action: 'release', toolAdapter: 'http', parameters: {}, idempotencyKey: 'undo-reserve' } }),
      step('charge'),
    ) });
    expect(done.status).toBe('failed');
    expect(calls()).toEqual(['run:reserve@5', 'run:charge@5', 'undo:release@5']);
  });
});
