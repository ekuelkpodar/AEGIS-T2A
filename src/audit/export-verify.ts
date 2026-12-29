/**
 * Checks an export of the audit ledger with public keys alone (Enterprise
 * M5). Like the check of kept checkpoints, it opens no database and no key
 * store: it needs the export file, and optionally keys and a checkpoint
 * obtained another way.
 *
 * What it shows: every event in the export is as it was signed, by a named
 * key, and the events form one unbroken chain from the ledger's first
 * event. With a checkpoint: the export holds everything the checkpoint
 * covers. What it cannot show without a checkpoint taken at least as late
 * as the export: that no events are missing from the end.
 */
import { readFileSync } from 'node:fs';
import { canonicalJson, chainHash } from '../core/crypto.js';
import type { VerificationKey } from '../core/keystore.js';
import type { AuditCheckpoint } from './checkpoint.js';
import { checkpointBody, readVerificationKeys, usableKeys, verifyDetached } from './checkpoint-verify.js';

export interface AuditExportFile {
  version: 1;
  exportedAt: string;
  eventCount: number;
  /** Events in the order they were written: each is the object its signature covers, plus `signature`. */
  events: Array<Record<string, unknown> & { eventId: string; signature: string; previousEventHash: string }>;
  /** The public keys that signed them. Never a private key. */
  publicKeys: VerificationKey[];
}

export interface AuditExportReport {
  ok: boolean;
  events: number;
  signatures: { verified: number; failed: number; unknownKey: number };
  chainUnbroken: boolean;
  checkpoint: 'not_given' | 'holds' | 'does_not_hold';
  /** Events in the export written after the checkpoint; null with no checkpoint. */
  eventsSinceCheckpoint: number | null;
  keys: { source: 'given' | 'export'; signedWith: string[] };
  problems: string[];
  limits: string[];
}

const GENESIS = '0'.repeat(64);
const MAX_LISTED = 20;

export function verifyAuditExport(file: string, options: { trustedKeysFile?: string; checkpointFile?: string } = {}): AuditExportReport {
  const problems: string[] = [];
  const limits: string[] = [];
  const source = options.trustedKeysFile ? 'given' as const : 'export' as const;
  const failed = (problem: string): AuditExportReport => ({
    ok: false, events: 0, signatures: { verified: 0, failed: 0, unknownKey: 0 }, chainUnbroken: false, checkpoint: 'not_given', eventsSinceCheckpoint: null,
    keys: { source, signedWith: [] }, problems: [problem], limits,
  });
  let exported: Partial<AuditExportFile>;
  try { exported = JSON.parse(readFileSync(file, 'utf8')) as Partial<AuditExportFile>; } catch { return failed('The export cannot be read as JSON'); }
  if (!exported || exported.version !== 1 || !Array.isArray(exported.events) || !Array.isArray(exported.publicKeys)) return failed('This is not an export of the audit ledger');

  let keys: Map<string, VerificationKey>;
  if (options.trustedKeysFile) {
    keys = readVerificationKeys([options.trustedKeysFile], problems);
  } else {
    // The same checks as for a key file, on the keys the export carries.
    keys = usableKeys(exported.publicKeys, 'the export', problems);
    limits.push('The public keys were read from the export itself: whoever wrote the file could have written both. Compare the key ids below with ones obtained another way, or give the keys with --trusted-keys.');
  }
  if (keys.size === 0) problems.push('No usable public key was found');

  const counts = { verified: 0, failed: 0, unknownKey: 0 };
  const signedWith = new Set<string>();
  let expected = GENESIS;
  let breaks = 0;
  const seen = new Set<string>();
  const note = (problem: string): void => { if (problems.length < MAX_LISTED) problems.push(problem); };
  for (const event of exported.events) {
    const id = typeof event?.eventId === 'string' ? event.eventId : '(no id)';
    if (typeof event?.signature !== 'string' || typeof event.previousEventHash !== 'string') { counts.failed++; breaks++; note(`Event ${id}: is not an audit event`); continue; }
    if (seen.has(id)) note(`Event ${id}: appears more than once`);
    seen.add(id);
    const { signature, ...signed } = event;
    const result = verifyDetached(canonicalJson(signed), signature, keys);
    if (result.result === 'verified') { counts.verified++; signedWith.add(result.keyId); }
    else if (result.result === 'unknown_key') { counts.unknownKey++; note(`Event ${id}: signed with a key that is not among the keys given`); }
    else { counts.failed++; note(`Event ${id}: the signature does not match: the event was changed after it was written`); }
    if (event.previousEventHash !== expected) { breaks++; note(`Event ${id}: does not follow the event before it: an event was removed, added or moved here`); }
    expected = chainHash(event.previousEventHash, signature);
  }
  if (exported.eventCount !== exported.events.length) problems.push(`The export says it holds ${String(exported.eventCount)} event(s) and holds ${exported.events.length}`);

  let checkpoint: AuditExportReport['checkpoint'] = 'not_given';
  let eventsSinceCheckpoint: number | null = null;
  if (options.checkpointFile) {
    checkpoint = 'does_not_hold';
    let cp: AuditCheckpoint | null = null;
    try { cp = JSON.parse(readFileSync(options.checkpointFile, 'utf8')) as AuditCheckpoint; } catch { problems.push('The checkpoint cannot be read as JSON'); }
    if (cp && (cp.version !== 1 || !Number.isInteger(cp.eventCount) || cp.eventCount < 0 || typeof cp.headHash !== 'string' || typeof cp.takenAt !== 'string' || typeof cp.signature !== 'string')) {
      problems.push('The checkpoint is not an audit checkpoint');
      cp = null;
    }
    if (cp) {
      const signed = verifyDetached(checkpointBody(cp), cp.signature, keys);
      const at = cp.eventCount > 0 ? exported.events[cp.eventCount - 1] : undefined;
      if (signed.result !== 'verified') problems.push('The checkpoint was not signed with one of the keys given, or was changed after it was signed');
      else if (exported.events.length < cp.eventCount) problems.push(`The export holds ${exported.events.length} event(s) and the checkpoint covers ${cp.eventCount}: events are missing from the export`);
      else if (cp.eventCount > 0 && (!at || at.eventId !== cp.lastEventId || chainHash(at.previousEventHash, at.signature) !== cp.headHash)) {
        problems.push(`Event number ${cp.eventCount} of the export is not the one the checkpoint names`);
      } else {
        checkpoint = 'holds';
        eventsSinceCheckpoint = exported.events.length - cp.eventCount;
        signedWith.add(signed.keyId);
        if (eventsSinceCheckpoint > 0) limits.push(`${eventsSinceCheckpoint} event(s) in the export were written after the checkpoint; whether any that followed them are missing is not shown.`);
      }
    }
  } else {
    limits.push('No checkpoint was given: this does not show whether events are missing from the end of the export. Give a kept checkpoint taken at or after the export with --against.');
  }
  limits.push('An event holds hashes of what a step was given and returned, not the values; this check says nothing about those values.');
  return {
    ok: problems.length === 0 && counts.failed === 0 && counts.unknownKey === 0 && breaks === 0 && checkpoint !== 'does_not_hold',
    events: exported.events.length, signatures: counts, chainUnbroken: breaks === 0, checkpoint, eventsSinceCheckpoint,
    keys: { source, signedWith: [...signedWith].sort() }, problems, limits,
  };
}
