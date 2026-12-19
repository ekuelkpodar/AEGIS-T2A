import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'crypto';
import { tmpdir } from 'os';
import { join } from 'path';
import { existsSync, unlinkSync } from 'fs';

// Mock the Anthropic SDK so the gateway parses a well-formed LLM response
// without any network access.
const createMock = vi.fn();
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = { create: createMock };
  },
}));

import { IntentGateway } from '../../src/gateway/index.js';
import { resetConfig } from '../../src/core/config.js';
import { runMigrations, closeDatabase, queryOne } from '../../src/core/database.js';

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

describe('IntentGateway.processRequest', () => {
  const saved: Record<string, string | undefined> = {};

  beforeAll(() => {
    for (const key of ['ANTHROPIC_API_KEY', 'DATABASE_PATH']) saved[key] = process.env[key];
    process.env['ANTHROPIC_API_KEY'] = 'test-key-not-used';
    process.env['DATABASE_PATH'] = dbPath;
    resetConfig();
    runMigrations();
  });

  afterAll(() => {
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
    createMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: JSON.stringify(llmResponse) }],
    });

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
});
