/**
 * Agent records and lifecycle (Enterprise M2).
 *
 * Beyond a name, scopes and delegators, a tenant records what an agent is
 * for and how far it may go, and decides whether it may act:
 *
 *   registered  listed, with its record; cannot act
 *   approved    an administrator who is not the agent's owner has approved
 *               the record; cannot act yet
 *   active      switched on; may act until suspended, retired, or its
 *               review falls due
 *
 * Suspension and retirement are the principal's own status (store.ts) and
 * apply on top of this. A change that lets the agent do more than was
 * approved puts it back to `registered`. An agent recorded as
 * `inventory_only` is listed for the record and can never act through AEGIS.
 *
 * An agent with no record predates this table (demonstration and test seed
 * data) and is treated as governed and active.
 */
import { execute, queryOne } from '../core/database.js';
import type { GovernedPrincipal } from './store.js';
import type { ReasonCode } from './types.js';

export const AUTONOMY_CEILINGS = ['read_only', 'propose', 'act_with_approval'] as const;
export type AutonomyCeiling = (typeof AUTONOMY_CEILINGS)[number];
export const DATA_CLASSES = ['public', 'internal', 'confidential', 'restricted', 'cui'] as const;
export const DEFAULT_REVIEW_DAYS = 180;
export const MAX_REVIEW_DAYS = 366;

export interface AgentRecord {
  tenantId: string;
  agentId: string;
  purpose: string;
  accountableTeam: string;
  approvedModels: string[];
  dataClasses: string[];
  /** The most the agent may do: read, propose a plan (simulation), or act once a person approves. */
  autonomyCeiling: AutonomyCeiling;
  /** The highest cost ceiling a request through this agent may carry, in minor units; null for no agent limit. */
  budgetMinor: number | null;
  governance: 'governed' | 'inventory_only';
  lifecycle: 'registered' | 'approved' | 'active';
  registeredBy: string;
  approvedBy: string | null;
  approvedAt: string | null;
  lastReviewAt: string | null;
  nextReviewAt: string | null;
  version: number;
}

export function getAgentRecord(tenantId: string, agentId: string): AgentRecord | null {
  const row = queryOne<Record<string, unknown>>('SELECT * FROM agent_records WHERE tenant_id = ? AND agent_id = ?', [tenantId, agentId]);
  if (!row) return null;
  return {
    tenantId: row['tenant_id'] as string, agentId: row['agent_id'] as string, purpose: row['purpose'] as string,
    accountableTeam: row['accountable_team'] as string,
    approvedModels: JSON.parse(row['approved_models'] as string) as string[], dataClasses: JSON.parse(row['data_classes'] as string) as string[],
    autonomyCeiling: row['autonomy_ceiling'] as AutonomyCeiling, budgetMinor: (row['budget_minor'] as number | null) ?? null,
    governance: row['governance'] as AgentRecord['governance'], lifecycle: row['lifecycle'] as AgentRecord['lifecycle'],
    registeredBy: row['registered_by'] as string, approvedBy: (row['approved_by'] as string | null) ?? null,
    approvedAt: (row['approved_at'] as string | null) ?? null, lastReviewAt: (row['last_review_at'] as string | null) ?? null,
    nextReviewAt: (row['next_review_at'] as string | null) ?? null, version: row['version'] as number,
  };
}

export function putAgentRecord(r: AgentRecord, at: string): void {
  execute(
    `INSERT INTO agent_records (tenant_id, agent_id, purpose, accountable_team, approved_models, data_classes, autonomy_ceiling, budget_minor,
       governance, lifecycle, registered_by, approved_by, approved_at, last_review_at, next_review_at, version, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(tenant_id, agent_id) DO UPDATE SET
       purpose = excluded.purpose, accountable_team = excluded.accountable_team, approved_models = excluded.approved_models,
       data_classes = excluded.data_classes, autonomy_ceiling = excluded.autonomy_ceiling, budget_minor = excluded.budget_minor,
       governance = excluded.governance, lifecycle = excluded.lifecycle, registered_by = excluded.registered_by,
       approved_by = excluded.approved_by, approved_at = excluded.approved_at, last_review_at = excluded.last_review_at,
       next_review_at = excluded.next_review_at, version = excluded.version, updated_at = excluded.updated_at`,
    [r.tenantId, r.agentId, r.purpose, r.accountableTeam, JSON.stringify(r.approvedModels), JSON.stringify(r.dataClasses), r.autonomyCeiling,
      r.budgetMinor, r.governance, r.lifecycle, r.registeredBy, r.approvedBy, r.approvedAt, r.lastReviewAt, r.nextReviewAt, r.version, at],
  );
}

/** What the policy engine is told about an agent's standing. */
export function publishedStanding(tenantId: string, agentId: string): { lifecycle: string; governance: string } {
  const record = getAgentRecord(tenantId, agentId);
  return { lifecycle: record?.lifecycle ?? 'active', governance: record?.governance ?? 'governed' };
}

export interface StandingProblem { code: ReasonCode; detail: string }

/**
 * Why this agent may not take part in a release now, or null. `request` is
 * given when a release is being requested; without it only the agent's own
 * standing is checked (as before a dispatch).
 */
export function agentStandingProblem(
  agent: GovernedPrincipal, at: Date, request?: { mode: 'live' | 'simulated'; costCeilingMinor: number },
): StandingProblem | null {
  const record = getAgentRecord(agent.tenantId, agent.principalId);
  if (!record) return null;
  if (record.governance !== 'governed') return { code: 'agent_not_governed', detail: 'The agent is listed for inventory only and cannot act through AEGIS' };
  if (record.lifecycle !== 'active') {
    return { code: 'agent_not_active', detail: record.lifecycle === 'registered' ? 'The agent has not been approved' : 'The agent is approved but has not been activated' };
  }
  if (record.nextReviewAt && Date.parse(record.nextReviewAt) <= at.getTime()) {
    return { code: 'agent_review_overdue', detail: `The agent's review was due at ${record.nextReviewAt}` };
  }
  if (request) {
    if (record.autonomyCeiling === 'read_only') return { code: 'autonomy_exceeded', detail: 'The agent may only read' };
    if (record.autonomyCeiling === 'propose' && request.mode === 'live') {
      return { code: 'autonomy_exceeded', detail: 'The agent may propose (simulate) a release but not carry one out' };
    }
    if (record.budgetMinor !== null && request.costCeilingMinor > record.budgetMinor) {
      return { code: 'over_agent_budget', detail: `The request allows a cost of ${request.costCeilingMinor}, above the agent's limit of ${record.budgetMinor}` };
    }
  }
  return null;
}

const rank = (a: AutonomyCeiling): number => AUTONOMY_CEILINGS.indexOf(a);
const adds = (next: readonly string[], before: readonly string[]): boolean => next.some((x) => !before.includes(x));

/** Whether `next` lets the agent do anything `before` did not. Narrowing never needs a new approval. */
export function widens(
  next: { scopes: string[]; delegators: string[]; credentialRequired: boolean; record: Pick<AgentRecord, 'approvedModels' | 'dataClasses' | 'autonomyCeiling' | 'budgetMinor' | 'governance'> },
  before: { scopes: string[]; delegators: string[]; credentialRequired: boolean; record: Pick<AgentRecord, 'approvedModels' | 'dataClasses' | 'autonomyCeiling' | 'budgetMinor' | 'governance'> | null },
): boolean {
  if (adds(next.scopes, before.scopes) || adds(next.delegators, before.delegators)) return true;
  if (before.credentialRequired && !next.credentialRequired) return true;
  if (!before.record) return false;
  if (adds(next.record.approvedModels, before.record.approvedModels) || adds(next.record.dataClasses, before.record.dataClasses)) return true;
  if (rank(next.record.autonomyCeiling) > rank(before.record.autonomyCeiling)) return true;
  if (before.record.governance === 'inventory_only' && next.record.governance === 'governed') return true;
  if (before.record.budgetMinor !== null && (next.record.budgetMinor === null || next.record.budgetMinor > before.record.budgetMinor)) return true;
  return false;
}
