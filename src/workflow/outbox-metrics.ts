/**
 * The first consumer of the workflow outbox: it counts each change of a
 * workflow's status on the metrics page, whichever process made the change
 * (this server, a second instance, a command-line cancel).
 *
 * A row is counted by the one process that took it. With several servers
 * the counts add up across them; a server that stops between counting a
 * row and reporting it leaves the row to be counted by another, so a count
 * can be one high per such stop and is never low for a delivered row.
 */
import { randomUUID } from 'node:crypto';
import { componentLogger } from '../core/logger.js';
import { getMetricsRegistry } from '../observability/metrics.js';
import { drainOutbox, outboxBacklog, purgeDeliveredOutbox } from './outbox.js';

const logger = componentLogger('workflow-outbox');

/** The statuses a workflow can have. Any other value is counted as `other`, so the label cannot grow without bound. */
const STATUSES = new Set(['pending', 'running', 'paused', 'completed', 'failed', 'cancelled', 'compensating']);
export const OUTBOX_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface OutboxMetricsConsumer {
  /** Take and count what waits now. Never throws; a failure is counted and logged without row contents. */
  tick(): Promise<void>;
  /** Stop the timer and wait for a tick in progress. */
  stop(): Promise<void>;
}

/** Set the two backlog gauges from the stored rows. Called when the metrics page is read. */
export function setOutboxGauges(now: Date = new Date()): void {
  const backlog = outboxBacklog(now);
  const metrics = getMetricsRegistry();
  metrics.set('aegis_workflow_outbox_undelivered', backlog.undelivered);
  metrics.set('aegis_workflow_outbox_oldest_seconds', backlog.oldestSeconds);
}

export function startOutboxMetricsConsumer(options: { intervalMs?: number; purgeEveryTicks?: number; retentionMs?: number; now?: () => Date; timer?: boolean } = {}): OutboxMetricsConsumer {
  const owner = `metrics-${process.pid}-${randomUUID().slice(0, 8)}`;
  const now = options.now ?? (() => new Date());
  const purgeEvery = options.purgeEveryTicks ?? 3600;
  let ticks = 0;
  let running: Promise<void> | null = null;

  const once = async (): Promise<void> => {
    try {
      await drainOutbox(owner, (event) => {
        const status = typeof event.payload['status'] === 'string' && STATUSES.has(event.payload['status']) ? event.payload['status'] : 'other';
        getMetricsRegistry().incLabelled('aegis_workflow_status_changes_total', { status });
      }, { topic: 'workflow.status', limit: 500, now });
      if (++ticks % purgeEvery === 0) purgeDeliveredOutbox(new Date(now().getTime() - (options.retentionMs ?? OUTBOX_RETENTION_MS)));
    } catch (error) {
      getMetricsRegistry().inc('aegis_workflow_outbox_consumer_errors_total', 1);
      logger.warn({ error: error instanceof Error ? error.name : 'unknown' }, 'The outbox consumer could not take rows');
    }
  };
  // One tick at a time: a tick that outlasts the interval is not joined by a second one.
  const tick = (): Promise<void> => (running ??= once().finally(() => { running = null; }));
  const timer = options.timer === false ? null : setInterval(() => { void tick(); }, options.intervalMs ?? 1000);
  timer?.unref();
  return {
    tick,
    stop: async () => {
      if (timer) clearInterval(timer);
      await running;
    },
  };
}
