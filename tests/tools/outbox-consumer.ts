/**
 * Used by tests/workflow/outbox-several-processes.test.ts: one process that
 * takes outbox rows and records each in a test table, once.
 *   tsx tests/tools/outbox-consumer.ts <name> <start at, ms since the epoch>
 * OUTBOX_HANG_AT=<n>: after taking its nth row, say so on stdout and wait to
 * be killed, holding the row. OUTBOX_LEASE_MS: the lease, default 500.
 */
process.env['LOG_LEVEL'] ??= 'fatal';

async function main(): Promise<void> {
  const [name, startAt] = [process.argv[2]!, Number(process.argv[3] ?? '0')];
  const hangAt = Number(process.env['OUTBOX_HANG_AT'] ?? '0');
  const leaseMs = Number(process.env['OUTBOX_LEASE_MS'] ?? '500');
  const { execute } = await import('../../src/core/database.js');
  const { consumeOnce, drainOutbox, outboxBacklog } = await import('../../src/workflow/outbox.js');
  while (Date.now() < startAt) await new Promise((resolve) => setTimeout(resolve, 1));
  let taken = 0;
  while (outboxBacklog().undelivered > 0) {
    await drainOutbox(name, async (event) => {
      taken += 1;
      if (taken === hangAt) {
        process.stdout.write(`hanging ${event.id}\n`);
        // Stays alive, holding the row, until the test kills it.
        await new Promise((resolve) => setTimeout(resolve, 600_000));
      }
      await new Promise((resolve) => setTimeout(resolve, 1));
      consumeOnce('test-consumer', event, () => {
        execute('INSERT INTO test_consumed (outbox_id, workflow_id, seq, consumer, attempt) VALUES (?, ?, ?, ?, ?)', [event.id, event.workflowId, event.seq, name, event.attempt]);
      });
    }, { leaseMs, limit: 50 });
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

main().then(() => process.exit(0), (error: unknown) => {
  console.error(error instanceof Error ? error.message : 'the consumer failed');
  process.exit(1);
});

// A module of its own, so that its names are not shared with the other tools when they are type-checked together.
export {};
