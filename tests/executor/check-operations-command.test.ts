/**
 * The command that runs the conformance check on a declaration file
 * (`npm run conformance:operations -- <file>`), called here as a function.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { checkOperationsFile } from '../tools/check-operations.js';

const samples = join(__dirname, '../../docs/enterprise/samples');
const scratch = mkdtempSync(join(tmpdir(), 'aegis-check-ops-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe('checking a declaration file', () => {
  it.each([
    ['connector-operations.example.json', '20 passed, 0 failed, 7 did not apply'],
    ['github-operations.example.json', '14 passed, 0 failed, 2 did not apply'],
    ['servicenow-operations.example.json', '23 passed, 0 failed, 4 did not apply'],
    ['slack-operations.example.json', '8 passed, 0 failed, 3 did not apply'],
  ])('%s: no check fails, and the counts are the ones the documentation gives', async (file, summary) => {
    const before = process.env['DATABASE_PATH'];
    const { exitCode, lines } = await checkOperationsFile(join(samples, file));
    expect(lines.filter((l) => l.startsWith('FAIL'))).toEqual([]);
    expect([exitCode, lines[lines.length - 1]]).toEqual([0, summary]);
    // It leaves the environment as it found it.
    expect(process.env['DATABASE_PATH']).toBe(before);
  });

  it('a file that is not a valid declaration, or not there, is exit code 2 with the reason and nothing is run', async () => {
    const bad = join(scratch, 'bad.json');
    writeFileSync(bad, JSON.stringify({ operations: [{ id: 'x' }] }));
    const invalid = await checkOperationsFile(bad);
    expect(invalid.exitCode).toBe(2);
    expect(invalid.lines).toEqual([expect.stringMatching(/^Not a valid declaration: .*operations\.0\.id/)]);
    expect((await checkOperationsFile(join(scratch, 'missing.json'))).exitCode).toBe(2);
    writeFileSync(bad, '{ not json');
    expect((await checkOperationsFile(bad)).exitCode).toBe(2);
  });

  it('is what the package script runs', () => {
    const scripts = (JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;
    expect(scripts['conformance:operations']).toBe('tsx tests/tools/check-operations.ts');
  });
});
