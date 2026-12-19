import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';

// Mock the Anthropic SDK so parseIntent gets a well-formed LLM response
// without any network access.
const createMock = vi.fn();
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = { create: createMock };
  },
}));

import { parseIntent } from '../../src/gateway/intent-parser.js';
import { TypedIntentSchema } from '../../src/core/types.js';
import { resetConfig } from '../../src/core/config.js';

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

describe('parseIntent', () => {
  let savedKey: string | undefined;

  beforeAll(() => {
    savedKey = process.env['ANTHROPIC_API_KEY'];
    process.env['ANTHROPIC_API_KEY'] = 'test-key-not-used';
    resetConfig();
  });

  afterAll(() => {
    if (savedKey === undefined) delete process.env['ANTHROPIC_API_KEY'];
    else process.env['ANTHROPIC_API_KEY'] = savedKey;
    resetConfig();
  });

  // Regression: TypedIntentSchema required UUIDs, so the int_<uuid> intent ID
  // and non-UUID user IDs ('anonymous', the x-user-id header) were rejected and
  // every LLM-parsed intent came back as { success: false }.
  it.each(['anonymous', 'user-123'])(
    'returns a valid intent for a well-formed LLM response (userId %j)',
    async (userId) => {
      createMock.mockResolvedValueOnce({
        content: [{ type: 'text', text: JSON.stringify(llmResponse) }],
      });

      const result = await parseIntent(userId, 'list all S3 buckets');

      expect(result.error).toBeUndefined();
      expect(result.success).toBe(true);
      expect(result.intent?.intentId).toMatch(/^int_/);
      expect(result.intent?.userId).toBe(userId);
      expect(TypedIntentSchema.safeParse(result.intent).success).toBe(true);
    }
  );
});
