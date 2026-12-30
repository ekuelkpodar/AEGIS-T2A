/**
 * Enterprise M6: a tenant's workflows and the tools their plans name.
 * First how a plan's steps name their tools (as the executor resolves
 * them), then the nodes and USES edges read from stored rows. One tenant
 * only; an undeclared tool is unknown; a limit reached is reported.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, execute, runMigrations } from '../../src/core/database.js';
import { generateIntentId, generatePlanId, generateStepId } from '../../src/core/ids.js';
import { manifestFor, operationFor } from '../../src/executor/manifests.js';
import { readTenantWorkflows, WorkflowGraphLimitError } from '../../src/graph/workflows.js';

const dbPath = join(tmpdir(), `aegis-graph-workflows-${randomUUID()}.db`);
beforeAll(() => { process.env['DATABASE_PATH'] = dbPath; resetConfig(); runMigrations(); });
afterAll(() => { closeDatabase(); if (existsSync(dbPath)) unlinkSync(dbPath); delete process.env['DATABASE_PATH']; resetConfig(); });

type StepSpec = { tool: string; parameters?: Record<string, unknown>; undoTool?: string };
let clock = 0;
/** A stored intent, plan and workflow. `tenantId` null: rows from before tenants were recorded. */
function store(tenantId: string | null, steps: StepSpec[] | string, status = 'completed', planTenant: string | null = tenantId): string {
  const at = new Date(Date.UTC(2026, 11, 22, 10, 0, clock++)).toISOString();
  const planId = generatePlanId(), intentId = generateIntentId(), workflowId = `wf_${randomUUID()}`;
  const stored = typeof steps === 'string' ? steps : JSON.stringify(steps.map((s, i) => ({
    stepId: generateStepId(), planId, sequenceNumber: i, action: `step-${i}`, description: `step ${i}`, toolAdapter: s.tool, parameters: s.parameters ?? {},
    sideEffect: false, dependencies: [], requiredCapabilities: [], idempotencyKey: `idem-${planId}-${i}`, estimatedCost: 0, estimatedDuration: 1,
    riskLevel: 'low', approvalRequired: false, timeout: 1000,
    ...(s.undoTool ? { compensationAction: { action: 'undo', toolAdapter: s.undoTool, parameters: {}, idempotencyKey: `undo-${planId}-${i}` } } : {}),
  })));
  execute(
    `INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, policy_status, confidence, created_at, updated_at, tenant_id)
     VALUES (?, 'user-1', 'test', '{}', 'low', 'internal', '{}', 'approved', 0.9, ?, ?, ?)`, [intentId, at, at, tenantId]);
  execute(
    `INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at, tenant_id)
     VALUES (?, ?, 1, ?, 0, 1, 'low', 0, 'x', ?, ?, ?)`, [planId, intentId, stored, at, at, planTenant]);
  execute('INSERT INTO workflows (workflow_id, intent_id, plan_id, plan_version, status, updated_at, tenant_id) VALUES (?, ?, ?, 1, ?, ?, ?)', [workflowId, intentId, planId, status, at, tenantId]);
  return workflowId;
}

describe('how a plan names its tools', () => {
  it('the executor resolves a name exactly, then by what stands before the colon; a name it has nothing for stays unknown', () => {
    expect(manifestFor('http')?.id).toBe('http');
    expect(manifestFor('http:request')?.id).toBe('http');
    expect(manifestFor('webhook:invoke')?.id).toBe('webhook');
    expect(manifestFor('capture')).toBeUndefined();
    expect(manifestFor('op:orders.never-declared')).toBeUndefined();
    expect(operationFor('http', { method: 'POST', url: 'http://127.0.0.1:9/x' })?.effect).toBe('write');
    expect(operationFor('http:request', { method: 'GET', url: 'http://127.0.0.1:9/x' })?.effect).toBe('read');
    expect(operationFor('capture', {})).toBeUndefined();
  });
});

describe('a tenant\'s workflows and their tools', () => {
  it('a tenant with none has none, and says what it cannot show', () => {
    const g = readTenantWorkflows('tenant-empty');
    expect(g).toMatchObject({ tenantId: 'tenant-empty', nodes: [], edges: [], limits: { maxWorkflows: 50, workflowsRead: 0, stoppedAtLimit: false } });
    expect(g.unknowns).toEqual([
      'A plan says which tools it would use; whether each step ran is in the workflow\'s own record, not here',
      'A workflow stored without a tenant, as those from before tenants were recorded are, is not shown to any tenant',
    ]);
  });

  it('each workflow is tied to the tools its plan names, counted by what each step would do', () => {
    const wf = store('tenant-w', [
      { tool: 'http:request', parameters: { method: 'GET', url: 'http://127.0.0.1:9/a' } },
      { tool: 'http', parameters: { method: 'POST', url: 'http://127.0.0.1:9/b' }, undoTool: 'http' },
      { tool: 'webhook:invoke', parameters: { url: 'http://127.0.0.1:9/hook' } },
      { tool: 'capture' },
    ], 'running');
    const g = readTenantWorkflows('tenant-w');
    expect(g.nodes.map((n) => n.id)).toEqual(['tool:capture', 'tool:http', 'tool:webhook', `workflow:${wf}`].sort());
    expect(g.nodes.find((n) => n.id === `workflow:${wf}`)).toMatchObject({ kind: 'workflow', status: 'running' });
    expect(g.nodes.find((n) => n.id === 'tool:http')).toMatchObject({ known: true, generic: true, namedOperation: false });
    expect(g.nodes.find((n) => n.id === 'tool:capture')).toEqual({ id: 'tool:capture', kind: 'tool', name: 'capture', known: false, namedOperation: false });
    expect(g.edges.map((e) => [e.to, e.steps, e.undoSteps, e.source])).toEqual([
      ['tool:capture', { read: 0, write: 0, unknown: 1 }, 0, 'workflow:plan'],
      ['tool:http', { read: 1, write: 1, unknown: 0 }, 1, 'workflow:plan'],
      ['tool:webhook', { read: 0, write: 1, unknown: 0 }, 0, 'workflow:plan'],
    ]);
    expect(g.edges.every((e) => e.from === `workflow:${wf}`)).toBe(true);
    expect(g.unknowns).toContain('A plan names the tool "capture", which the executor has no declaration for: what it would do is not known');
    expect(g.unknowns).toContain('For some steps the executor cannot say whether they read or write; they are counted as unknown, not as reads');
    expect(readTenantWorkflows('tenant-w')).toEqual(g);
  });

  it('holds one tenant only: not another tenant\'s workflow, not one without a tenant, not a plan stored for another tenant', () => {
    const mine = store('tenant-x', [{ tool: 'http', parameters: { method: 'GET', url: 'http://127.0.0.1:9/a' } }]);
    const theirs = store('tenant-y', [{ tool: 'webhook', parameters: { url: 'http://127.0.0.1:9/h' } }]);
    const old = store(null, [{ tool: 'zapier:mcp' }]);
    const crossed = store('tenant-x', [{ tool: 'zapier:mcp' }], 'completed', 'tenant-y');
    const x = JSON.stringify(readTenantWorkflows('tenant-x'));
    expect(x).toContain(mine);
    for (const other of [theirs, old, crossed]) expect(x).not.toContain(other);
    expect(x).not.toMatch(/zapier|webhook/);
    const y = JSON.stringify(readTenantWorkflows('tenant-y'));
    expect(y).toContain(theirs);
    for (const other of [mine, old, crossed]) expect(y).not.toContain(other);
  });

  it('a plan that cannot be read, or a step that names nothing, is said and breaks nothing', () => {
    const broken = store('tenant-z', '{ not json');
    const notList = store('tenant-z', '{"steps": 1}');
    const odd = store('tenant-z', JSON.stringify([{ toolAdapter: '', parameters: null }, { toolAdapter: '<b>x</b>'.repeat(40) }]));
    const g = readTenantWorkflows('tenant-z');
    expect(g.nodes.filter((n) => n.kind === 'workflow')).toHaveLength(3);
    expect(g.unknowns).toContain(`The plan of workflow ${broken} could not be read, so the tools it names are not shown`);
    expect(g.unknowns).toContain(`The plan of workflow ${notList} could not be read, so the tools it names are not shown`);
    expect(g.edges.filter((e) => e.from === `workflow:${odd}`).map((e) => e.steps.unknown)).toEqual([1, 1]);
    expect(g.nodes.some((n) => n.id === 'tool:(none named)')).toBe(true);
    // The unknown about a long undeclared name is cut short.
    expect(g.unknowns.filter((u) => u.startsWith('A plan names the tool')).every((u) => u.length < 220)).toBe(true);
  });

  it('reads the newest workflows up to a limit, says when it stopped there, and refuses a limit out of range', () => {
    const first = store('tenant-l', [{ tool: 'http' }]);
    const second = store('tenant-l', [{ tool: 'http' }]);
    const third = store('tenant-l', [{ tool: 'http' }]);
    const g = readTenantWorkflows('tenant-l', { maxWorkflows: 2 });
    expect(g.limits).toEqual({ maxWorkflows: 2, workflowsRead: 2, stoppedAtLimit: true });
    expect(g.nodes.filter((n) => n.kind === 'workflow').map((n) => n.id).sort()).toEqual([`workflow:${second}`, `workflow:${third}`].sort());
    expect(JSON.stringify(g)).not.toContain(first);
    expect(g.unknowns).toContain('Only the newest 2 workflow(s) were read; older ones are not shown');
    for (const bad of [0, 201, 1.5, Number.NaN]) expect(() => readTenantWorkflows('tenant-l', { maxWorkflows: bad })).toThrow(WorkflowGraphLimitError);
  });
});
