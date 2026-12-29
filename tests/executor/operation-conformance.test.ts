/**
 * Enterprise M4: the conformance check for declared operations, run over the
 * documented example declaration. Loopback only; no real provider.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, readFileSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, runMigrations } from '../../src/core/database.js';
import { checkOperationConformance, conformanceLines } from '../helpers/operation-conformance.js';

const dbPath = join(tmpdir(), `aegis-conformance-${randomUUID()}.db`);
const example = () => JSON.parse(readFileSync(join(__dirname, '../../docs/enterprise/samples/connector-operations.example.json'), 'utf8')) as { operations: Array<Record<string, unknown>> };

beforeAll(() => {
  process.env['DATABASE_PATH'] = dbPath;
  resetConfig();
  runMigrations();
});
afterAll(() => {
  closeDatabase();
  if (existsSync(dbPath)) unlinkSync(dbPath);
  delete process.env['DATABASE_PATH'];
  resetConfig();
});

describe('the conformance check for declared operations', () => {
  it('finds nothing wrong with how the documented example is handled', async () => {
    const results = await checkOperationConformance(example());
    expect(conformanceLines(results.filter((r) => r.result === 'fail'))).toEqual([]);
    expect(conformanceLines(results)).toEqual([
      'PASS inventory.get_item: one request, to the declared destination, carrying only what is declared',
      'PASS inventory.get_item: a parameter that is not declared is refused before anything is sent',
      'SKIP inventory.get_item: the declared fixed headers are sent as declared (the operation declares no fixed headers)',
      'PASS inventory.get_item: a path value cannot leave its segment',
      'PASS inventory.get_item: an answer that is not 2xx fails the step',
      'SKIP inventory.get_item: a 2xx answer that does not meet the success condition fails the step (the operation declares no success condition: any 2xx answer completes it)',
      'SKIP inventory.get_item: the credential is sent where declared and is not in what comes back (the operation declares no credential)',
      'PASS inventory.get_item: a read whose answer is lost is a failure, not an unknown outcome',
      'PASS orders.add_note: one request, to the declared destination, carrying only what is declared',
      'PASS orders.add_note: a parameter that is not declared is refused before anything is sent',
      'SKIP orders.add_note: the declared fixed headers are sent as declared (the operation declares no fixed headers)',
      'SKIP orders.add_note: a path value cannot leave its segment (the operation has no string parameter in its path)',
      'PASS orders.add_note: an answer that is not 2xx fails the step',
      'PASS orders.add_note: a 2xx answer that does not meet the success condition fails the step',
      'PASS orders.add_note: the credential is sent where declared and is not in what comes back',
      'PASS orders.add_note: a write whose answer is lost is sent once and holds the workflow',
      'PASS orders.add_note: a write whose answer is lost is sent once and holds the workflow, also when the plan does not label the step as a write',
      'SKIP orders.add_note: the declared receipt is kept with the attempt, and nothing else of the answer is (the operation declares no receipt)',
      'PASS orders.add_note: the declared verify read can confirm a write whose answer was lost',
      'PASS orders.get_note: one request, to the declared destination, carrying only what is declared',
      'PASS orders.get_note: a parameter that is not declared is refused before anything is sent',
      'SKIP orders.get_note: the declared fixed headers are sent as declared (the operation declares no fixed headers)',
      'PASS orders.get_note: a path value cannot leave its segment',
      'PASS orders.get_note: an answer that is not 2xx fails the step',
      'PASS orders.get_note: a 2xx answer that does not meet the success condition fails the step',
      'PASS orders.get_note: the credential is sent where declared and is not in what comes back',
      'PASS orders.get_note: a read whose answer is lost is a failure, not an unknown outcome',
    ]);
  });

  it('reports what it could not check, and an operation whose pattern it cannot satisfy is skipped, not passed', async () => {
    const odd = { operations: [{ ...example().operations[0]!, parameters: { itemId: { type: 'string', in: 'path', pattern: 'ZQ[0-9]{12}X' } } }] };
    expect(conformanceLines(await checkOperationConformance(odd))).toEqual([
      'SKIP inventory.get_item: every check (no example value was found for parameter itemId; its pattern is not one this check can satisfy)',
    ]);
  });

  it('checks a declared receipt', async () => {
    const withReceipt = example();
    Object.assign(withReceipt.operations.find((o) => o['id'] === 'orders.add_note')!, { receipt: { field: 'result.noteId' } });
    const lines = conformanceLines(await checkOperationConformance(withReceipt));
    expect(lines.filter((l) => l.startsWith('FAIL'))).toEqual([]);
    expect(lines).toContain('PASS orders.add_note: the declared receipt is kept with the attempt, and nothing else of the answer is');
  });

  it('leaves the environment as it found it', async () => {
    const keys = ['AEGIS_CONNECTOR_OPERATIONS_FILE', 'AEGIS_CONNECTOR_SECRETS_DIR', 'SANDBOX_ALLOW_LOCALHOST'];
    const before = keys.map((k) => process.env[k]);
    await checkOperationConformance(example());
    expect(keys.map((k) => process.env[k])).toEqual(before);
  });
});
