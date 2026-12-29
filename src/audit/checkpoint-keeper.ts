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
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { componentLogger } from '../core/logger.js';
import { getMetricsRegistry } from '../observability/metrics.js';
import { checkAgainstCheckpoint, takeAuditCheckpoint, type AuditCheckpoint } from './checkpoint.js';

const logger = componentLogger('audit-checkpoints');
const FILE = /^audit-checkpoint-(\d{12})-\d{8}T\d{6}Z\.json$/;

export type KeepResult =
  | { outcome: 'kept'; file: string; eventCount: number }
  | { outcome: 'nothing_new'; eventCount: number }
  | { outcome: 'ledger_does_not_hold'; against: string; problems: string[] }
  | { outcome: 'failed'; code: 'directory_unusable' | 'kept_checkpoint_unreadable' | 'write_failed' };

/** The kept checkpoint that covers the most events, by file name; the name carries the count so that no file need be trusted to find it. */
function newestKept(dir: string): string | null {
  const names = readdirSync(dir).filter((name) => FILE.test(name)).sort();
  return names.length > 0 ? names[names.length - 1]! : null;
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
  return { outcome: 'kept', file, eventCount: checkpoint.eventCount };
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
