/**
 * AEGIS-T2A Audit & Observability
 *
 * Immutable audit ledger with hash-chaining and signed events.
 */

import { AuditEvent, EventType, ActorType, RiskLevel } from '../core/types.js';
import { redactText } from '../release/redact.js';
import { generateEventId } from '../core/ids.js';
import { componentLogger } from '../core/logger.js';
import { execute, transaction, queryOne, queryAll } from '../core/database.js';
import { getKeystore, parseSignature, signObject, hashObject, chainHash, verifyObjectSignature } from '../core/crypto.js';

const logger = componentLogger('audit');

// =============================================================================
// Types
// =============================================================================

export interface AuditEventInput {
  eventType: EventType;
  /** Normally left out: the ledger takes the tenant of the event's intent, or else of its actor. */
  tenantId?: string;
  /** The policy decision the event records, as "policy[@revision]/rule/outcome". Left out when there was none. */
  policyDecision?: string | undefined;
  intentId?: string;
  planId?: string;
  planVersion?: number;
  stepId?: string;
  workflowId?: string;
  actorId: string;
  actorType: ActorType;
  actorSpiffeId?: string;
  parentSpiffeId?: string;
  svidSerialNumber?: string;
  action: string;
  targetResource?: string;
  inputs: Record<string, unknown>;
  outputs?: Record<string, unknown>;
  success: boolean;
  errorCode?: string;
  errorMessage?: string;
  riskLevel?: RiskLevel;
  costIncurred?: number;
  durationMs?: number;
}

export interface AuditQuery {
  startTime?: string;
  endTime?: string;
  intentId?: string;
  workflowId?: string;
  actorId?: string;
  eventType?: EventType;
  /**
   * Only events of this tenant: those whose actor is one of the tenant's registered principals, or that
   * belong to an intent one of its users made. Events tied to neither (system events) match no tenant.
   */
  tenantId?: string | undefined;
  limit?: number;
  offset?: number;
}

// =============================================================================
// Audit Ledger
// =============================================================================

export class AuditLedger {
  private initialized = false;
  private lastEventHash: string = '0'.repeat(64);

  /**
   * Initialize the audit ledger
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    // Load last event hash for chain continuity
    const lastEvent = queryOne<{ previous_event_hash: string; signature: string }>(
      // The event written last, not the one with the latest time: a clock that stepped back must not fork the chain.
      'SELECT previous_event_hash, signature FROM audit_events ORDER BY rowid DESC LIMIT 1'
    );

    if (lastEvent) {
      this.lastEventHash = chainHash(lastEvent.previous_event_hash, lastEvent.signature);
    }

    this.initialized = true;
    logger.info('Audit ledger initialized');
  }

  /** The tenant an event belongs to: that of its intent, or else of its actor; undefined when neither is known. */
  private tenantOf(intentId: string | undefined, actorId: string): string | undefined {
    const ofIntent = intentId
      ? queryOne<{ tenant_id: string | null }>('SELECT tenant_id FROM intents WHERE intent_id = ?', [intentId])?.tenant_id
      : null;
    if (ofIntent) return ofIntent;
    return queryOne<{ tenant_id: string }>('SELECT tenant_id FROM governed_principals WHERE principal_id = ?', [actorId])?.tenant_id ?? undefined;
  }

  /**
   * Record an audit event
   */
  async record(input: AuditEventInput): Promise<AuditEvent> {
    const eventId = generateEventId();
    const timestamp = new Date().toISOString();

    const inputsHash = hashObject(input.inputs);
    const outputsHash = input.outputs ? hashObject(input.outputs) : undefined;

    // Build event without signature
    const eventData = {
      eventId,
      timestamp,
      // Left out when unknown, so events of a single-tenant installation are signed as they always were.
      tenantId: input.tenantId ?? this.tenantOf(input.intentId, input.actorId),
      // Set under the write lock below, for an event that belongs to a tenant. Left out otherwise.
      tenantSeq: undefined as number | undefined,
      // Left out when there was none, so events without one are signed as they always were.
      policyDecision: input.policyDecision,
      eventType: input.eventType,
      intentId: input.intentId,
      planId: input.planId,
      planVersion: input.planVersion,
      stepId: input.stepId,
      workflowId: input.workflowId,
      actorId: input.actorId,
      actorType: input.actorType,
      actorSpiffeId: input.actorSpiffeId,
      parentSpiffeId: input.parentSpiffeId,
      svidSerialNumber: input.svidSerialNumber,
      action: input.action,
      targetResource: input.targetResource,
      inputsHash,
      outputsHash,
      success: input.success,
      errorCode: input.errorCode,
      // Whatever the caller did: no secret-looking text is signed into the ledger, where it could never be removed.
      errorMessage: input.errorMessage === undefined ? undefined : redactText(input.errorMessage),
      riskLevel: input.riskLevel,
      costIncurred: input.costIncurred,
      durationMs: input.durationMs,
      previousEventHash: this.lastEventHash,
    };

    // The predecessor is read, and the event signed and written, in one write transaction: another ledger on
    // the same database (another process, or a second instance in this one) may have written since this one
    // last did, and two events must never claim the same predecessor. Taking the write lock first makes a
    // second writer wait, not read the same last row.
    const event = transaction((): AuditEvent => {
      const last = queryOne<{ previous_event_hash: string; signature: string }>(
        'SELECT previous_event_hash, signature FROM audit_events ORDER BY rowid DESC LIMIT 1');
      eventData.previousEventHash = last ? chainHash(last.previous_event_hash, last.signature) : '0'.repeat(64);
      // The tenant's next number, read under the same lock: no two events of a tenant get the same one.
      if (eventData.tenantId) {
        eventData.tenantSeq = queryOne<{ next: number }>('SELECT COALESCE(MAX(tenant_seq), 0) + 1 AS next FROM audit_events WHERE tenant_id = ?', [eventData.tenantId])!.next;
      }

      // Sign the event
      const signature = signObject(eventData);

      const event: AuditEvent = {
        ...eventData,
        signature,
      };

      // Persist to database
      execute(
        `INSERT INTO audit_events
         (event_id, timestamp, event_type, intent_id, plan_id, plan_version, step_id,
          workflow_id, actor_id, actor_type, actor_spiffe_id, parent_spiffe_id, svid_serial_number,
          action, target_resource, inputs_hash, outputs_hash, success, error_code, error_message,
          risk_level, cost_incurred, duration_ms, signature, previous_event_hash, tenant_id, policy_decision, tenant_seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          event.eventId,
          event.timestamp,
          event.eventType,
          event.intentId ?? null,
          event.planId ?? null,
          event.planVersion ?? null,
          event.stepId ?? null,
          event.workflowId ?? null,
          event.actorId,
          event.actorType,
          event.actorSpiffeId ?? null,
          event.parentSpiffeId ?? null,
          event.svidSerialNumber ?? null,
          event.action,
          event.targetResource ?? null,
          event.inputsHash,
          event.outputsHash ?? null,
          event.success ? 1 : 0,
          event.errorCode ?? null,
          event.errorMessage ?? null,
          event.riskLevel ?? null,
          event.costIncurred ?? null,
          event.durationMs ?? null,
          event.signature,
          event.previousEventHash,
          event.tenantId ?? null,
          event.policyDecision ?? null,
          event.tenantSeq ?? null,
        ]
      );
      return event;
    });

    // Update chain
    this.lastEventHash = chainHash(event.previousEventHash, event.signature);

    logger.debug(
      { eventId, eventType: event.eventType, action: event.action },
      'Audit event recorded'
    );

    return event;
  }

  /**
   * Query audit events
   */
  async query(query: AuditQuery): Promise<AuditEvent[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (query.startTime) {
      conditions.push('timestamp >= ?');
      params.push(query.startTime);
    }
    if (query.endTime) {
      conditions.push('timestamp <= ?');
      params.push(query.endTime);
    }
    if (query.intentId) {
      conditions.push('intent_id = ?');
      params.push(query.intentId);
    }
    if (query.workflowId) {
      conditions.push('workflow_id = ?');
      params.push(query.workflowId);
    }
    if (query.actorId) {
      conditions.push('actor_id = ?');
      params.push(query.actorId);
    }
    if (query.eventType) {
      conditions.push('event_type = ?');
      params.push(query.eventType);
    }

    if (query.tenantId) {
      // The tenant written on the event. Events from before that column existed are matched as before:
      // by their actor, or by the user who made their intent.
      conditions.push(`(tenant_id = ? OR (tenant_id IS NULL AND (
        actor_id IN (SELECT principal_id FROM governed_principals WHERE tenant_id = ?)
        OR intent_id IN (SELECT i.intent_id FROM intents i JOIN governed_principals p ON p.principal_id = i.user_id WHERE p.tenant_id = ?))))`);
      params.push(query.tenantId, query.tenantId, query.tenantId);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = query.limit ?? 100;
    const offset = query.offset ?? 0;

    // Newest first by time; events of the same millisecond by the order they were written, so that the
    // list is the same whichever index is read and a page boundary never repeats or drops one.
    const sql = `
      SELECT * FROM audit_events
      ${whereClause}
      ORDER BY timestamp DESC, rowid DESC
      LIMIT ? OFFSET ?
    `;

    params.push(limit, offset);

    const rows = queryAll<{
      event_id: string;
      timestamp: string;
      event_type: string;
      intent_id: string | null;
      plan_id: string | null;
      plan_version: number | null;
      step_id: string | null;
      workflow_id: string | null;
      actor_id: string;
      actor_type: string;
      actor_spiffe_id: string | null;
      parent_spiffe_id: string | null;
      svid_serial_number: string | null;
      action: string;
      target_resource: string | null;
      inputs_hash: string;
      outputs_hash: string | null;
      success: number;
      error_code: string | null;
      error_message: string | null;
      risk_level: string | null;
      cost_incurred: number | null;
      duration_ms: number | null;
      signature: string;
      previous_event_hash: string;
    }>(sql, params);

    return rows.map((row) => ({
      eventId: row.event_id,
      timestamp: row.timestamp,
      eventType: row.event_type as EventType,
      intentId: row.intent_id ?? undefined,
      planId: row.plan_id ?? undefined,
      planVersion: row.plan_version ?? undefined,
      stepId: row.step_id ?? undefined,
      workflowId: row.workflow_id ?? undefined,
      actorId: row.actor_id,
      actorType: row.actor_type as ActorType,
      actorSpiffeId: row.actor_spiffe_id ?? undefined,
      parentSpiffeId: row.parent_spiffe_id ?? undefined,
      svidSerialNumber: row.svid_serial_number ?? undefined,
      action: row.action,
      targetResource: row.target_resource ?? undefined,
      inputsHash: row.inputs_hash,
      outputsHash: row.outputs_hash ?? undefined,
      success: row.success === 1,
      errorCode: row.error_code ?? undefined,
      errorMessage: row.error_message ?? undefined,
      riskLevel: (row.risk_level as RiskLevel) ?? undefined,
      costIncurred: row.cost_incurred ?? undefined,
      durationMs: row.duration_ms ?? undefined,
      signature: row.signature,
      previousEventHash: row.previous_event_hash,
      tenantId: (row as { tenant_id?: string | null }).tenant_id ?? undefined,
      tenantSeq: (row as { tenant_seq?: number | null }).tenant_seq ?? undefined,
      policyDecision: (row as { policy_decision?: string | null }).policy_decision ?? undefined,
    }));
  }

  /**
   * Verify chain integrity
   */
  /**
   * Verify the whole chain, or the part of it from `startEventId` to `endEventId`, both included (either may be
   * left out). For a part that does not start at the first event, the link into it cannot be checked from the
   * part alone: `range.entryLinkChecked` is then false, and the part says nothing about what came before it.
   * With a tenant, the two events must be that tenant's own.
   */
  async verifyChain(startEventId?: string, endEventId?: string, tenantId?: string): Promise<{
    valid: boolean;
    errors: string[];
    eventsChecked: number;
    /** With a tenant: how many of the events checked are that tenant's. */
    tenantEvents?: number;
    /** Present when a part was asked for. */
    range?: { from: string; to: string; entryLinkChecked: boolean };
  }> {
    const errors: string[] = [];
    // In the order the events were written, which is the order the chain was built in. Their timestamps can
    // repeat within a millisecond and can step back with the clock; rows are only ever added, so rowid cannot.
    const sql = 'SELECT * FROM audit_events ORDER BY rowid ASC';

    const all = queryAll<{
      event_id: string;
      signature: string;
      previous_event_hash: string;
      tenant_id: string | null;
      tenant_seq: number | null;
    }>(sql);

    // The part asked for, by position in the chain. An event that is not there, or is another tenant's, reads the same.
    let rows = all;
    let genesis = '0'.repeat(64);
    let range: { from: string; to: string; entryLinkChecked: boolean } | undefined;
    if (startEventId !== undefined || endEventId !== undefined) {
      const at = (id: string): number => all.findIndex((r) => r.event_id === id && (!tenantId || r.tenant_id === tenantId));
      const first = startEventId === undefined ? 0 : at(startEventId);
      const last = endEventId === undefined ? all.length - 1 : at(endEventId);
      if (first < 0 || last < 0) {
        return { valid: false, errors: [`${first < 0 ? 'Start' : 'End'} event not found`], eventsChecked: 0, ...(tenantId ? { tenantEvents: 0 } : {}) };
      }
      if (last < first) return { valid: false, errors: ['The end event comes before the start event'], eventsChecked: 0, ...(tenantId ? { tenantEvents: 0 } : {}) };
      rows = all.slice(first, last + 1);
      // What the first event of the part says came before it is taken as given.
      if (first > 0) genesis = rows[0]!.previous_event_hash;
      range = { from: rows[0]!.event_id, to: rows[rows.length - 1]!.event_id, entryLinkChecked: first === 0 };
    }

    // The chain links signatures, so it shows a removed or reordered event but not an edited field.
    // Each event's own signature covers its fields: an event whose stored row no longer verifies was changed after it was written.
    // An event signed with a key this key store does not hold is another matter: nothing here can check it. That is
    // what a database restored without its key store looks like, and it is said as that, not as a changed event.
    const heldKeys = new Set(getKeystore().verificationKeys().map((k) => k.key_id));
    const notVerified = (row: { signature: string }): string | null => {
      const { signature, ...signed } = this.eventFromRow(row);
      if (verifyObjectSignature(signed, signature)) return null;
      const keyId = parseSignature(signature)?.keyId;
      return keyId !== undefined && !heldKeys.has(keyId)
        ? 'Signature cannot be checked at event EVENT: the key that signed it is not in this key store'
        : 'Signature does not verify at event EVENT: its stored fields were changed after it was written';
    };
    const altered = (row: { signature: string; event_id: string }): string | null => notVerified(row)?.replace('EVENT', row.event_id) ?? null;

    // Each tenant's own numbers run 1, 2, 3, ... in the order written. Within a part of the chain, they run on
    // from the first one seen. Events from before numbering carry none and are passed over.
    const lastSeq = new Map<string, number>();
    const whole = range === undefined || range.entryLinkChecked;
    const outOfSequence = (row: { tenant_id: string | null; tenant_seq: number | null }): string | null => {
      if (row.tenant_id === null || row.tenant_seq === null) return null;
      const before = lastSeq.get(row.tenant_id);
      lastSeq.set(row.tenant_id, row.tenant_seq);
      const expected = before === undefined ? (whole ? 1 : row.tenant_seq) : before + 1;
      return row.tenant_seq === expected ? null : `number ${row.tenant_seq} where ${expected} was expected`;
    };

    if (tenantId) {
      // The ledger is one chain for the whole installation, so a break anywhere matters to every tenant.
      // A tenant is told whether the chain holds, how many of its own events are in it, and which of its
      // own events sit at a break; breaks elsewhere are counted, not described.
      let expected = genesis;
      let tenantEvents = 0;
      let elsewhere = 0;
      let alteredElsewhere = 0;
      for (const row of rows) {
        const own = row.tenant_id === tenantId;
        if (own) tenantEvents++;
        if (row.previous_event_hash !== expected) {
          if (own) errors.push(`Chain broken at event ${row.event_id}`);
          else elsewhere++;
        }
        const unverified = altered(row);
        if (unverified) {
          if (own) errors.push(unverified);
          else alteredElsewhere++;
        }
        const sequence = outOfSequence(row);
        if (sequence) {
          if (own) errors.push(`Your events are not in sequence at event ${row.event_id}: ${sequence}; an event of yours is missing, or was added or moved`);
          else elsewhere++;
        }
        expected = chainHash(row.previous_event_hash, row.signature);
      }
      if (elsewhere > 0) errors.push(`The chain is broken at ${elsewhere} event(s) outside your tenant`);
      if (alteredElsewhere > 0) errors.push(`${alteredElsewhere} event(s) outside your tenant no longer verify`);
      return { valid: errors.length === 0, errors, eventsChecked: rows.length, tenantEvents, ...(range ? { range } : {}) };
    }

    let expectedPreviousHash = genesis;
    let eventsChecked = 0;

    for (const row of rows) {
      eventsChecked++;

      if (row.previous_event_hash !== expectedPreviousHash) {
        errors.push(
          `Chain broken at event ${row.event_id}: expected previous hash ${expectedPreviousHash}, got ${row.previous_event_hash}`
        );
      }

      const unverified = altered(row);
      if (unverified) errors.push(unverified);
      const sequence = outOfSequence(row);
      if (sequence) errors.push(`Tenant ${row.tenant_id}'s events are not in sequence at event ${row.event_id}: ${sequence}`);

      expectedPreviousHash = chainHash(row.previous_event_hash, row.signature);
    }

    return {
      valid: errors.length === 0,
      errors,
      eventsChecked,
      ...(range ? { range } : {}),
    };
  }

  /**
   * Get event by ID
   */
  async getEvent(eventId: string): Promise<AuditEvent | null> {
    const row = queryOne<{
      event_id: string;
      timestamp: string;
      event_type: string;
      intent_id: string | null;
      plan_id: string | null;
      plan_version: number | null;
      step_id: string | null;
      workflow_id: string | null;
      actor_id: string;
      actor_type: string;
      actor_spiffe_id: string | null;
      parent_spiffe_id: string | null;
      svid_serial_number: string | null;
      action: string;
      target_resource: string | null;
      inputs_hash: string;
      outputs_hash: string | null;
      success: number;
      error_code: string | null;
      error_message: string | null;
      risk_level: string | null;
      cost_incurred: number | null;
      duration_ms: number | null;
      signature: string;
      previous_event_hash: string;
    }>('SELECT * FROM audit_events WHERE event_id = ?', [eventId]);

    if (!row) return null;
    return this.eventFromRow(row);
  }

  /** The event as it was signed, rebuilt from its stored row. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private eventFromRow(row: any): AuditEvent {
    return {
      eventId: row.event_id,
      timestamp: row.timestamp,
      eventType: row.event_type as EventType,
      intentId: row.intent_id ?? undefined,
      planId: row.plan_id ?? undefined,
      planVersion: row.plan_version ?? undefined,
      stepId: row.step_id ?? undefined,
      workflowId: row.workflow_id ?? undefined,
      actorId: row.actor_id,
      actorType: row.actor_type as ActorType,
      actorSpiffeId: row.actor_spiffe_id ?? undefined,
      parentSpiffeId: row.parent_spiffe_id ?? undefined,
      svidSerialNumber: row.svid_serial_number ?? undefined,
      action: row.action,
      targetResource: row.target_resource ?? undefined,
      inputsHash: row.inputs_hash,
      outputsHash: row.outputs_hash ?? undefined,
      success: row.success === 1,
      errorCode: row.error_code ?? undefined,
      errorMessage: row.error_message ?? undefined,
      riskLevel: (row.risk_level as RiskLevel) ?? undefined,
      costIncurred: row.cost_incurred ?? undefined,
      durationMs: row.duration_ms ?? undefined,
      signature: row.signature,
      previousEventHash: row.previous_event_hash,
      tenantId: (row as { tenant_id?: string | null }).tenant_id ?? undefined,
      tenantSeq: (row as { tenant_seq?: number | null }).tenant_seq ?? undefined,
      policyDecision: (row as { policy_decision?: string | null }).policy_decision ?? undefined,
    };
  }

  /** Every event (or, with a tenant, every event stored as that tenant's), in the order it was written, as the object its signature covers plus the signature. */
  /**
   * One tenant's recorded policy decisions, grouped by the decision text ("policy[@revision]/rule/outcome"), with
   * how many events carry each and the first and latest time. Counts of what is stored; it verifies nothing.
   */
  policyDecisionCounts(tenantId: string): Array<{ policyDecision: string; events: number; firstAt: string; latestAt: string }> {
    return queryAll<{ policyDecision: string; events: number; firstAt: string; latestAt: string }>(
      `SELECT policy_decision AS policyDecision, COUNT(*) AS events, MIN(timestamp) AS firstAt, MAX(timestamp) AS latestAt
       FROM audit_events WHERE tenant_id = ? AND policy_decision IS NOT NULL GROUP BY policy_decision ORDER BY policy_decision`, [tenantId]);
  }

  allInOrder(tenantId?: string): AuditEvent[] {
    const rows = tenantId === undefined
      ? queryAll<Record<string, unknown>>('SELECT * FROM audit_events ORDER BY rowid ASC')
      : queryAll<Record<string, unknown>>('SELECT * FROM audit_events WHERE tenant_id = ? ORDER BY rowid ASC', [tenantId]);
    return rows.map((row) => this.eventFromRow(row));
  }

  /**
   * Export audit trail for compliance
   */
  async export(query: AuditQuery): Promise<{
    events: AuditEvent[];
    chainValid: boolean;
    exportedAt: string;
    checksum: string;
  }> {
    const events = await this.query(query);
    const verification = await this.verifyChain();

    const exportData = {
      events,
      chainValid: verification.valid,
      exportedAt: new Date().toISOString(),
    };

    return {
      ...exportData,
      checksum: hashObject(exportData),
    };
  }
}

// =============================================================================
// Singleton
// =============================================================================

let ledger: AuditLedger | null = null;

export function getAuditLedger(): AuditLedger {
  if (!ledger) {
    ledger = new AuditLedger();
  }
  return ledger;
}

export async function initializeAuditLedger(): Promise<AuditLedger> {
  const l = getAuditLedger();
  await l.initialize();
  return l;
}

// =============================================================================
// Convenience Functions
// =============================================================================

export async function recordAuditEvent(input: AuditEventInput): Promise<AuditEvent> {
  const auditLedger = getAuditLedger();
  return auditLedger.record(input);
}

// Queryable Audit Index
export {
  QueryableAuditIndex,
  getQueryableAuditIndex,
  initializeQueryableAuditIndex,
  defaultAuditIndexConfig,
} from './queryable-audit-index.js';
export type {
  IndexedAuditEntry,
  AuditQueryFilter,
  AuditQueryOptions,
  AuditQueryResult,
  QueryAggregations,
  ChainIntegrityResult,
  BrokenChainLink,
  ChainAttestation,
  ForensicTimelineEntry,
  ForensicReport,
  StreamSubscription,
  AuditIndexConfig,
} from './queryable-audit-index.js';

// Deterministic Replay Engine
export {
  ExecutionArtifactRecorder,
  ReplayEngine,
  getExecutionArtifactRecorder,
  getReplayEngine,
  initializeReplaySystem,
  defaultReplayEngineConfig,
} from './replay/index.js';
export type {
  ExecutionArtifact,
  LLMInteractionCapture,
  ToolCallCapture,
  EnvironmentSnapshot,
  DependencyState,
  PolicyDecisionCapture,
  MerkleNode,
  MerkleRootCommit,
  PromptCacheEntry,
  ReplayRequest,
  ReplayResult,
  ReplayTimelineEntry,
  IntegrityVerification,
  ReplayError,
  ReplayEngineConfig,
  TimeTravelQuery,
  TimeTravelSnapshot,
} from './replay/index.js';
