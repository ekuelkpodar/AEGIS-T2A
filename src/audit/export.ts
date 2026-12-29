/**
 * An export of the audit ledger: every event in the order it was written,
 * with the public keys that signed them. `export-verify.ts` checks one
 * with nothing but the file.
 */
import { getKeystore, parseSignature } from '../core/crypto.js';
import { getAuditLedger } from './index.js';
import type { AuditExportFile } from './export-verify.js';

/** With a tenant: only the events stored as that tenant's. The installation's chain cannot be followed in such a copy; the tenant's own numbers can. */
export function buildAuditExport(now: Date = new Date(), tenantId?: string): AuditExportFile {
  const events = getAuditLedger().allInOrder(tenantId);
  const used = new Set(events.map((e) => parseSignature(e.signature)?.keyId));
  return {
    version: 1, exportedAt: now.toISOString(), ...(tenantId !== undefined ? { tenantId } : {}), eventCount: events.length,
    events: events as unknown as AuditExportFile['events'],
    // Only the keys that signed something here, retired ones included; never private material.
    publicKeys: getKeystore().verificationKeys().filter((k) => used.has(k.key_id)),
  };
}
