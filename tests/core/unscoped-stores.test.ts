/**
 * Enterprise M2: the knowledge, memory and ontology stores have no tenant
 * column. That is safe only because nothing in the running application
 * reads or writes them. This test fails the moment a route, job or prompt
 * starts using one, so the store gets a tenant before it gets a caller.
 * See docs/enterprise/tenant-isolation.md.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const SRC = join(__dirname, '..', '..', 'src');
const UNSCOPED = ['knowledge', 'memory', 'ontology'];
// Pure helpers with no stored data, used elsewhere for text matching.
const ALLOWED = new Set(['knowledge/tokenize', 'knowledge/vector']);

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : path.endsWith('.ts') ? [path] : [];
  });
}

describe('stores without a tenant', () => {
  it('are not used by anything outside their own folders', () => {
    const uses: string[] = [];
    for (const file of sources(SRC)) {
      const rel = relative(SRC, file).split(sep).join('/');
      if (UNSCOPED.some((dir) => rel.startsWith(`${dir}/`))) continue;
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(/(?:from\s+|import\(\s*|require\(\s*)['"]((?:\.\.?\/)+)((?:knowledge|memory|ontology)(?:\/[\w-]+)?)(?:\.js)?['"]/g)) {
        const target = match[2]!;
        // `../memory` from src/core would be src/memory only one level up; resolve to be exact.
        const resolved = relative(SRC, join(file, '..', match[1]!, target)).split(sep).join('/');
        if (UNSCOPED.some((dir) => resolved === dir || resolved.startsWith(`${dir}/`)) && !ALLOWED.has(resolved)) uses.push(`${rel} -> ${resolved}`);
      }
    }
    expect(uses).toEqual([]);
  });

  it('still have no tenant column (update tenant-isolation.md when this changes)', () => {
    const schema = readFileSync(join(SRC, 'core', 'database.ts'), 'utf8');
    for (const table of ['knowledge_documents', 'memory_entries', 'ontology_instances']) {
      const start = schema.indexOf(`CREATE TABLE IF NOT EXISTS ${table} (`);
      expect(start, table).toBeGreaterThan(-1);
      expect(schema.slice(start, schema.indexOf(');', start)), table).not.toMatch(/tenant_id/);
    }
  });
});
