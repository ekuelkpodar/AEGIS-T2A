/**
 * Keeps signed checkpoints of the audit ledger in a directory, on a timer
 * (Enterprise M5: "independently retained signed checkpoints").
 *
 * Each round first checks the ledger against the newest checkpoint already
 * kept. If the ledger no longer holds what that checkpoint covers, the round
 * says so (log and metrics) and keeps NO new checkpoint: one taken of a
 * shortened ledger would later vouch for it.
 *
 * The directory is only as independent as where it is put. On the same disk
 * as the database it guards against a mistake, not against someone who can
 * write both; a mount that this process can add to and not change is what
 * makes it independent.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getKeystore } from '../core/crypto.js';
import { componentLogger } from '../core/logger.js';
import { getMetricsRegistry } from '../observability/metrics.js';
import { queryAll } from '../core/database.js';
import { checkAgainstCheckpoint, takeAuditCheckpoint, takeTenantCheckpoint, type AuditCheckpoint } from './checkpoint.js';
import { CHECKPOINT_FILE as FILE, TENANT_CHECKPOINT_FILE, TENANTS_DIR, tenantDirName } from './checkpoint-verify.js';

const logger = componentLogger('audit-checkpoints');

export type KeepResult =
  | { outcome: 'kept'; file: string; eventCount: number; tenantCheckpoints: number }
  | { outcome: 'nothing_new'; eventCount: number }
  | { outcome: 'ledger_does_not_hold'; against: string; problems: string[] }
  | { outcome: 'failed'; code: 'directory_unusable' | 'kept_checkpoint_unreadable' | 'write_failed' };

/** The kept checkpoint that covers the most events, by file name; the name carries the count so that no file need be trusted to find it. */
function newestKept(dir: string): string | null {
  const names = readdirSync(dir).filter((name) => FILE.test(name)).sort();
  return names.length > 0 ? names[names.length - 1]! : null;
}

/**
 * For each tenant whose numbers have moved since its last kept checkpoint, one more, in a directory of that
 * tenant's own (named by a hash of the tenant's id, which can hold any character). Returns how many were kept.
 * One that cannot be written is left for the next round: the checkpoint of the whole ledger is already kept.
 */
function keepTenantCheckpoints(dir: string, now: Date): number {
  let kept = 0;
  const tenants = queryAll<{ tenant_id: string; top: number }>('SELECT tenant_id, MAX(tenant_seq) AS top FROM audit_events WHERE tenant_seq IS NOT NULL GROUP BY tenant_id');
  for (const { tenant_id: tenantId, top } of tenants) {
    try {
      const own = join(dir, TENANTS_DIR, tenantDirName(tenantId));
      mkdirSync(own, { recursive: true, mode: 0o750 });
      const names = readdirSync(own).filter((name) => TENANT_CHECKPOINT_FILE.test(name)).sort();
      const covered = names.length > 0 ? Number(TENANT_CHECKPOINT_FILE.exec(names[names.length - 1]!)![1]) : 0;
      if (top <= covered) continue;
      const checkpoint = takeTenantCheckpoint(tenantId, now);
      const stamp = checkpoint.takenAt.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
      writeFileSync(join(own, `tenant-checkpoint-${String(checkpoint.tenantSeq).padStart(12, '0')}-${stamp}.json`), `${JSON.stringify(checkpoint, null, 2)}\n`, { flag: 'wx', mode: 0o640 });
      kept++;
    } catch {
      logger.error('A tenant\'s audit checkpoint could not be kept; the next round tries again');
    }
  }
  return kept;
}

/** One round: check against the newest kept checkpoint, then keep a new one if the ledger has grown. */
export function keepAuditCheckpoint(dir: string, now: Date = new Date()): KeepResult {
  let newest: string | null;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o750 });
    newest = newestKept(dir);
  } catch {
    return { outcome: 'failed', code: 'directory_unusable' };
  }
  let covered = -1;
  if (newest) {
    let kept: unknown;
    try { kept = JSON.parse(readFileSync(join(dir, newest), 'utf8')); } catch { return { outcome: 'failed', code: 'kept_checkpoint_unreadable' }; }
    const check = checkAgainstCheckpoint(kept);
    if (!check.holds) return { outcome: 'ledger_does_not_hold', against: newest, problems: check.problems };
    covered = (kept as AuditCheckpoint).eventCount;
  }
  const checkpoint = takeAuditCheckpoint(now);
  if (checkpoint.eventCount === covered) return { outcome: 'nothing_new', eventCount: covered };
  const stamp = checkpoint.takenAt.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const file = `audit-checkpoint-${String(checkpoint.eventCount).padStart(12, '0')}-${stamp}.json`;
  try {
    // Never over a file that is there: a kept checkpoint is not rewritten.
    writeFileSync(join(dir, file), `${JSON.stringify(checkpoint, null, 2)}\n`, { flag: 'wx', mode: 0o640 });
  } catch {
    return { outcome: 'failed', code: 'write_failed' };
  }
  // Beside it, the public keys a reader needs to check the signatures without this installation's key store.
  // Named by their content, so a set already there is left as it is and a changed set (a rotation) is added.
  try {
    const keys = `${JSON.stringify(getKeystore().verificationKeys(), null, 2)}\n`;
    writeFileSync(join(dir, `verification-keys-${createHash('sha256').update(keys).digest('hex').slice(0, 12)}.json`), keys, { flag: 'wx', mode: 0o640 });
  } catch { /* already there, or not writable: the checkpoint itself is kept */ }
  return { outcome: 'kept', file, eventCount: checkpoint.eventCount, tenantCheckpoints: keepTenantCheckpoints(dir, now) };
}

export interface CheckpointKeeper {
  /** One round now. Never throws. */
  tick(): KeepResult;
  stop(): void;
}

/** Starts keeping checkpoints in `dir` every `intervalMinutes`, with a first round at once. */
export function startAuditCheckpointKeeper(dir: string, intervalMinutes: number, options: { timer?: boolean; now?: () => Date } = {}): CheckpointKeeper {
  const metrics = getMetricsRegistry();
  const tick = (): KeepResult => {
    let result: KeepResult;
    try { result = keepAuditCheckpoint(dir, options.now?.() ?? new Date()); } catch { result = { outcome: 'failed', code: 'write_failed' }; }
    metrics.incLabelled('aegis_audit_checkpoint_rounds_total', { outcome: result.outcome });
    if (result.outcome === 'ledger_does_not_hold') {
      metrics.set('aegis_audit_checkpoint_ledger_holds', 0);
      logger.error({ against: result.against, problems: result.problems }, 'The audit ledger no longer holds what a kept checkpoint covers; no new checkpoint was kept');
    } else if (result.outcome === 'failed') {
      logger.error({ code: result.code }, 'An audit checkpoint could not be kept');
    } else {
      metrics.set('aegis_audit_checkpoint_ledger_holds', 1);
      metrics.set('aegis_audit_checkpoint_events_covered', result.eventCount);
    }
    return result;
  };
  tick();
  const timer = options.timer === false ? null : setInterval(tick, intervalMinutes * 60_000);
  timer?.unref();
  return { tick, stop: () => { if (timer) clearInterval(timer); } };
}
