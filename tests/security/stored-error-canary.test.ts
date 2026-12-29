/**
 * Enterprise M5: "Apply redaction before persistence ... across logs,
 * errors, traces, retries, dead letters, approval views and exports.
 * Verify using synthetic canary strings." A step fails with an error text
 * that carries synthetic secrets; nothing stored may hold them.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { buildAuditExport } from '../../src/audit/export.js';
import { resetConfig } from '../../src/core/config.js';
import { resetKeystore } from '../../src/core/crypto.js';
import { closeDatabase, queryAll, runMigrations } from '../../src/core/database.js';
import type { StepExecutionResult } from '../../src/core/types.js';
import { WorkflowEngine } from '../../src/workflow/index.js';
import { seedWorkflow } from '../helpers/workflow-seed.js';

const dbPath = join(tmpdir(), `aegis-error-canary-${randomUUID()}.db`);
// Synthetic. Each in a form a credential takes in an error message.
const CANARIES = ['CANARY-pw-51c0', 'CANARY-tok-77ad', 'CANARY-bearer-0e19'];
const ERROR = `connect failed: password=${CANARIES[0]} token: ${CANARIES[1]} Authorization: Bearer ${CANARIES[2]}`;

/** Every table that holds any of the canaries, by name only: the canaries themselves are never printed. */
const tablesHolding = (): string[] => {
  const tables = queryAll<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).map((t) => t.name);
  return tables.filter((table) => {
    const text = JSON.stringify(queryAll(`SELECT * FROM "${table}"`));
    return CANARIES.some((c) => text.includes(c));
  }).sort();
};

beforeAll(() => {
  process.env['DATABASE_PATH'] = dbPath;
  resetConfig();
  resetKeystore();
  runMigrations();
});
afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
  delete process.env['DATABASE_PATH'];
  resetConfig();
  resetKeystore();
});

describe('a secret in a failed step\'s error text', () => {
  it('is in no table, in no view of the workflow, and in no export', async () => {
    const engine = new WorkflowEngine();
    await engine.initialize();
    engine.setStepExecutor(async (s): Promise<StepExecutionResult> => ({ stepId: s.stepId, status: 'failed', outputs: {}, error: ERROR, durationMs: 1, costIncurred: 0 }));
    const { workflowId, plan } = await seedWorkflow(engine);
    const ended = await engine.startWorkflow(workflowId, plan);
    expect(ended.status).toBe('failed');

    expect(tablesHolding()).toEqual([]);
    const held = (value: unknown): boolean => CANARIES.some((c) => JSON.stringify(value).includes(c));
    expect(held(ended)).toBe(false);
    expect(held(await engine.getWorkflow(workflowId))).toBe(false);
    expect(held(buildAuditExport())).toBe(false);
  });

  it('the same when the tool throws instead of answering', async () => {
    const engine = new WorkflowEngine();
    await engine.initialize();
    engine.setStepExecutor(async (): Promise<StepExecutionResult> => { throw new Error(ERROR); });
    const { workflowId, plan } = await seedWorkflow(engine);
    const ended = await engine.startWorkflow(workflowId, plan).catch((error: unknown) => ({ status: 'threw', error: String(error) }));
    expect(['failed', 'threw']).toContain(ended.status);
    expect(tablesHolding()).toEqual([]);
    const view = JSON.stringify(await engine.getWorkflow(workflowId));
    expect(CANARIES.some((c) => view.includes(c))).toBe(false);
  });
});
