/**
 * Run the conformance check on a declaration file:
 *
 *   npm run -s conformance:operations -- path/to/operations.json
 *
 * Every request goes to a stand-in on this machine; nothing is sent to the
 * origins the file declares, and no credential is read. It uses a database
 * file of its own in the temporary directory and removes it afterwards.
 * Exit code 0 when no check failed, 1 when one did, 2 when the file could
 * not be read or is not a valid declaration.
 */
import { randomUUID } from 'crypto';
import { existsSync, readFileSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';

export async function checkOperationsFile(file: string): Promise<{ exitCode: 0 | 1 | 2; lines: string[] }> {
  // Loaded here, not at the top: the logger takes its level when it is first loaded, and the command sets it first.
  const { resetConfig } = await import('../../src/core/config.js');
  const { closeDatabase, runMigrations } = await import('../../src/core/database.js');
  const { parseNamedOperations } = await import('../../src/executor/named-operations.js');
  const { checkOperationConformance, conformanceLines } = await import('../helpers/operation-conformance.js');
  let declaration: unknown;
  try {
    declaration = JSON.parse(readFileSync(file, 'utf8'));
    parseNamedOperations(declaration);
  } catch (error) {
    return { exitCode: 2, lines: [`Not a valid declaration: ${error instanceof Error ? error.message : 'unreadable'}`] };
  }
  const dbPath = join(tmpdir(), `aegis-conformance-${randomUUID()}.db`);
  const before = process.env['DATABASE_PATH'];
  process.env['DATABASE_PATH'] = dbPath;
  resetConfig();
  try {
    runMigrations();
    const results = await checkOperationConformance(declaration);
    const count = (result: string) => results.filter((r) => r.result === result).length;
    const lines = [...conformanceLines(results), `${count('pass')} passed, ${count('fail')} failed, ${count('skip')} did not apply`];
    return { exitCode: count('fail') > 0 ? 1 : 0, lines };
  } finally {
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
    if (before === undefined) delete process.env['DATABASE_PATH']; else process.env['DATABASE_PATH'] = before;
    resetConfig();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Only the result is of interest here; the application's own log lines would bury it.
  process.env['LOG_LEVEL'] ??= 'fatal';
  const file = process.argv[2];
  if (!file) {
    console.error('usage: npm run -s conformance:operations -- <declaration.json>');
    process.exit(2);
  }
  checkOperationsFile(file).then(({ exitCode, lines }) => {
    for (const line of lines) console.log(line);
    process.exit(exitCode);
  }, (error: unknown) => {
    console.error(error instanceof Error ? error.message : 'the check could not run');
    process.exit(2);
  });
}
