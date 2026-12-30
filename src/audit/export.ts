/**
 * An export of the audit ledger: every event in the order it was written,
 * with the public keys that signed them. `export-verify.ts` checks one
 * with nothing but the file.
 */
import { z } from 'zod';
import { getKeystore } from '../core/crypto.js';
import { getAuditLedger } from './index.js';
import type { AuditExportFile } from './export-verify.js';

/**
 * What `GET /tenant/audit/export` answers, for the API reference: a copy of the tenant's audit events that can be
 * checked offline, with the installation's public signing keys and never a private one. An event is described
 * only by the three fields every event carries; its other fields are not described here. A test parses the
 * server's real answer with it and checks that no key in it is a private key.
 */
export const TenantAuditExportAnswerSchema = z.object({
  version: z.literal(1),
  exportedAt: z.string(),
  tenantId: z.string(),
  eventCount: z.number(),
  events: z.array(z.object({ eventId: z.string(), signature: z.string(), previousEventHash: z.string() }).passthrough()),
  publicKeys: z.array(z.object({
    key_id: z.string(), algorithm: z.enum(['ed25519', 'ecdsa-p256']), created_at: z.string(), retired_at: z.string().nullable(), public_key_pem: z.string(),
  }).strict()),
}).strict();

/**
 * What `GET /audit/export` answers, for the API reference: the same file for the whole installation. It names
 * no tenant, and its events are every tenant's. A test parses the server's real answer with it.
 */
export const AuditExportAnswerSchema = TenantAuditExportAnswerSchema.omit({ tenantId: true }).strict();

/** With a tenant: only the events stored as that tenant's. The installation's chain cannot be followed in such a copy; the tenant's own numbers can. */
export function buildAuditExport(now: Date = new Date(), tenantId?: string): AuditExportFile {
  const events = getAuditLedger().allInOrder(tenantId);
  return {
    version: 1, exportedAt: now.toISOString(), ...(tenantId !== undefined ? { tenantId } : {}), eventCount: events.length,
    events: events as unknown as AuditExportFile['events'],
    // Every public signing key of the installation, retired ones included, and never private material. Not
    // only those that signed an event here: a checkpoint checked against this copy may be signed with another.
    publicKeys: getKeystore().verificationKeys(),
  };
}
