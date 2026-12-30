/**
 * A pass over the ledger for secret-looking text already in it (Enterprise
 * M5). Earlier code signed a failed step's error text into the ledger as
 * given, and events are never changed, so such text cannot be taken out:
 * this finds where it is. It reports event ids and field names only, never
 * the text that matched.
 */
import { execute, queryAll, transaction } from '../core/database.js';
import { ActorType, EventType } from '../core/types.js';
import { redactText } from '../release/redact.js';
import { getAuditLedger } from './index.js';

/** Fields that are hashes, ids or signatures by construction, and are not looked at. */
const NOT_TEXT = new Set(['eventId', 'signature', 'previousEventHash', 'inputsHash', 'outputsHash', 'timestamp']);

export interface SecretScanReport {
  eventsScanned: number;
  matches: Array<{ eventId: string; field: string }>;
  /** Rows of the tables that held a step's error text beside the ledger. Unlike events, these can be corrected. */
  storedErrors: Array<{ table: 'workflows' | 'step_executions'; id: string }>;
}

/** A workflow an engine may be holding in memory: its stored state would be written over, so it is left for a later pass. */
const ACTIVE = new Set(['running', 'compensating']);

interface StoredError { table: 'workflows' | 'step_executions'; id: string; error: string; active: boolean }

/** The stored error texts that the redaction patterns would change. The text is for the correction below and is not given out. */
function storedErrorsWithSecrets(): StoredError[] {
  const found: StoredError[] = [];
  for (const row of queryAll<{ id: string; error: string; status: string }>('SELECT workflow_id AS id, error, status FROM workflows WHERE error IS NOT NULL ORDER BY workflow_id')) {
    if (redactText(row.error) !== row.error) found.push({ table: 'workflows', id: row.id, error: row.error, active: ACTIVE.has(row.status) });
  }
  for (const row of queryAll<{ id: string; error: string; status: string | null }>(
    'SELECT s.execution_id AS id, s.error, w.status FROM step_executions s LEFT JOIN workflows w ON w.workflow_id = s.workflow_id WHERE s.error IS NOT NULL ORDER BY s.execution_id')) {
    if (redactText(row.error) !== row.error) found.push({ table: 'step_executions', id: row.id, error: row.error, active: row.status !== null && ACTIVE.has(row.status) });
  }
  return found;
}

export function scanLedgerForSecrets(): SecretScanReport {
  const events = getAuditLedger().allInOrder();
  const matches: SecretScanReport['matches'] = [];
  for (const event of events) {
    for (const [field, value] of Object.entries(event as unknown as Record<string, unknown>)) {
      if (NOT_TEXT.has(field) || typeof value !== 'string') continue;
      if (redactText(value) !== value) matches.push({ eventId: event.eventId, field });
    }
  }
  // Only the columns that hold an error's text; a step's inputs and outputs are another question (STATUS.md).
  const storedErrors = storedErrorsWithSecrets().map(({ table, id }) => ({ table, id }));
  return { eventsScanned: events.length, matches, storedErrors };
}

export interface StoredRedactionReport {
  workflows: number;
  stepExecutions: number;
  /** Rows of workflows an engine may be holding; left as they are, to be corrected once the workflow has ended. */
  leftActive: number;
}

/**
 * Rewrites the stored error texts that hold secret-looking text, through the same patterns new text goes through.
 * Never the ledger: an event cannot be changed. The audit event is written first, with what is about to be
 * changed; with no event nothing is rewritten. A row whose text changed in the meantime is left alone.
 */
export async function redactStoredErrors(by: string): Promise<StoredRedactionReport> {
  const found = storedErrorsWithSecrets();
  const todo = found.filter((row) => !row.active);
  const report: StoredRedactionReport = { workflows: 0, stepExecutions: 0, leftActive: found.length - todo.length };
  if (todo.length === 0) return report;
  await getAuditLedger().record({
    eventType: EventType.STORED_TEXT_REDACTED, actorId: by, actorType: ActorType.USER, action: 'redact_stored_error_text',
    inputs: { workflows: todo.filter((r) => r.table === 'workflows').length, stepExecutions: todo.filter((r) => r.table === 'step_executions').length }, success: true,
  });
  transaction(() => {
    for (const row of todo) {
      const changed = row.table === 'workflows'
        ? execute('UPDATE workflows SET error = ? WHERE workflow_id = ? AND error = ? AND status NOT IN (\'running\', \'compensating\')', [redactText(row.error), row.id, row.error]).changes
        : execute('UPDATE step_executions SET error = ? WHERE execution_id = ? AND error = ?', [redactText(row.error), row.id, row.error]).changes;
      if (row.table === 'workflows') report.workflows += changed; else report.stepExecutions += changed;
    }
  });
  return report;
}
