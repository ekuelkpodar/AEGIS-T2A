/**
 * Enterprise M2: the tenant is written on plans and workflows when they are
 * stored, and release counters are kept per tenant.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execute, queryOne } from '../../src/core/database.js';
import { generateIntentId, generatePlanId } from '../../src/core/ids.js';
import type { PlanManifest } from '../../src/core/types.js';
import { getMetricsRegistry } from '../../src/observability/metrics.js';
import { getWorkflowEngine } from '../../src/workflow/index.js';
import { BOB, startHarness, type Harness } from '../helpers/release-harness.js';

let h: Harness;
beforeEach(async () => { h = await startHarness(); });
afterEach(async () => { await h.close(); });

const tenantOf = (table: string, column: string, id: string) =>
  queryOne<{ tenant_id: string | null }>(`SELECT tenant_id FROM ${table} WHERE ${column} = ?`, [id])?.tenant_id;

describe('the tenant on stored records', () => {
  it('a governed release writes its tenant on the intent and the plan', async () => {
    const { operation } = await h.request();
    expect(tenantOf('plans', 'plan_id', operation.planId)).toBe('tenant-a');
    const intent = queryOne<{ intent_id: string }>('SELECT intent_id FROM plans WHERE plan_id = ?', [operation.planId])!.intent_id;
    expect(tenantOf('intents', 'intent_id', intent)).toBe('tenant-a');
  });

  it('a workflow takes the tenant of its intent, and keeps it when it is saved again', async () => {
    const now = new Date().toISOString();
    const make = async (tenant: string | null) => {
      const intentId = generateIntentId();
      const plan: PlanManifest = {
        planId: generatePlanId(), intentId, version: 1, createdAt: now, updatedAt: now, steps: [], totalEstimatedCost: 0,
        totalEstimatedDuration: 0, riskLevel: 'high', approvalRequired: true, checksum: 'test-checksum',
      };
      execute(
        `INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, confidence, created_at, updated_at, tenant_id)
         VALUES (?, 'someone', 'test', '{}', 'high', 'internal', '{}', 0.9, ?, ?, ?)`, [intentId, now, now, tenant]);
      execute(
        `INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at)
         VALUES (?, ?, 1, '[]', 0, 0, 'high', 1, 'test-checksum', ?, ?)`, [plan.planId, intentId, now, now]);
      return (await getWorkflowEngine().createWorkflow(plan)).workflowId;
    };
    const a = await make('tenant-a');
    const b = await make('tenant-b');
    const none = await make(null);
    expect([tenantOf('workflows', 'workflow_id', a), tenantOf('workflows', 'workflow_id', b), tenantOf('workflows', 'workflow_id', none)]).toEqual(['tenant-a', 'tenant-b', null]);
    await getWorkflowEngine().cancelWorkflow(a); // saved again
    expect(tenantOf('workflows', 'workflow_id', a)).toBe('tenant-a');
    // A query for one tenant never returns another's rows.
    const rows = (t: string) => queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM workflows WHERE tenant_id = ?', [t])!.n;
    expect([rows('tenant-a'), rows('tenant-b'), rows('tenant-c')]).toEqual([1, 1, 0]);
  });
});

describe('release counters per tenant', () => {
  const series = () => getMetricsRegistry().renderPrometheus().split('\n').filter((l) => l.startsWith('aegis_release_events_by_tenant_total'));
  const value = (tenant: string, event: string) => {
    const line = series().find((l) => l.startsWith(`aegis_release_events_by_tenant_total{event="${event}",tenant="${tenant}"}`));
    return line ? Number(line.split(' ').at(-1)) : 0;
  };

  it('counts each tenant\'s events in its own series, beside the installation total', async () => {
    const before = { a: value('tenant-a', 'requested'), b: value('tenant-b', 'requested'), verified: value('tenant-a', 'verified') };
    const { operation } = await h.request();
    await h.request();
    await h.request({ agentId: 'release-agent-b' }, { sub: 'mallory', roles: ['operator'] });
    expect(value('tenant-a', 'requested') - before.a).toBe(2);
    expect(value('tenant-b', 'requested') - before.b).toBe(1);

    await h.service.decide(BOB, operation.operationId, { decision: 'approved', planDigest: operation.planDigest });
    const done = await h.service.execute({ sub: 'alice', roles: ['operator'] }, operation.operationId);
    expect(done.state).toBe('verified');
    expect(value('tenant-a', 'verified') - before.verified).toBe(1);
    expect(value('tenant-b', 'verified')).toBe(0);
    const text = getMetricsRegistry().renderPrometheus();
    expect(text.match(/# TYPE aegis_release_events_by_tenant_total counter/g)).toHaveLength(1);
    expect(text).toMatch(/^aegis_release_operations_requested_total \d+$/m); // the total is still there
  });

  it('escapes label values', () => {
    getMetricsRegistry().incLabelled('aegis_test_labelled_total', { tenant: 'we"ird\\ten\nant' });
    expect(getMetricsRegistry().renderPrometheus()).toContain('aegis_test_labelled_total{tenant="we\\"ird\\\\ten\\nant"} 1');
  });
});
