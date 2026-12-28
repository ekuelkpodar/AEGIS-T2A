import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'crypto';
import { tmpdir } from 'os';
import { join } from 'path';
import { existsSync, unlinkSync } from 'fs';

// A stub LLM provider so the gateway parses a well-formed reply without any
// network access. createMock resolves to the reply text.
const createMock = vi.fn();

import { IntentGateway } from '../../src/gateway/index.js';
import { getLLMProvider, setActiveProvider, type LLMProvider } from '../../src/providers/llm/index.js';

const stubProvider: LLMProvider = {
  name: 'stub',
  complete: async () => ({ content: (await createMock()) as string, model: 'stub' }),
  testConnection: async () => true,
};
import { resetConfig } from '../../src/core/config.js';
import { runMigrations, closeDatabase, queryOne } from '../../src/core/database.js';
import { OpaPdp, resetPolicyDecisionPoint, setPolicyDecisionPoint } from '../../src/core/pdp.js';
import { closedPort, respondResult, startFakeOpa, type FakeOpa } from '../helpers/fake-opa.js';

const dbPath = join(tmpdir(), `aegis-gateway-test-${randomUUID()}.db`);

const llmResponse = {
  actionType: 'query',
  description: 'List storage buckets',
  targetResources: ['s3'],
  requiredCapabilities: ['storage:read'],
  parameters: {},
  hasSideEffects: false,
  estimatedRisk: 'low',
  estimatedCost: 0,
  confidence: 0.9,
};

const allowDecision = {
  decision: 'ALLOW',
  reason: 'Low-risk read-only operations are allowed',
  policy_id: 'aegis.gateway',
  rule_id: 'allow-low-risk-read',
  rule_ids: ['allow-low-risk-read'],
};

/** The gateway's policy answers as the test says; the model call policy, asked first, allows the call. */
const exceptModelCalls = (handler: Parameters<FakeOpa['setHandler']>[0]): Parameters<FakeOpa['setHandler']>[0] => (req, res) =>
  (req.path.includes('aegis/model')
    ? respondResult(res, { decision: 'ALLOW', allow: true, reason: 'ok', policy_id: 'aegis.model', rule_id: 'model-allow-no-approved-list', rule_ids: ['model-allow-no-approved-list'] })
    : handler(req, res));

describe('IntentGateway.processRequest', () => {
  const saved: Record<string, string | undefined> = {};
  let opa: FakeOpa;
  let originalProvider: LLMProvider;

  beforeAll(async () => {
    opa = await startFakeOpa((_req, res) => respondResult(res, allowDecision));
    setPolicyDecisionPoint(new OpaPdp({ url: opa.url, timeoutMs: 500 }));
    originalProvider = getLLMProvider();
    setActiveProvider(stubProvider);
    for (const key of ['ANTHROPIC_API_KEY', 'DATABASE_PATH']) saved[key] = process.env[key];
    process.env['ANTHROPIC_API_KEY'] = 'test-key-not-used';
    process.env['DATABASE_PATH'] = dbPath;
    resetConfig();
    runMigrations();
  });

  afterAll(async () => {
    await opa.close();
    resetPolicyDecisionPoint();
    setActiveProvider(originalProvider);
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

  // Regression: after persisting the intent, telemetry read
  // policyResult.matchedRules.length (the field is appliedRules), which threw
  // and turned every parsed intent into { success: false }.
  it('returns the parsed, policy-evaluated intent', async () => {
    createMock.mockResolvedValueOnce(JSON.stringify(llmResponse));

    const gateway = new IntentGateway();
    const response = await gateway.processRequest({
      userId: 'user-123',
      text: 'list all S3 buckets',
      userRoles: ['operator'],
      environment: 'development',
    });

    expect(response.error ?? '').not.toMatch(/reading 'length'/);
    expect(response.intent?.intentId).toMatch(/^int_/);
    expect(response.policyResult).toBeDefined();
    expect(response.success).toBe(response.policyResult?.allowed);

    const row = queryOne<{ intent_id: string }>(
      'SELECT intent_id FROM intents WHERE intent_id = ?',
      [response.intent?.intentId]
    );
    expect(row?.intent_id).toBe(response.intent?.intentId);
  });

  function parsedOnce() {
    createMock.mockResolvedValueOnce(JSON.stringify(llmResponse));
  }

  async function run() {
    parsedOnce();
    return new IntentGateway().processRequest({
      userId: 'user-123',
      text: 'list all S3 buckets',
      userRoles: ['operator'],
      environment: 'production',
    });
  }

  function storedStatus(intentId: string | undefined) {
    return queryOne<{ policy_status: string }>(
      'SELECT policy_status FROM intents WHERE intent_id = ?',
      [intentId]
    )?.policy_status;
  }

  it('asks OPA aegis.gateway.decision with the intent in snake_case', async () => {
    opa.setHandler((_req, res) => respondResult(res, allowDecision));
    const response = await run();
    const request = opa.requests.at(-1)!;
    expect(request.path).toBe('/v1/data/aegis/gateway/decision');
    expect(request.body.input).toMatchObject({
      intent: { risk_level: 'low', side_effect: false, budget: { currency: 'USD' } },
      context: { environment: 'production', user_id: 'user-123', user_roles: ['operator'] },
    });
    expect(response.success).toBe(true);
    expect(response.policyResult).toMatchObject({
      allowed: true,
      requiresApproval: false,
      policyId: 'aegis.gateway',
      ruleId: 'allow-low-risk-read',
      appliedRules: ['allow-low-risk-read'],
    });
    expect(storedStatus(response.intent?.intentId)).toBe('approved');
  });

  it('holds the intent as pending on AWAIT_APPROVAL', async () => {
    opa.setHandler(exceptModelCalls((_req, res) =>
      respondResult(res, {
        ...allowDecision,
        decision: 'AWAIT_APPROVAL',
        rule_id: 'deny-production-without-approval',
        rule_ids: ['deny-production-without-approval'],
      })
    ));
    const response = await run();
    expect(response.policyResult).toMatchObject({ allowed: true, requiresApproval: true });
    expect(response.intent?.approvalRequired).toBe(true);
    expect(storedStatus(response.intent?.intentId)).toBe('pending');
  });

  it('denies on a DENY decision and reports the rule', async () => {
    opa.setHandler(exceptModelCalls((_req, res) =>
      respondResult(res, {
        ...allowDecision,
        decision: 'DENY',
        reason: 'Deny operations that exceed cost threshold',
        rule_id: 'deny-excessive-cost',
        rule_ids: ['deny-excessive-cost'],
      })
    ));
    const response = await run();
    expect(response.success).toBe(false);
    expect(response.error).toBe('Intent denied by policy');
    expect(response.policyResult?.violations).toEqual([
      expect.objectContaining({ ruleId: 'deny-excessive-cost', severity: 'critical' }),
    ]);
    expect(storedStatus(response.intent?.intentId)).toBe('denied');
  });

  it('while OPA is unreachable no prompt is sent to the model, nothing is stored, and the audit trail says why', async () => {
    setPolicyDecisionPoint(new OpaPdp({ url: `http://127.0.0.1:${await closedPort()}`, timeoutMs: 500 }));
    const asked = createMock.mock.calls.length;
    try {
      const response = await run();
      expect(response).toEqual({ success: false, error: 'The policy engine gave no decision, so no request was sent to the model', errorCode: 'policy_unavailable' });
      expect(createMock.mock.calls.length).toBe(asked);
      expect(queryOne<{ policy_decision: string; success: number }>("SELECT policy_decision, success FROM audit_events WHERE event_type = 'model_called' ORDER BY rowid DESC LIMIT 1"))
        .toEqual({ policy_decision: 'none/pdp-failure/UNAVAILABLE', success: 0 });
    } finally {
      createMock.mockReset(); // the reply queued for a call that was never made
      setPolicyDecisionPoint(new OpaPdp({ url: opa.url, timeoutMs: 500 }));
    }
  });

  it('a model call the policy refuses is a denial with its own code, and the keyword fallback does not stand in for it', async () => {
    opa.setHandler((_req, res) => respondResult(res, { decision: 'DENY', allow: false, reason: 'not an approved model', policy_id: 'aegis.model', rule_id: 'model-deny-unapproved', rule_ids: ['model-deny-unapproved'] }));
    process.env['INTENT_HEURISTIC_FALLBACK'] = 'true';
    resetConfig();
    try {
      expect(await run()).toEqual({ success: false, error: 'not an approved model', errorCode: 'policy_denied' });
    } finally {
      createMock.mockReset();
      delete process.env['INTENT_HEURISTIC_FALLBACK'];
      resetConfig();
      opa.setHandler((_req, res) => respondResult(res, allowDecision));
    }
  });

  it('denies when OPA returns a result outside the decision contract', async () => {
    opa.setHandler(exceptModelCalls((_req, res) => respondResult(res, { allow: true })));
    const response = await run();
    expect(response.success).toBe(false);
    expect(response.policyResult?.pdpFailure?.kind).toBe('malformed_result');
  });

  describe('when the model fails (F16)', () => {
    async function failing(fallback: boolean, text = 'purge all buckets') {
      if (fallback) process.env['INTENT_HEURISTIC_FALLBACK'] = 'true';
      else delete process.env['INTENT_HEURISTIC_FALLBACK'];
      resetConfig();
      createMock.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
      try {
        return await new IntentGateway().processRequest({
          userId: 'user-123',
          text,
          userRoles: ['operator'],
          environment: 'production',
        });
      } finally {
        delete process.env['INTENT_HEURISTIC_FALLBACK'];
        resetConfig();
      }
    }

    it('fails with intent_parser_unavailable by default and stores nothing', async () => {
      const before = queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM intents')!.n;
      const response = await failing(false);
      expect(response).toMatchObject({ success: false, errorCode: 'intent_parser_unavailable' });
      expect(response.error).toMatch(/Intent parsing is unavailable \(stub\): connect ECONNREFUSED/);
      expect(response.intent).toBeUndefined();
      expect(queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM intents')!.n).toBe(before);
    });

    it('falls back to keywords only when INTENT_HEURISTIC_FALLBACK is on, and forces approval', async () => {
      opa.setHandler((_req, res) => respondResult(res, allowDecision));
      const response = await failing(true);
      expect(response.errorCode).toBeUndefined();
      expect(response.intent).toMatchObject({
        approvalRequired: true,
        confidence: 0.5,
        metadata: { parsingMethod: 'heuristic' },
      });
      expect(String((response.intent?.metadata as Record<string, unknown>)['fallbackReason'])).toContain('ECONNREFUSED');
      // OPA said ALLOW, but a heuristic intent still waits for a human.
      expect(response.intent?.policyStatus).toBe('pending');
      expect(storedStatus(response.intent?.intentId)).toBe('pending');
    });
  });
});
