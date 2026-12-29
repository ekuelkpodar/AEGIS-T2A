/**
 * F15: step parameters are redacted for records and, by default, for tools;
 * credentials fail the step; shadow mode only records findings.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { applyInputDlp } from '../../src/executor/input-dlp.js';
import { Executor } from '../../src/executor/index.js';
import { WorkflowEngine } from '../../src/workflow/index.js';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, execute, queryAll, runMigrations } from '../../src/core/database.js';
import { hashObject } from '../../src/core/crypto.js';
import { generateIntentId, generatePlanId } from '../../src/core/ids.js';
import type { PlanManifest, PlanStep } from '../../src/core/types.js';

const SSN = '123-45-6789';
const GITHUB_TOKEN = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
const enforcing = { shadow: false, toolOriginalFields: [] };

describe('applyInputDlp', () => {
  it('redacts an SSN for the record and for the tool by default', async () => {
    const result = await applyInputDlp({ note: `customer ssn ${SSN}`, count: 3 }, enforcing);
    expect(JSON.stringify(result.forRecord)).not.toContain(SSN);
    expect(JSON.stringify(result.forTool)).not.toContain(SSN);
    expect(result.forRecord['count']).toBe(3);
    expect(result.findings).toContainEqual(expect.objectContaining({ path: 'note', patternId: 'pii-ssn', action: 'redacted' }));
    expect(result.blockReason).toBeUndefined();
  });

  it('passes the original to the tool for an allowed field, but still records it redacted', async () => {
    const result = await applyInputDlp(
      { to: 'jane.doe@example.com', body: { ssn: SSN } },
      { shadow: false, toolOriginalFields: ['to'] }
    );
    expect(result.forTool['to']).toBe('jane.doe@example.com');
    expect(JSON.stringify(result.forTool['body'])).not.toContain(SSN);
    expect(JSON.stringify(result.forRecord)).not.toContain('jane.doe@example.com');
    expect(result.findings).toContainEqual(expect.objectContaining({ path: 'to', patternId: 'pii-email', action: 'passed_to_tool' }));
  });

  it('never passes an always-redact field to a tool, even when it is allowed', async () => {
    const result = await applyInputDlp(
      { api_key: 'sk_live_not_a_real_key_000000', password: 'hunter2hunter2' },
      { shadow: false, toolOriginalFields: ['api_key', 'password'] }
    );
    expect(result.forTool['api_key']).not.toBe('sk_live_not_a_real_key_000000');
    expect(result.forTool['password']).not.toBe('hunter2hunter2');
    expect(result.findings.filter((f) => f.patternId === 'field-name-match').map((f) => f.action)).toEqual(['redacted', 'redacted']);
  });

  it('blocks a credential in the parameters, and keeps it out of the record', async () => {
    const result = await applyInputDlp({ headers: { note: `use ${GITHUB_TOKEN}` } }, enforcing);
    expect(result.blockReason).toMatch(/DLP blocked the step: .*GitHub Token/);
    expect(result.blockReason).not.toContain(GITHUB_TOKEN);
    expect(JSON.stringify(result.forRecord)).not.toContain(GITHUB_TOKEN);
    expect(result.findings).toContainEqual(expect.objectContaining({ patternId: 'cred-github-token', action: 'blocked' }));
  });

  it('does not treat a bare commit SHA as a credential', async () => {
    const result = await applyInputDlp({ ref: '9f2c1e0b7a6d5c4b3a291807f6e5d4c3b2a19087' }, enforcing);
    expect(result.blockReason).toBeUndefined();
    expect(result.findings).toEqual([]);
  });

  it('shadow mode changes nothing and blocks nothing, but records every finding', async () => {
    const params = { note: `ssn ${SSN}`, token: 'abc123', more: `x ${GITHUB_TOKEN}` };
    const result = await applyInputDlp(params, { shadow: true, toolOriginalFields: [] });
    expect(result.forTool).toBe(params);
    expect(result.forRecord).toBe(params);
    expect(result.blockReason).toBeUndefined();
    const ids = result.findings.map((f) => f.patternId);
    expect(ids).toEqual(expect.arrayContaining(['pii-ssn', 'field-name-match', 'cred-github-token']));
    expect(result.findings.every((f) => f.action === 'recorded_only')).toBe(true);
  });

  it('never puts a matched value into a finding', async () => {
    const result = await applyInputDlp({ note: SSN, more: GITHUB_TOKEN }, enforcing);
    const text = JSON.stringify(result.findings);
    expect(text).not.toContain(SSN);
    expect(text).not.toContain(GITHUB_TOKEN);
  });
});

describe('step records and audit', () => {
  const dbPath = join(tmpdir(), `aegis-input-dlp-${randomUUID()}.db`);
  const saved: Record<string, string | undefined> = {};
  let received: Array<Record<string, unknown>> = [];

  function setEnv(name: string, value: string | undefined): void {
    if (!(name in saved)) saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }

  beforeAll(() => {
    setEnv('DATABASE_PATH', dbPath);
    resetConfig();
    runMigrations();
  });

  afterAll(() => {
    closeDatabase();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    resetConfig();
    for (const suffix of ['', '-wal', '-shm']) {
      if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
    }
  });

  beforeEach(() => {
    received = [];
    setEnv('DLP_SHADOW_MODE', undefined);
    setEnv('DLP_TOOL_ORIGINAL_FIELDS', undefined);
    resetConfig();
  });

  async function runOneStep(parameters: Record<string, unknown>, toolAdapter = 'capture'): Promise<string> {
    const now = new Date().toISOString();
    const step: PlanStep = {
      stepId: 'step-1',
      action: 'notify',
      toolAdapter,
      parameters,
      dependencies: [],
      sideEffect: false,
      riskLevel: 'low',
      estimatedCost: 0,
      estimatedDuration: 1,
      timeout: 5000,
    } as PlanStep;
    const plan: PlanManifest = {
      planId: generatePlanId(),
      intentId: generateIntentId(),
      version: 1,
      createdAt: now,
      updatedAt: now,
      steps: [step],
      totalEstimatedCost: 0,
      totalEstimatedDuration: 1,
      riskLevel: 'low',
      approvalRequired: false,
      checksum: 'test',
    };
    execute(
      `INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, confidence, created_at, updated_at)
       VALUES (?, 'u', 't', '{}', 'low', 'internal', '{}', 0.9, ?, ?)`,
      [plan.intentId, now, now]
    );
    execute(
      `INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at)
       VALUES (?, ?, 1, '[]', 0, 1, 'low', 0, 'test', ?, ?)`,
      [plan.planId, plan.intentId, now, now]
    );

    const executor = new Executor();
    await executor.initialize();
    executor.registerHandler('capture', async (params) => {
      received.push(params);
      return { ok: true };
    });
    const engine = new WorkflowEngine();
    engine.setStepExecutor((s, ctx) => executor.executeStep(s, ctx));
    const workflow = await engine.createWorkflow(plan);
    await engine.startWorkflow(workflow.workflowId, plan);
    return workflow.workflowId;
  }

  function rowsFor(workflowId: string) {
    const steps = queryAll<{ status: string; inputs: string }>(
      'SELECT status, inputs FROM step_executions WHERE workflow_id = ?', [workflowId]
    );
    const audit = queryAll<{ event_type: string; inputs_hash: string; success: number }>(
      "SELECT event_type, inputs_hash, success FROM audit_events WHERE workflow_id = ? AND event_type LIKE 'step_%'", [workflowId]
    );
    return { steps, audit };
  }

  it('records the SSN and API key redacted in step_executions and the audit event', async () => {
    const workflowId = await runOneStep({ message: `ssn ${SSN}`, api_key: 'sk_live_not_a_real_key_000000' });
    const { steps, audit } = rowsFor(workflowId);

    expect(steps).toHaveLength(1);
    expect(steps[0]!.status).toBe('completed');
    expect(steps[0]!.inputs).not.toContain(SSN);
    expect(steps[0]!.inputs).not.toContain('sk_live_not_a_real_key_000000');
    const recorded = JSON.parse(steps[0]!.inputs) as { parameters: Record<string, unknown>; dlpFindings: Array<{ patternId: string }> };
    expect(recorded.dlpFindings.map((f) => f.patternId)).toEqual(expect.arrayContaining(['pii-ssn', 'field-name-match']));

    // The audit event's inputs hash covers exactly the redacted record.
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ event_type: 'step_completed', success: 1 });
    expect(audit[0]!.inputs_hash).toBe(hashObject(recorded));
    expect(audit[0]!.inputs_hash).not.toBe(hashObject({ parameters: { message: `ssn ${SSN}`, api_key: 'sk_live_not_a_real_key_000000' }, dlpFindings: recorded.dlpFindings }));

    // The tool got the redacted values too (no field allowed through).
    expect(JSON.stringify(received[0])).not.toContain(SSN);
  });

  it('shadow mode leaves the values intact but records the findings', async () => {
    setEnv('DLP_SHADOW_MODE', 'true');
    resetConfig();
    const workflowId = await runOneStep({ message: `ssn ${SSN}` });
    const { steps } = rowsFor(workflowId);
    expect(received[0]!['message']).toBe(`ssn ${SSN}`);
    const recorded = JSON.parse(steps[0]!.inputs) as { parameters: Record<string, unknown>; dlpFindings: Array<{ patternId: string; action: string }> };
    expect(recorded.parameters['message']).toBe(`ssn ${SSN}`);
    expect(recorded.dlpFindings).toContainEqual(expect.objectContaining({ patternId: 'pii-ssn', action: 'recorded_only' }));
  });

  it('fails a step that carries a credential, and the tool never runs', async () => {
    const workflowId = await runOneStep({ header: `token ${GITHUB_TOKEN}` });
    const { steps, audit } = rowsFor(workflowId);
    expect(received).toHaveLength(0);
    expect(steps[0]!.status).toBe('failed');
    expect(steps[0]!.inputs).not.toContain(GITHUB_TOKEN);
    expect(audit[0]).toMatchObject({ event_type: 'step_failed', success: 0 });
  });

  it('a step refused before it runs is recorded redacted too', async () => {
    const parameters = { message: `ssn ${SSN}`, api_key: 'sk_live_not_a_real_key_000000', header: `token ${GITHUB_TOKEN}` };
    // No handler for the adapter: refused as capability_unavailable.
    const noHandler = rowsFor(await runOneStep(parameters, 'nothing-registered'));
    expect(noHandler.steps[0]!.status).toBe('failed');
    // A built-in adapter given parameters it does not take: refused as invalid_parameters.
    const undeclared = rowsFor(await runOneStep({ url: 'https://example.com/', ...parameters }, 'http'));
    expect(undeclared.steps[0]!.status).toBe('failed');
    expect(received).toHaveLength(0);
    for (const { steps, audit } of [noHandler, undeclared]) {
      // Until this change the parameters of a step refused before the redaction pass were stored as given.
      for (const value of [SSN, 'sk_live_not_a_real_key_000000', GITHUB_TOKEN]) expect(steps[0]!.inputs).not.toContain(value);
      const recorded = JSON.parse(steps[0]!.inputs) as { parameters: Record<string, unknown>; dlpFindings: Array<{ patternId: string }> };
      expect(Object.keys(recorded.parameters)).toEqual(expect.arrayContaining(['message', 'api_key', 'header'])); // the names stay
      expect(recorded.dlpFindings.length).toBeGreaterThan(0);
      expect(audit[0]!.inputs_hash).toBe(hashObject(recorded));
    }
  });

  it('passes a listed field through to the tool while recording it redacted', async () => {
    setEnv('DLP_TOOL_ORIGINAL_FIELDS', 'to');
    resetConfig();
    const workflowId = await runOneStep({ to: 'jane.doe@example.com' });
    expect(received[0]!['to']).toBe('jane.doe@example.com');
    expect(rowsFor(workflowId).steps[0]!.inputs).not.toContain('jane.doe@example.com');
  });
});
