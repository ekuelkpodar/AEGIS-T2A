/**
 * Used by tests/audit/two-processes.test.ts: one process that writes a
 * number of audit events to the database named in DATABASE_PATH.
 *   tsx tests/tools/audit-writer.ts <name> <count> [<start at, ms since the epoch>]
 * WRITER_TENANT=<id>: the events are that tenant's.
 * With a start time it gets ready first and begins writing at that moment, so two writers overlap.
 */
process.env['LOG_LEVEL'] ??= 'fatal';

async function main(): Promise<void> {
  const [name, count] = [process.argv[2] ?? 'writer', Number(process.argv[3] ?? '1')];
  // Loaded here so that the log level above is set before the logger is.
  const { AuditLedger } = await import('../../src/audit/index.js');
  const { ActorType, EventType } = await import('../../src/core/types.js');
  // The persisted keystore the test created, as the application's own start does: not a key of this process alone.
  const { setKeystore } = await import('../../src/core/crypto.js');
  const { bootstrapKeystore } = await import('../../src/core/keystore.js');
  setKeystore(bootstrapKeystore({ nodeEnv: 'test', dir: process.env['AEGIS_KEYSTORE_DIR']!, kekHex: process.env['AEGIS_KEK']!, profile: 'ed25519' }).keystore);
  const ledger = new AuditLedger();
  await ledger.initialize();
  const startAt = Number(process.argv[4] ?? '0');
  while (Date.now() < startAt) await new Promise((resolve) => setTimeout(resolve, 1));
  for (let i = 0; i < count; i++) {
    await ledger.record({ eventType: EventType.APPROVAL_GRANTED, workflowId: 'wfl-procs', actorId: `${name}-${i}`, actorType: ActorType.USER, action: 'approve_workflow', inputs: { i }, ...(process.env['WRITER_TENANT'] ? { tenantId: process.env['WRITER_TENANT'] } : {}), success: true });
    // Let the other writer in: a tight loop would keep taking the write lock back before a waiting process wakes.
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

main().then(() => process.exit(0), (error: unknown) => {
  console.error(error instanceof Error ? error.message : 'the writer failed');
  process.exit(1);
});

// A module of its own, so that its names are not shared with the other tools when they are type-checked together.
export {};
