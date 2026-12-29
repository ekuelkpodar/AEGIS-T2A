/**
 * A pass over the ledger for secret-looking text already in it (Enterprise
 * M5). Earlier code signed a failed step's error text into the ledger as
 * given, and events are never changed, so such text cannot be taken out:
 * this finds where it is. It reports event ids and field names only, never
 * the text that matched.
 */
import { redactText } from '../release/redact.js';
import { getAuditLedger } from './index.js';

/** Fields that are hashes, ids or signatures by construction, and are not looked at. */
const NOT_TEXT = new Set(['eventId', 'signature', 'previousEventHash', 'inputsHash', 'outputsHash', 'timestamp']);

export interface SecretScanReport {
  eventsScanned: number;
  matches: Array<{ eventId: string; field: string }>;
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
  return { eventsScanned: events.length, matches };
}
