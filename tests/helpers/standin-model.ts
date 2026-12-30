/**
 * A model provider that stands in for a real one in tests. It runs in the process, reaches nothing, and answers
 * the two things the application asks a model for: what a request means, and the steps of a plan for it.
 * Every call is kept, so a test can see that this provider, and no other, was asked.
 */
import type { LLMCompletionOptions, LLMProvider } from '../../src/providers/llm/index.js';

export const STAND_IN_MODEL = 'synthetic-stand-in';

/** What the stand-in says a request means: a read of no risk. */
const MEANING = {
  actionType: 'query', description: 'Read one synthetic status', targetResources: ['synthetic'], requiredCapabilities: ['http:get'],
  parameters: {}, hasSideEffects: false, estimatedRisk: 'low', estimatedCost: 0, confidence: 0.9,
};
/** The plan it gives: one read. No test that uses this provider executes it. */
const STEPS = [{
  action: 'read_status', description: 'Read one synthetic status', toolAdapter: 'http:request', parameters: { url: 'http://127.0.0.1:9/synthetic', method: 'GET' },
  hasSideEffects: false, estimatedCost: 0, estimatedDurationSeconds: 1, riskLevel: 'low', dependencies: [],
}];

export function standInModel(): LLMProvider & { calls: LLMCompletionOptions[] } {
  const calls: LLMCompletionOptions[] = [];
  return {
    name: STAND_IN_MODEL,
    calls,
    complete: async (options) => {
      calls.push(options);
      const asked = options.messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
      return { content: JSON.stringify(asked.includes('You are a task planner') ? STEPS : MEANING), model: STAND_IN_MODEL };
    },
    testConnection: async () => true,
  };
}
