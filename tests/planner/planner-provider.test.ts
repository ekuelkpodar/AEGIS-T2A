/**
 * F16: the planner uses the provider for LLM_PROVIDER, not a hard-coded
 * Anthropic client.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'crypto';
import { createServer, type Server } from 'http';
import { existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { AddressInfo } from 'net';
import { PlannerAgent, adapterWarning } from '../../src/planner/index.js';
import { Executor } from '../../src/executor/index.js';
import { resetConfig } from '../../src/core/config.js';
import { resetPolicyDecisionPoint, setPolicyDecisionPoint } from '../../src/core/pdp.js';
import { stubPdp } from '../helpers/stub-pdp.js';
import { closeDatabase, execute, runMigrations } from '../../src/core/database.js';
import { generateIntentId } from '../../src/core/ids.js';
import { Sensitivity, type TypedIntent } from '../../src/core/types.js';
import {
  getLLMProvider,
  initializeLLMProvider,
  setActiveProvider,
  type LLMCompletionOptions,
  type LLMProvider,
} from '../../src/providers/llm/index.js';

const dbPath = join(tmpdir(), `aegis-planner-provider-${randomUUID()}.db`);
const KEYS = ['DATABASE_PATH', 'LLM_PROVIDER', 'OLLAMA_BASE_URL', 'ANTHROPIC_API_KEY', 'PROMPT_CACHE_ENABLED', 'LLM_MODEL'];
const saved: Record<string, string | undefined> = {};
let original: LLMProvider;

const planReply = JSON.stringify([
  {
    action: 'list_buckets',
    description: 'List S3 buckets',
    toolAdapter: 'aws:s3',
    parameters: {},
    hasSideEffects: false,
    estimatedCost: 0,
    estimatedDurationSeconds: 5,
    riskLevel: 'low',
    dependencies: [],
  },
]);

function makeIntent(): TypedIntent {
  const now = new Date().toISOString();
  const intent: TypedIntent = {
    intentId: generateIntentId(),
    userId: 'u',
    timestamp: now,
    nlText: 'list all S3 buckets',
    actionType: 'query',
    riskLevel: 'low',
    sensitivity: Sensitivity.PUBLIC,
    budget: { currency: 'USD', limit: 10, spent: 0 },
    requiredCapabilities: ['aws:s3'],
    sideEffect: false,
    idempotencyKey: randomUUID(),
    policyStatus: 'approved',
    approvalRequired: false,
    confidence: 0.9,
  };
  execute(
    `INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, confidence, created_at, updated_at)
     VALUES (?, 'u', ?, ?, 'low', 'public', '{}', 0.9, ?, ?)`,
    [intent.intentId, intent.nlText, JSON.stringify(intent), now, now]
  );
  return intent;
}

beforeAll(() => {
  for (const key of KEYS) saved[key] = process.env[key];
  process.env['DATABASE_PATH'] = dbPath;
  process.env['PROMPT_CACHE_ENABLED'] = 'false';
  resetConfig();
  runMigrations();
  // Every model call is put to the model call policy; here it allows them all.
  setPolicyDecisionPoint(stubPdp(() => ({ outcome: 'ALLOW', policyId: 'aegis.model' })));
  original = getLLMProvider();
});

afterAll(() => {
  resetPolicyDecisionPoint();
  setActiveProvider(original);
  closeDatabase();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfig();
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
  }
});

describe('which adapters act', () => {
  it('agrees with the executor: every stand-in and unknown adapter gets a warning, every live one none', async () => {
    const executor = new Executor({ dlpEnabled: false });
    await executor.initialize();
    const context = { workflowId: 'wfl_t', planId: 'pln_t', intentId: 'int_t', variables: new Map(), stepOutputs: new Map() };
    for (const adapter of ['shell:command', 'file:write', 'database:query', 'aws:ec2', 'github:api', 'notification:email', 'aws', 'mainframe:batch']) {
      expect(adapterWarning(adapter), adapter).toMatch(/simulation_only|capability_unavailable/);
      const step = { stepId: 'stp_t', planId: 'pln_t', sequenceNumber: 0, action: 'x', description: 'x', toolAdapter: adapter, parameters: {}, sideEffect: false,
        dependencies: [], requiredCapabilities: [], idempotencyKey: 'k', estimatedCost: 0, estimatedDuration: 1, riskLevel: 'low' as const, approvalRequired: false, timeout: 1000 };
      const result = await executor.executeStep(step, context);
      expect(adapterWarning(adapter), adapter).toContain(result.errorCode!); // the warning names the code the executor gives
    }
    for (const adapter of ['http:request', 'http', 'webhook:invoke', 'zapier:mcp']) expect(adapterWarning(adapter), adapter).toBeNull();
  });
});

describe('parameters an operation does not take', () => {
  it('are named in the plan\'s warnings', async () => {
    setActiveProvider({
      name: 'stub',
      complete: async () => ({ model: 'stub', content: JSON.stringify([{
        action: 'fetch_report', description: 'Fetch a report', toolAdapter: 'http:request', parameters: { url: 'https://example.com/report', query: { year: 2026 } },
        hasSideEffects: false, estimatedCost: 0, estimatedDurationSeconds: 5, riskLevel: 'low', dependencies: [],
      }]) }),
      testConnection: async () => true,
    });
    const result = await new PlannerAgent().generatePlan(makeIntent());
    expect(result.error).toBeUndefined();
    expect(result.warnings).toContain('Step 1 (fetch_report): the step will fail with invalid_parameters (http.read: unrecognized parameter(s): query)');
  });
});

describe('planner provider', () => {
  it('generates steps through the active provider with the routed model', async () => {
    process.env['LLM_MODEL'] = 'plan-model';
    resetConfig();
    const calls: LLMCompletionOptions[] = [];
    setActiveProvider({
      name: 'stub',
      complete: async (options) => {
        calls.push(options);
        return { content: planReply, model: 'stub' };
      },
      testConnection: async () => true,
    });
    const result = await new PlannerAgent().generatePlan(makeIntent());
    expect(result.error).toBeUndefined();
    expect(result.plan?.steps.map((s) => s.toolAdapter)).toEqual(['aws:s3']);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.model).toBe('plan-model');
    // Said at planning time, before anything is authorized: this adapter is a stand-in (Enterprise M3).
    expect(result.warnings).toContain(
      'Step 1 (list_buckets): adapter aws:s3 is a stand-in that performs no action; the step will fail with simulation_only unless the installation registers its own handler');
    // And the model is told which adapters act.
    const prompt = calls[0]!.messages.map((m) => m.content).join('\n');
    expect(prompt).toContain('Available tool adapters (these perform real actions):');
    expect(prompt).toContain('A step\nthat uses one of these does not run; it fails.');
    delete process.env['LLM_MODEL'];
    resetConfig();
  });

  it('plans with LLM_PROVIDER=ollama and no Anthropic key', async () => {
    const paths: string[] = [];
    const server: Server = createServer((req, res) => {
      paths.push(req.url ?? '');
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ model: 'llama3.2', message: { role: 'assistant', content: planReply }, done: true }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      process.env['LLM_PROVIDER'] = 'ollama';
      process.env['OLLAMA_BASE_URL'] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      delete process.env['ANTHROPIC_API_KEY'];
      resetConfig();
      initializeLLMProvider();
      const result = await new PlannerAgent().generatePlan(makeIntent());
      expect(result.error).toBeUndefined();
      expect(result.plan?.steps).toHaveLength(1);
      expect(paths).toEqual(['/api/chat']);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
