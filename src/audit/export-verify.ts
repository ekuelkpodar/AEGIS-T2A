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
import type { AuditCheckpoint, TenantCheckpoint } from './checkpoint.js';
import { checkpointBody, readVerificationKeys, usableKeys, verifyDetached } from './checkpoint-verify.js';

export interface AuditExportFile {
  version: 1;
  exportedAt: string;
  /** Present in a copy of one tenant's events only. */
  tenantId?: string;
  eventCount: number;
  /** Events in the order they were written: each is the object its signature covers, plus `signature`. */
  events: Array<Record<string, unknown> & { eventId: string; signature: string; previousEventHash: string }>;
  /** The public keys that signed them. Never a private key. */
  publicKeys: VerificationKey[];
}

export interface AuditExportReport {
  ok: boolean;
  events: number;
  /** `legacy`: signatures in a form from before signatures named their key. They cannot be checked and are never counted as verified. */
  signatures: { verified: number; failed: number; unknownKey: number; legacy: number };
  /** Whether the copy begins at the ledger's first event. False for a part of the ledger, or one with events removed from its start. Null for one tenant's copy. */
  startsAtFirstEvent: boolean | null;
  /** Whether the events form one unbroken chain from the ledger's first. Null for one tenant's copy, where the chain cannot be followed. */
  chainUnbroken: boolean | null;
  /** For one tenant's copy: whether its numbered events run 1, 2, 3, ... with none missing, and how many events are from before numbering. Null otherwise. */
  tenantSequence: { unbroken: boolean; numbered: number; unnumbered: number } | null;
  checkpoint: 'not_given' | 'holds' | 'does_not_hold';
  /** Events in the export written after the checkpoint; null with no checkpoint. */
  eventsSinceCheckpoint: number | null;
  keys: { source: 'given' | 'export'; signedWith: string[] };
  problems: string[];
  limits: string[];
}

/** A checkpoint file as read: of the whole ledger, or (kind `tenant`) of one tenant's events. */
function readCheckpoint(file: string): { kind?: unknown } | 'unreadable' {
  try {
    const read = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return read !== null && typeof read === 'object' ? read as { kind?: unknown } : 'unreadable';
  } catch { return 'unreadable'; }
}

const GENESIS = '0'.repeat(64);
const MAX_LISTED = 20;

export function verifyAuditExport(file: string, options: { trustedKeysFile?: string; checkpointFile?: string } = {}): AuditExportReport {
  const problems: string[] = [];
  const limits: string[] = [];
  const source = options.trustedKeysFile ? 'given' as const : 'export' as const;
  const failed = (problem: string): AuditExportReport => ({
    ok: false, events: 0, signatures: { verified: 0, failed: 0, unknownKey: 0, legacy: 0 }, startsAtFirstEvent: null, chainUnbroken: false, tenantSequence: null, checkpoint: 'not_given', eventsSinceCheckpoint: null,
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

  const counts = { verified: 0, failed: 0, unknownKey: 0, legacy: 0 };
  let startsAtFirstEvent = true;
  let first = true;
  const signedWith = new Set<string>();
  let expected = GENESIS;
  let breaks = 0;
  const tenant = typeof exported.tenantId === 'string' ? exported.tenantId : null;
  const sequence = { unbroken: true, numbered: 0, unnumbered: 0 };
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
    // Not "changed": nothing here can tell. And not verified either.
    else if (result.result === 'unreadable') { counts.legacy++; note(`Event ${id}: its signature is in an older form that names no key: it cannot be checked`); }
    else { counts.failed++; note(`Event ${id}: the signature does not match: the event was changed after it was written`); }
    if (tenant !== null) {
      // One tenant's copy: other tenants' events are not in it, so the chain's links cannot be followed. The tenant's own numbers can.
      if (event['tenantId'] !== tenant) { breaks++; note(`Event ${id}: is not an event of tenant ${tenant}`); }
      const number = event['tenantSeq'];
      if (number === undefined) {
        // From before numbering. Such events can only come before the numbered ones.
        if (sequence.numbered > 0) { breaks++; sequence.unbroken = false; note(`Event ${id}: carries no number and follows events that do`); }
        sequence.unnumbered++;
      } else {
        if (number !== sequence.numbered + 1) { breaks++; sequence.unbroken = false; note(`Event ${id}: is number ${String(number)} where ${sequence.numbered + 1} was expected: an event is missing here, or was added or moved`); }
        sequence.numbered = typeof number === 'number' ? number : sequence.numbered + 1;
      }
    } else if (first && event.previousEventHash !== expected) {
      // Completeness, not integrity: the events that are here may still follow one another.
      startsAtFirstEvent = false;
      note(`Event ${id}: the copy does not start at the ledger's first event: it is a part of the ledger, or events were removed from its start`);
    } else if (event.previousEventHash !== expected) { breaks++; note(`Event ${id}: does not follow the event before it: an event was removed, added or moved here`); }
    first = false;
    expected = chainHash(event.previousEventHash, signature);
  }
  if (exported.eventCount !== exported.events.length) problems.push(`The export says it holds ${String(exported.eventCount)} event(s) and holds ${exported.events.length}`);

  let checkpoint: AuditExportReport['checkpoint'] = 'not_given';
  let eventsSinceCheckpoint: number | null = null;
  const given = options.checkpointFile ? readCheckpoint(options.checkpointFile) : null;
  if (given === 'unreadable') {
    checkpoint = 'does_not_hold';
    problems.push('The checkpoint cannot be read as JSON');
  } else if (given !== null && (given.kind === 'tenant') !== (tenant !== null)) {
    checkpoint = 'does_not_hold';
    problems.push(tenant !== null ? 'A checkpoint of the whole ledger cannot be checked against one tenant\'s events; use the tenant\'s own checkpoint'
      : 'A tenant\'s checkpoint cannot be checked against a copy of the whole ledger');
  } else if (given !== null && given.kind === 'tenant') {
    // One tenant's copy against that tenant's own checkpoint: the copy must reach the number the checkpoint names.
    checkpoint = 'does_not_hold';
    const cp = given as unknown as TenantCheckpoint;
    const wellFormed = cp.version === 1 && typeof cp.tenantId === 'string' && Number.isInteger(cp.tenantSeq) && cp.tenantSeq >= 0 && typeof cp.takenAt === 'string'
      && typeof cp.signature === 'string' && (cp.lastEventId === null || typeof cp.lastEventId === 'string');
    const signed = wellFormed
      ? verifyDetached(canonicalJson({ version: cp.version, kind: cp.kind, tenantId: cp.tenantId, tenantSeq: cp.tenantSeq, lastEventId: cp.lastEventId, takenAt: cp.takenAt }), cp.signature, keys)
      : null;
    const at = wellFormed ? exported.events.find((e) => e['tenantSeq'] === cp.tenantSeq) : undefined;
    if (!wellFormed) problems.push('The checkpoint is not a tenant checkpoint');
    else if (signed?.result !== 'verified') problems.push('The checkpoint was not signed with one of the keys given, or was changed after it was signed');
    else if (cp.tenantId !== tenant) problems.push('The checkpoint is another tenant\'s');
    else if (sequence.numbered < cp.tenantSeq) problems.push(`The copy reaches number ${sequence.numbered} and the checkpoint names ${cp.tenantSeq}: events are missing from the end of the copy`);
    else if (cp.tenantSeq > 0 && at?.eventId !== cp.lastEventId) problems.push(`Number ${cp.tenantSeq} in the copy is not the event the checkpoint names`);
    else {
      checkpoint = 'holds';
      eventsSinceCheckpoint = sequence.numbered - cp.tenantSeq;
      signedWith.add(signed.keyId);
      if (eventsSinceCheckpoint > 0) limits.push(`${eventsSinceCheckpoint} event(s) in the copy were written after the checkpoint; whether any that followed them are missing is not shown.`);
    }
    if (sequence.unnumbered > 0) limits.push(`${sequence.unnumbered} event(s) are from before events were numbered: whether any from that time are missing is not shown.`);
    limits.push('This is a copy of one tenant\'s events: the installation\'s chain cannot be followed in it.');
  } else if (options.checkpointFile) {
    checkpoint = 'does_not_hold';
    let cp: AuditCheckpoint | null = null;
    cp = given as unknown as AuditCheckpoint;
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
  } else if (tenant !== null) {
    limits.push('This is a copy of one tenant\'s events: whether events are missing from its end is not shown, and the installation\'s chain cannot be followed in it.');
    if (sequence.unnumbered > 0) limits.push(`${sequence.unnumbered} event(s) are from before events were numbered: whether any from that time are missing is not shown.`);
  } else {
    limits.push('No checkpoint was given: this does not show whether events are missing from the end of the export. Give a kept checkpoint taken at or after the export with --against.');
  }
  limits.push('An event holds hashes of what a step was given and returned, not the values; this check says nothing about those values.');
  return {
    ok: problems.length === 0 && counts.failed === 0 && counts.unknownKey === 0 && counts.legacy === 0 && breaks === 0 && checkpoint !== 'does_not_hold',
    events: exported.events.length, signatures: counts, startsAtFirstEvent: tenant !== null ? null : startsAtFirstEvent, chainUnbroken: tenant !== null ? null : breaks === 0, tenantSequence: tenant !== null ? sequence : null, checkpoint, eventsSinceCheckpoint,
    keys: { source, signedWith: [...signedWith].sort() }, problems, limits,
  };
}
