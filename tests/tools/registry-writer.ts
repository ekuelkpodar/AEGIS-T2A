/**
 * Used by tests/release/registry-several-processes.test.ts: one process that
 * appends registry events for one tenant, each in its own transaction, as
 * the registry does when it records a change.
 *   tsx tests/tools/registry-writer.ts <tenant> <name> <count> <start at, ms since the epoch>
 */
process.env['LOG_LEVEL'] ??= 'fatal';

async function main(): Promise<void> {
  const [tenant, name, count, startAt] = [process.argv[2]!, process.argv[3]!, Number(process.argv[4]), Number(process.argv[5] ?? '0')];
  const { setKeystore } = await import('../../src/core/crypto.js');
  const { bootstrapKeystore } = await import('../../src/core/keystore.js');
  const { transaction } = await import('../../src/core/database.js');
  const { recordRegistryEvent } = await import('../../src/release/registry.js');
  setKeystore(bootstrapKeystore({ nodeEnv: 'test', dir: process.env['AEGIS_KEYSTORE_DIR']!, kekHex: process.env['AEGIS_KEK']!, profile: 'ed25519' }).keystore);
  while (Date.now() < startAt) await new Promise((resolve) => setTimeout(resolve, 1));
  for (let i = 0; i < count; i++) {
    transaction(() => recordRegistryEvent(tenant, 'test.note', { id: name, type: 'host' }, `${name}-${i}`, { i }, new Date().toISOString()));
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

main().then(() => process.exit(0), (error: unknown) => {
  console.error(error instanceof Error ? error.message : 'the writer failed');
  process.exit(1);
});

// A module of its own, so that its names are not shared with the other tools when they are type-checked together.
export {};
