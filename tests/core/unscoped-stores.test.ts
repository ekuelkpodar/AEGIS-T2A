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

/**
 * Tables that hang off a workflow or plan and carry no tenant of their own.
 * They are safe only while every query reaches them by an id that was handed
 * out through a tenant-scoped record, never by listing. This pins every
 * query on them: a new one fails here until it is looked at and added.
 */
describe('tables reached only by id', () => {
  const TABLES = ['step_executions', 'approvals', 'idempotency_keys', 'ephemeral_credentials', 'simulations'];
  const EXPECTED = [
    // No tenant data in the answer: counts for the whole installation, with no caller today.
    "secrets/index.ts: SELECT COUNT(*) as count FROM ephemeral_credentials",
    "secrets/index.ts: SELECT COUNT(*) as count FROM ephemeral_credentials WHERE expires_at <= ?",
    "secrets/index.ts: SELECT COUNT(*) as count FROM ephemeral_credentials WHERE revoked = 0 AND expires_at > ?",
    "secrets/index.ts: SELECT COUNT(*) as count FROM ephemeral_credentials WHERE revoked = 1",
    // Housekeeping by expiry, for every tenant alike.
    // The scan for secret-looking error text: every tenant's rows, for the installation's operator at the command
    // line only (no route reaches it), and it gives out row ids, never a row's content.
    "audit/secret-scan.ts: SELECT s.execution_id AS id, s.error, w.status FROM step_executions s LEFT JOIN workflows w ON w.workflow_id = s.workflow_id WHERE s.error IS NOT NULL ORDER BY s.execution_id",
    // The correction of such text, one row by its id, and only if its text is still what was read.
    "audit/secret-scan.ts: UPDATE step_executions SET error = ? WHERE execution_id = ? AND error = ?",
    "secrets/index.ts: DELETE FROM ephemeral_credentials WHERE expires_at < ?",
    // By the id of one credential, or of one workflow.
    "secrets/index.ts: SELECT * FROM ephemeral_credentials WHERE credential_id = ?",
    "secrets/index.ts: UPDATE ephemeral_credentials SET revoked = 1 WHERE credential_id = ?",
    "secrets/index.ts: UPDATE ephemeral_credentials SET revoked = 1 WHERE workflow_id = ? AND revoked = 0",
    // By the id of one simulation; the API checks the tenant of its plan.
    "simulation/index.ts: SELECT * FROM simulations WHERE simulation_id = ?",
    "workflow/index.ts: SELECT status, inputs, outputs, error, duration_ms, cost_incurred FROM step_executions WHERE workflow_id = ? AND step_id = ? ORDER BY rowid DESC LIMIT 1",
  ].sort();

  it('are queried only in the ways listed here', () => {
    const found: string[] = [];
    const pattern = new RegExp(`'((?:SELECT[^']*?\\bFROM|DELETE\\s+FROM|UPDATE)\\s+(?:${TABLES.join('|')})\\b[^']*)'`, 'g');
    for (const file of sources(SRC)) {
      const rel = relative(SRC, file).split(sep).join('/');
      if (rel === 'core/database.ts') continue;
      for (const match of readFileSync(file, 'utf8').matchAll(pattern)) found.push(`${rel}: ${match[1]!.replace(/\s+/g, ' ').trim()}`);
    }
    expect(found.sort()).toEqual(EXPECTED);
  });

  it('have no other statement that reads them (template strings included)', () => {
    const readers: string[] = [];
    for (const file of sources(SRC)) {
      const rel = relative(SRC, file).split(sep).join('/');
      if (rel === 'core/database.ts') continue;
      const text = readFileSync(file, 'utf8');
      for (const table of TABLES) {
        const reads = (text.match(new RegExp(`\\b(?:FROM|JOIN)\\s+${table}\\b`, 'g')) ?? []).length;
        if (reads > 0) readers.push(`${rel}: ${table} x${reads}`);
      }
    }
    // approval-records.ts reads the approvals of one workflow, by its id. workflow/index.ts reads one step's record of one
    // workflow, by both ids, to write the audit record a completed write is still missing.
    expect(readers.sort()).toEqual(['audit/secret-scan.ts: step_executions x1', 'secrets/index.ts: ephemeral_credentials x6', 'simulation/index.ts: simulations x1', 'workflow/approval-records.ts: approvals x1', 'workflow/index.ts: step_executions x1']);
  });
});

/**
 * The older audit export. `AuditLedger.export` and the queryable audit index (`exportForCompliance` and
 * its searches) can return events without regard to tenant: the first only filters by tenant when its
 * caller passes one, and the index has no tenant at all. Reviewed for Enterprise M2: no route, command
 * or job calls either. This fails when one starts to, so the export is scoped before it gets a caller.
 * Tenants read their events through GET /audit/events, and evidence through the governed release export.
 */
describe('audit export without a tenant', () => {
  it('has no caller outside the audit module', () => {
    const uses: string[] = [];
    for (const file of sources(SRC)) {
      const rel = relative(SRC, file).split(sep).join('/');
      if (rel.startsWith('audit/')) continue;
      const text = readFileSync(file, 'utf8');
      if (/QueryableAuditIndex|exportForCompliance|queryable-audit-index/.test(text)) uses.push(`${rel}: queryable audit index`);
      // The ledger's export, however the ledger is held.
      if (/(?:getAuditLedger\(\)|[lL]edger\w*)\s*\.\s*export\s*\(/.test(text)) uses.push(`${rel}: AuditLedger.export`);
    }
    expect(uses).toEqual([]);
  });

  it('the queryable audit index still has no tenant (update tenant-isolation.md when this changes)', () => {
    expect(readFileSync(join(SRC, 'audit', 'queryable-audit-index.ts'), 'utf8')).not.toMatch(/tenant/i);
  });
});
