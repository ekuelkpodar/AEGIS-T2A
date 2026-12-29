/**
 * Checks a directory of kept audit checkpoints with public keys alone
 * (Enterprise M5). It opens no database and no key store, so it can be run
 * by someone who has only the directory: an auditor, or the operator on
 * another machine.
 *
 * What it shows: each kept checkpoint was signed by a named key and is as
 * it was signed, and the checkpoints are in order with no two that
 * disagree. What it cannot show: that the ledger still holds what they
 * cover. That needs the ledger (`aegis audit --against <file>`).
 */
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJson, parseSignature } from '../core/crypto.js';
import { computeKeyId, type VerificationKey } from '../core/keystore.js';
import type { AuditCheckpoint, TenantCheckpoint } from './checkpoint.js';

export const CHECKPOINT_FILE = /^audit-checkpoint-(\d{12})-(\d{8}T\d{6}Z)\.json$/;
export const KEYS_FILE = /^verification-keys-[0-9a-f]{12}\.json$/;

export interface KeptCheckpointsReport {
  /** True when at least one checkpoint was found and nothing is wrong with any of them. */
  ok: boolean;
  checkpoints: number;
  /** Tenants with a directory of their own checkpoints, and how many such checkpoints there are in all. */
  tenants: number;
  tenantCheckpoints: number;
  /** How many events the newest one covers, and when the oldest and newest were taken; null with none. */
  eventsCovered: number | null;
  oldest: string | null;
  newest: string | null;
  /** Where the public keys came from, and the ids of those that signed at least one checkpoint. */
  keys: { source: 'given' | 'directory'; signedWith: string[] };
  problems: string[];
  /** What this check does not establish. Always present, for the reader. */
  limits: string[];
}

/** The usable public keys of a list, by id. A key's id is the hash of the key itself, so an id cannot be given to another key. */
export function usableKeys(listed: unknown, where: string, problems: string[], into: Map<string, VerificationKey> = new Map()): Map<string, VerificationKey> {
  if (!Array.isArray(listed)) { problems.push(`The keys in ${where} are not a list of keys`); return into; }
  for (const key of listed as Array<Partial<VerificationKey>>) {
    try {
      if (typeof key?.key_id !== 'string' || typeof key.public_key_pem !== 'string' || (key.algorithm !== 'ed25519' && key.algorithm !== 'ecdsa-p256')) throw new Error('shape');
      if (computeKeyId(createPublicKey(key.public_key_pem)) !== key.key_id) throw new Error('id');
      into.set(key.key_id, key as VerificationKey);
    } catch {
      problems.push(`A key in ${where} is not a usable public key, or its id is not the hash of the key`);
    }
  }
  return into;
}

export function readVerificationKeys(files: string[], problems: string[]): Map<string, VerificationKey> {
  const keys = new Map<string, VerificationKey>();
  for (const file of files) {
    let listed: unknown;
    try { listed = JSON.parse(readFileSync(file, 'utf8')); } catch { problems.push(`A key file cannot be read as JSON: ${file}`); continue; }
    usableKeys(listed, file, problems, keys);
  }
  return keys;
}

/** The part of a checkpoint its signature covers, as it was signed. */
export function checkpointBody(cp: AuditCheckpoint): string {
  return canonicalJson({ version: cp.version, eventCount: cp.eventCount, lastEventId: cp.lastEventId, headHash: cp.headHash, takenAt: cp.takenAt });
}

/** One signature checked against a set of public keys, with nothing but the keys. */
export function verifyDetached(body: string, signature: string, keys: Map<string, VerificationKey>):
  { result: 'unreadable' } | { result: 'unknown_key' | 'verified' | 'failed'; keyId: string } {
  const parsed = parseSignature(signature);
  if (!parsed) return { result: 'unreadable' };
  const key = keys.get(parsed.keyId);
  if (!key) return { result: 'unknown_key', keyId: parsed.keyId };
  try {
    // Ed25519 signs the message itself; ECDSA P-256 signs its SHA-256.
    const good = cryptoVerify(key.algorithm === 'ed25519' ? null : 'sha256', Buffer.from(body), createPublicKey(key.public_key_pem), parsed.signature);
    return { result: good ? 'verified' : 'failed', keyId: parsed.keyId };
  } catch {
    return { result: 'failed', keyId: parsed.keyId };
  }
}

/** Where the installation keeps each tenant's own checkpoints: `<dir>/tenants/<hash of the tenant id>/tenant-checkpoint-<number>-<time>.json`. */
export const TENANTS_DIR = 'tenants';
export const TENANT_CHECKPOINT_FILE = /^tenant-checkpoint-(\d{12})-(\d{8}T\d{6}Z)\.json$/;
export function tenantDirName(tenantId: string): string {
  return createHash('sha256').update(tenantId).digest('hex').slice(0, 32);
}

/** The part of a tenant's checkpoint its signature covers, as it was signed. */
export function tenantCheckpointBody(cp: TenantCheckpoint): string {
  return canonicalJson({ version: cp.version, kind: cp.kind, tenantId: cp.tenantId, tenantSeq: cp.tenantSeq, lastEventId: cp.lastEventId, takenAt: cp.takenAt });
}

/** The tenants' kept checkpoints under a directory: each signed, in its own tenant's directory, and never going back. */
function verifyKeptTenantCheckpoints(dir: string, keys: Map<string, VerificationKey>, signedWith: Set<string>, problems: string[]): { tenants: number; checkpoints: number } {
  let tenantDirs: string[];
  try { tenantDirs = readdirSync(join(dir, TENANTS_DIR)).sort(); } catch { return { tenants: 0, checkpoints: 0 }; }
  let checkpoints = 0;
  for (const tenantDir of tenantDirs) {
    const read: TenantCheckpoint[] = [];
    let names: string[];
    try { names = readdirSync(join(dir, TENANTS_DIR, tenantDir)).filter((n) => TENANT_CHECKPOINT_FILE.test(n)).sort(); } catch { problems.push(`${TENANTS_DIR}/${tenantDir}: cannot be read`); continue; }
    for (const name of names) {
      const where = `${TENANTS_DIR}/${tenantDir}/${name}`;
      let cp: Partial<TenantCheckpoint>;
      try { cp = JSON.parse(readFileSync(join(dir, TENANTS_DIR, tenantDir, name), 'utf8')) as Partial<TenantCheckpoint>; } catch { problems.push(`${where}: cannot be read as JSON`); continue; }
      if (!cp || cp.version !== 1 || cp.kind !== 'tenant' || typeof cp.tenantId !== 'string' || !Number.isInteger(cp.tenantSeq) || typeof cp.takenAt !== 'string' || typeof cp.signature !== 'string'
        || !(cp.lastEventId === null || typeof cp.lastEventId === 'string')) { problems.push(`${where}: is not a tenant checkpoint`); continue; }
      const [, number, stamp] = TENANT_CHECKPOINT_FILE.exec(name)!;
      if (Number(number) !== cp.tenantSeq || cp.takenAt.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z') !== stamp) problems.push(`${where}: the file's name does not say what the checkpoint inside says`);
      if (tenantDirName(cp.tenantId) !== tenantDir) problems.push(`${where}: is another tenant's checkpoint`);
      const signed = verifyDetached(tenantCheckpointBody(cp as TenantCheckpoint), cp.signature, keys);
      if (signed.result === 'unreadable') problems.push(`${where}: the signature cannot be read`);
      else if (signed.result === 'unknown_key') problems.push(`${where}: signed with a key that is not among the keys given (${signed.keyId.slice(0, 16)}...)`);
      else if (signed.result === 'verified') signedWith.add(signed.keyId);
      else problems.push(`${where}: the signature does not match: the checkpoint was changed after it was signed`);
      read.push(cp as TenantCheckpoint);
    }
    const ordered = [...read].sort((a, b) => a.tenantSeq - b.tenantSeq || a.takenAt.localeCompare(b.takenAt));
    for (let i = 1; i < ordered.length; i++) {
      const [earlier, later] = [ordered[i - 1]!, ordered[i]!];
      if (later.tenantSeq === earlier.tenantSeq && later.lastEventId !== earlier.lastEventId) problems.push(`${TENANTS_DIR}/${tenantDir}: two checkpoints at number ${later.tenantSeq} name different events`);
      if (later.tenantSeq > earlier.tenantSeq && later.takenAt < earlier.takenAt) problems.push(`${TENANTS_DIR}/${tenantDir}: the checkpoint at number ${later.tenantSeq} says it was taken before the one at ${earlier.tenantSeq}: a tenant's numbers do not go back`);
    }
    checkpoints += read.length;
  }
  return { tenants: tenantDirs.length, checkpoints };
}

export function verifyKeptCheckpoints(dir: string, trustedKeysFile?: string): KeptCheckpointsReport {
  const problems: string[] = [];
  const limits = ['This does not show that the ledger still holds what the checkpoints cover; check the ledger against the newest one for that (aegis audit --against <file>).'];
  let names: string[];
  try { names = readdirSync(dir).sort(); } catch {
    return { ok: false, checkpoints: 0, tenants: 0, tenantCheckpoints: 0, eventsCovered: null, oldest: null, newest: null, keys: { source: trustedKeysFile ? 'given' : 'directory', signedWith: [] }, problems: ['The directory cannot be read'], limits };
  }
  const keys = readVerificationKeys(trustedKeysFile ? [trustedKeysFile] : names.filter((n) => KEYS_FILE.test(n)).map((n) => join(dir, n)), problems);
  if (!trustedKeysFile) limits.push('The public keys were read from the same directory as the checkpoints: whoever can write there can replace both. Compare the key ids below with ones obtained another way, or give the keys with --trusted-keys.');
  if (keys.size === 0) problems.push('No usable public key was found');

  const signedWith = new Set<string>();
  const read: AuditCheckpoint[] = [];
  for (const name of names.filter((n) => CHECKPOINT_FILE.test(n))) {
    let cp: Partial<AuditCheckpoint>;
    try { cp = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Partial<AuditCheckpoint>; } catch { problems.push(`${name}: cannot be read as JSON`); continue; }
    if (!cp || cp.version !== 1 || !Number.isInteger(cp.eventCount) || typeof cp.headHash !== 'string' || typeof cp.takenAt !== 'string' || typeof cp.signature !== 'string'
      || !(cp.lastEventId === null || typeof cp.lastEventId === 'string')) { problems.push(`${name}: is not an audit checkpoint`); continue; }
    const [, count, stamp] = CHECKPOINT_FILE.exec(name)!;
    if (Number(count) !== cp.eventCount || cp.takenAt.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z') !== stamp) problems.push(`${name}: the file's name does not say what the checkpoint inside says`);
    const signed = verifyDetached(checkpointBody(cp as AuditCheckpoint), cp.signature, keys);
    if (signed.result === 'unreadable') problems.push(`${name}: the signature cannot be read`);
    else if (signed.result === 'unknown_key') problems.push(`${name}: signed with a key that is not among the keys given (${signed.keyId.slice(0, 16)}...)`);
    else if (signed.result === 'verified') signedWith.add(signed.keyId);
    else problems.push(`${name}: the signature does not match: the checkpoint was changed after it was signed`);
    read.push(cp as AuditCheckpoint);
  }
  // In order of what they cover: time must not run backwards, and two that cover the same number of events must agree.
  const ordered = [...read].sort((a, b) => a.eventCount - b.eventCount || a.takenAt.localeCompare(b.takenAt));
  for (let i = 1; i < ordered.length; i++) {
    const [earlier, later] = [ordered[i - 1]!, ordered[i]!];
    if (later.eventCount === earlier.eventCount && (later.headHash !== earlier.headHash || later.lastEventId !== earlier.lastEventId)) {
      problems.push(`Two checkpoints cover ${later.eventCount} event(s) and name different last events: the ledger they were taken of was not the same`);
    }
    if (later.eventCount > earlier.eventCount && later.takenAt < earlier.takenAt) {
      problems.push(`The checkpoint of ${later.eventCount} event(s) says it was taken before the one of ${earlier.eventCount}: a ledger does not shrink`);
    }
  }
  if (read.length === 0 && !problems.some((p) => p.includes('checkpoint'))) problems.push('No checkpoint was found in the directory');
  const tenantsKept = verifyKeptTenantCheckpoints(dir, keys, signedWith, problems);
  const times = read.map((c) => c.takenAt).sort();
  return {
    ok: problems.length === 0, checkpoints: read.length, tenants: tenantsKept.tenants, tenantCheckpoints: tenantsKept.checkpoints,
    eventsCovered: ordered.length > 0 ? ordered[ordered.length - 1]!.eventCount : null, oldest: times[0] ?? null, newest: times[times.length - 1] ?? null,
    keys: { source: trustedKeysFile ? 'given' : 'directory', signedWith: [...signedWith].sort() }, problems, limits,
  };
}
