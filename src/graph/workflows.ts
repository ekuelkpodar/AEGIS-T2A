/**
 * A tenant's workflows and the tools their plans name (Enterprise M6):
 * workflow and tool nodes with USES edges, read from the workflows and plans
 * the tenant already holds and the executor's own list of what a tool is.
 *
 * A plan says which tools it would use; whether each step ran is in the
 * workflow's own record and the ledger, not here. A tool the executor has no
 * manifest for is shown as unknown, never guessed at. Read only, one tenant
 * only, newest workflows first up to a limit that is reported when reached.
 */
import { z } from 'zod';
import { queryAll } from '../core/database.js';
import type { PlanStep } from '../core/types.js';
import { manifestFor, operationFor } from '../executor/manifests.js';
import { isNamedOperationAdapter } from '../executor/named-operations.js';

export const DEFAULT_WORKFLOWS = 50;
export const MAX_WORKFLOWS = 200;

export type WorkflowGraphNode =
  | { readonly id: string; readonly kind: 'workflow'; readonly workflowId: string; readonly planId: string; readonly status: string; readonly updatedAt: string }
  | {
    readonly id: string; readonly kind: 'tool'; readonly name: string;
    /** False: the executor has no manifest for this name, so nothing more is known about it. */
    readonly known: boolean;
    readonly namedOperation: boolean;
    readonly maturity?: string; readonly owner?: string;
    /** True when the tool can reach any allowed destination rather than one fixed by its declaration. */
    readonly generic?: boolean;
  };

export interface UsesEdge {
  readonly kind: 'USES';
  readonly from: string;
  readonly to: string;
  readonly source: 'workflow:plan';
  /** When the workflow's record last changed. */
  readonly recordedAt: string;
  /** Steps of the plan that name the tool, by what the executor's manifest says the step does. */
  readonly steps: { readonly read: number; readonly write: number; readonly unknown: number };
  /** Undo actions of the plan that name the tool. */
  readonly undoSteps: number;
}

export interface TenantWorkflows {
  readonly tenantId: string;
  readonly nodes: readonly WorkflowGraphNode[];
  readonly edges: readonly UsesEdge[];
  readonly limits: { readonly maxWorkflows: number; readonly workflowsRead: number; readonly stoppedAtLimit: boolean };
  readonly unknowns: readonly string[];
}

/**
 * What `GET /tenant/graph/workflows` answers, for the API reference: the tenant's workflows, the tools their
 * plans name, and what could not be known. `readAt` is when the server read them. A tool the executor has no
 * manifest for carries `known` false and nothing more. A test parses the server's real answer with it.
 */
export const WorkflowsAnswerSchema = z.object({
  tenantId: z.string(),
  nodes: z.array(z.union([
    z.object({ id: z.string(), kind: z.literal('workflow'), workflowId: z.string(), planId: z.string(), status: z.string(), updatedAt: z.string() }).strict(),
    z.object({
      id: z.string(), kind: z.literal('tool'), name: z.string(), known: z.boolean(), namedOperation: z.boolean(),
      maturity: z.string().optional(), owner: z.string().optional(), generic: z.boolean().optional(),
    }).strict(),
  ])),
  edges: z.array(z.object({
    kind: z.literal('USES'), from: z.string(), to: z.string(), source: z.literal('workflow:plan'), recordedAt: z.string(),
    steps: z.object({ read: z.number(), write: z.number(), unknown: z.number() }).strict(), undoSteps: z.number(),
  }).strict()),
  limits: z.object({ maxWorkflows: z.number(), workflowsRead: z.number(), stoppedAtLimit: z.boolean() }).strict(),
  unknowns: z.array(z.string()),
  readAt: z.string(),
}).strict();

export const workflowNodeId = (workflowId: string): string => `workflow:${workflowId}`;
/** A tool is named as the executor resolves it: the manifest's id when there is one, else the name as the plan wrote it. */
export const toolNodeId = (name: string): string => `tool:${name}`;

export class WorkflowGraphLimitError extends Error {}

/** `tenantId` must come from the caller's authenticated identity, never from a request. */
export function readTenantWorkflows(tenantId: string, options: { maxWorkflows?: number | undefined } = {}): TenantWorkflows {
  const maxWorkflows = options.maxWorkflows ?? DEFAULT_WORKFLOWS;
  if (!Number.isInteger(maxWorkflows) || maxWorkflows < 1 || maxWorkflows > MAX_WORKFLOWS) {
    throw new WorkflowGraphLimitError(`maxWorkflows must be a whole number from 1 to ${MAX_WORKFLOWS}`);
  }
  // Both rows must be the tenant's: a workflow is never joined to another tenant's plan.
  const rows = queryAll<{ workflow_id: string; plan_id: string; status: string; updated_at: string; steps: string }>(
    `SELECT w.workflow_id, w.plan_id, w.status, w.updated_at, p.steps
       FROM workflows w JOIN plans p ON p.plan_id = w.plan_id AND p.tenant_id = w.tenant_id
      WHERE w.tenant_id = ? ORDER BY w.updated_at DESC, w.workflow_id DESC LIMIT ?`,
    [tenantId, maxWorkflows],
  );
  const nodes = new Map<string, WorkflowGraphNode>();
  const edges: UsesEdge[] = [];
  const unknowns = new Set<string>();

  const tool = (name: string): string => {
    const manifest = manifestFor(name);
    const resolved = manifest?.id ?? name;
    const id = toolNodeId(resolved);
    if (!nodes.has(id)) {
      nodes.set(id, manifest
        ? { id, kind: 'tool', name: resolved, known: true, namedOperation: isNamedOperationAdapter(resolved), maturity: manifest.maturity, owner: manifest.owner, generic: manifest.generic }
        : { id, kind: 'tool', name: resolved, known: false, namedOperation: isNamedOperationAdapter(resolved) });
      if (!manifest) unknowns.add(`A plan names the tool ${JSON.stringify(resolved.slice(0, 80))}, which the executor has no declaration for: what it would do is not known`);
    }
    return id;
  };

  for (const row of rows) {
    const from = workflowNodeId(row.workflow_id);
    nodes.set(from, { id: from, kind: 'workflow', workflowId: row.workflow_id, planId: row.plan_id, status: row.status, updatedAt: row.updated_at });
    let steps: PlanStep[];
    try {
      const parsed: unknown = JSON.parse(row.steps);
      if (!Array.isArray(parsed)) throw new Error('not a list');
      steps = parsed as PlanStep[];
    } catch {
      unknowns.add(`The plan of workflow ${row.workflow_id} could not be read, so the tools it names are not shown`);
      continue;
    }
    const perTool = new Map<string, { read: number; write: number; unknown: number; undo: number }>();
    const count = (name: unknown) => {
      const id = tool(typeof name === 'string' && name.length > 0 ? name : '(none named)');
      let found = perTool.get(id);
      if (!found) { found = { read: 0, write: 0, unknown: 0, undo: 0 }; perTool.set(id, found); }
      return found;
    };
    for (const step of steps) {
      let effect: 'read' | 'write' | 'unknown' = 'unknown';
      try { effect = operationFor(step.toolAdapter, step.parameters ?? {})?.effect ?? 'unknown'; } catch { effect = 'unknown'; }
      count(step.toolAdapter)[effect] += 1;
      if (step.compensationAction) count(step.compensationAction.toolAdapter).undo += 1;
    }
    for (const [to, c] of perTool) {
      edges.push({ kind: 'USES', from, to, source: 'workflow:plan', recordedAt: row.updated_at, steps: { read: c.read, write: c.write, unknown: c.unknown }, undoSteps: c.undo });
    }
  }

  const stoppedAtLimit = rows.length === maxWorkflows;
  if (stoppedAtLimit) unknowns.add(`Only the newest ${maxWorkflows} workflow(s) were read; older ones are not shown`);
  unknowns.add('A plan says which tools it would use; whether each step ran is in the workflow\'s own record, not here');
  unknowns.add('A workflow stored without a tenant, as those from before tenants were recorded are, is not shown to any tenant');
  if (edges.some((e) => e.steps.unknown > 0)) unknowns.add('For some steps the executor cannot say whether they read or write; they are counted as unknown, not as reads');

  const order = (e: UsesEdge): string => `${e.from}\u0000${e.to}`;
  return {
    tenantId,
    nodes: [...nodes.values()].sort((a, b) => a.id.localeCompare(b.id)),
    edges: edges.sort((a, b) => order(a).localeCompare(order(b))),
    limits: { maxWorkflows, workflowsRead: rows.length, stoppedAtLimit },
    unknowns: [...unknowns].sort(),
  };
}
