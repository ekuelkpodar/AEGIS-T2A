/**
 * A tenant's agents, each with its record and what is not recorded about it
 * (Enterprise M8, the agent inventory).
 *
 * A read of stored state and nothing else. Whether an agent may act is the
 * same judgement a release request gets (agentStandingProblem), not a second
 * one made here. A count of credentials says how many could still be used;
 * no credential and no digest of one is returned.
 */
import { z } from 'zod';
import { queryAll } from '../core/database.js';
import { listAgentCredentials } from './agent-credentials.js';
import { AUTONOMY_CEILINGS, agentStandingProblem, getAgentRecord, type AgentRecord } from './agent-records.js';
import { getPrincipal, type GovernedPrincipal } from './store.js';

/** What a reader should know is missing or due. Each is a fact about the stored record, not a finding of fault. */
export type AgentGap =
  | 'no_owner' | 'owner_not_in_tenant' | 'owner_suspended' | 'owner_retired'
  | 'no_record' | 'purpose_not_stated' | 'accountable_team_not_stated'
  | 'not_approved' | 'not_activated' | 'review_date_not_set' | 'review_overdue';

export interface AgentInventoryEntry {
  agentId: string;
  displayName: string | null;
  status: GovernedPrincipal['status'];
  retiredAt: string | null;
  ownerId: string | null;
  scopes: string[];
  delegators: string[];
  credentialRequired: boolean;
  /** The agent's record, or null for an agent registered before records existed. */
  record: Omit<AgentRecord, 'tenantId' | 'agentId'> | null;
  /** Why the agent may not take part in a release now, as a release request would be told, or null. */
  standingProblem: { code: string; detail: string } | null;
  credentials: { usable: number; expired: number; revoked: number };
  gaps: AgentGap[];
}

export interface AgentInventory {
  schema: 'aegis.agent-inventory/v1';
  tenantId: string;
  readAt: string;
  agents: AgentInventoryEntry[];
  counts: { agents: number; withGaps: number; mayNotActNow: number };
  note: string;
}

const AGENT_GAPS = ['no_owner', 'owner_not_in_tenant', 'owner_suspended', 'owner_retired', 'no_record', 'purpose_not_stated',
  'accountable_team_not_stated', 'not_approved', 'not_activated', 'review_date_not_set', 'review_overdue'] as const satisfies readonly AgentGap[];

/**
 * The inventory as it is sent, for the API reference. A test parses the server's real answer with it, for an
 * agent with a record and for one without; that test, not the compiler, holds it to `AgentInventory`.
 * No field is taken that is not named here.
 */
export const AgentInventorySchema = z.object({
  schema: z.literal('aegis.agent-inventory/v1'),
  tenantId: z.string(),
  readAt: z.string(),
  agents: z.array(z.object({
    agentId: z.string(),
    displayName: z.string().nullable(),
    status: z.enum(['active', 'suspended']),
    retiredAt: z.string().nullable(),
    ownerId: z.string().nullable(),
    scopes: z.array(z.string()),
    delegators: z.array(z.string()),
    credentialRequired: z.boolean(),
    record: z.object({
      purpose: z.string(),
      accountableTeam: z.string(),
      approvedModels: z.array(z.string()),
      dataClasses: z.array(z.string()),
      autonomyCeiling: z.enum(AUTONOMY_CEILINGS),
      budgetMinor: z.number().nullable(),
      governance: z.enum(['governed', 'inventory_only']),
      lifecycle: z.enum(['registered', 'approved', 'active']),
      registeredBy: z.string(),
      approvedBy: z.string().nullable(),
      approvedAt: z.string().nullable(),
      lastReviewAt: z.string().nullable(),
      nextReviewAt: z.string().nullable(),
      version: z.number(),
    }).strict().nullable(),
    standingProblem: z.object({ code: z.string(), detail: z.string() }).strict().nullable(),
    credentials: z.object({ usable: z.number(), expired: z.number(), revoked: z.number() }).strict(),
    gaps: z.array(z.enum(AGENT_GAPS)),
  }).strict()),
  counts: z.object({ agents: z.number(), withGaps: z.number(), mayNotActNow: z.number() }).strict(),
  note: z.string(),
}).strict();

const NOTE = 'This lists the agents registered in this tenant. An agent that runs somewhere and was never registered here is not in it, and nothing here says what an agent has done.';

/** `tenantId` must come from the caller's authenticated identity, never from a request. */
export function agentInventory(tenantId: string, now: Date): AgentInventory {
  const rows = queryAll<{ principal_id: string }>("SELECT principal_id FROM governed_principals WHERE tenant_id = ? AND kind = 'agent' ORDER BY principal_id", [tenantId]);
  const agents = rows.map(({ principal_id }): AgentInventoryEntry => {
    const agent = getPrincipal(principal_id)!;
    const full = getAgentRecord(tenantId, agent.principalId);
    const gaps: AgentGap[] = [];
    const owner = agent.ownerId ? getPrincipal(agent.ownerId) : null;
    if (!agent.ownerId) gaps.push('no_owner');
    else if (!owner || owner.tenantId !== tenantId) gaps.push('owner_not_in_tenant');
    else if (owner.retiredAt) gaps.push('owner_retired');
    else if (owner.status !== 'active') gaps.push('owner_suspended');
    if (!full) gaps.push('no_record');
    else {
      if (full.purpose.trim() === '') gaps.push('purpose_not_stated');
      if (full.accountableTeam.trim() === '') gaps.push('accountable_team_not_stated');
      if (full.lifecycle === 'registered') gaps.push('not_approved');
      if (full.lifecycle === 'approved') gaps.push('not_activated');
      if (full.lifecycle !== 'registered' && !full.nextReviewAt) gaps.push('review_date_not_set');
      if (full.nextReviewAt && Date.parse(full.nextReviewAt) <= now.getTime()) gaps.push('review_overdue');
    }
    const credentials = { usable: 0, expired: 0, revoked: 0 };
    for (const c of listAgentCredentials(tenantId, agent.principalId)) {
      if (c.revokedAt) credentials.revoked += 1;
      else if (Date.parse(c.expiresAt) <= now.getTime()) credentials.expired += 1;
      else credentials.usable += 1;
    }
    let record: AgentInventoryEntry['record'] = null;
    if (full) { const { tenantId: _t, agentId: _a, ...rest } = full; record = rest; }
    const suspended = agent.status !== 'active';
    return {
      agentId: agent.principalId, displayName: agent.displayName, status: agent.status, retiredAt: agent.retiredAt ?? null,
      ownerId: agent.ownerId ?? null, scopes: agent.scopes, delegators: agent.delegators, credentialRequired: agent.credentialRequired === true,
      record,
      standingProblem: suspended
        ? { code: agent.retiredAt ? 'agent_retired' : 'agent_suspended', detail: agent.retiredAt ? 'The agent is retired' : 'The agent is suspended' }
        : agentStandingProblem(agent, now),
      credentials, gaps,
    };
  });
  return {
    schema: 'aegis.agent-inventory/v1', tenantId, readAt: now.toISOString(), agents,
    counts: { agents: agents.length, withGaps: agents.filter((a) => a.gaps.length > 0).length, mayNotActNow: agents.filter((a) => a.standingProblem !== null).length },
    note: NOTE,
  };
}
