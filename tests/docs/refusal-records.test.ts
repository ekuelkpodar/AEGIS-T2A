/**
 * docs/enterprise/refusal-records.md names event types and codes. Each one
 * must be a text the source still uses, so the page cannot keep naming a
 * record the software no longer writes. What each record holds is tested
 * where the page says; this only keeps the page and the source together.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..');
const page = readFileSync(join(ROOT, 'docs', 'enterprise', 'refusal-records.md'), 'utf8');

function sourceText(dir: string): string {
  return readdirSync(dir).map((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceText(path);
    return name.endsWith('.ts') ? readFileSync(path, 'utf8') : '';
  }).join('\n');
}
const source = sourceText(join(ROOT, 'src'));

/** The cells of every table row under a heading, without the header and rule rows. */
function rows(heading: string): string[][] {
  const section = page.slice(page.indexOf(`## ${heading}`)).split('\n## ')[0]!;
  return section.split('\n').filter((line) => line.startsWith('| ') && !line.startsWith('| ---'))
    .map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim())).slice(1);
}
const ticked = (cell: string) => [...cell.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]!);
/** Used in the source as a quoted text, or as the value of the in-progress constant. */
const used = (text: string) => source.includes(`'${text}'`);

describe('docs/enterprise/refusal-records.md', () => {
  const ledger = rows('Refusals kept in the audit ledger');
  const operation = [...rows('Refusals kept on a governed operation'), ...rows('Refusals kept on the tenant registry\'s record')];
  const counted = rows('Refusals that are counted only');

  it('has the rows it is meant to have', () => {
    expect([ledger.length, operation.length, counted.length]).toEqual([32, 11 + 15, 8]);
    for (const row of [...ledger, ...operation]) expect(row, row.join(' | ')).toHaveLength(5);
    for (const row of counted) expect(row, row.join(' | ')).toHaveLength(3);
  });

  it('names only event types the source writes', () => {
    const types = new Set([...ledger, ...operation].flatMap((row) => ticked(row[3]!)));
    expect(types.size).toBeGreaterThan(10);
    for (const type of types) expect(used(type), type).toBe(true);
  });

  it('names only codes and reasons the source uses', () => {
    const codes = new Set([...[...ledger, ...operation].flatMap((row) => ticked(row[4]!)), ...counted.flatMap((row) => ticked(row[2]!))]);
    expect(codes.size).toBeGreaterThan(40);
    for (const code of codes) expect(used(code), code).toBe(true);
  });

  it('names test files that exist', () => {
    const files = [...page.matchAll(/`(tests\/[a-z0-9/.-]+\.test\.ts)`/g)].map((m) => m[1]!);
    expect(files.length).toBeGreaterThan(6);
    for (const file of files) expect(statSync(join(ROOT, file)).isFile(), file).toBe(true);
  });
});
