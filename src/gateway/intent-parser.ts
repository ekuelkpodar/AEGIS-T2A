/**
 * AEGIS-T2A Intent Parser
 *
 * Converts natural language input into typed intents using LLM.
 */

import { z } from 'zod';
import {
  TypedIntent,
  TypedIntentSchema,
  RiskLevel,
  Sensitivity,
  Budget,
} from '../core/types.js';
import { generateIntentId, generateIdempotencyKey } from '../core/ids.js';
import { componentLogger } from '../core/logger.js';
import { selectModelForTask } from '../providers/llm/router.js';
import { setCachedCompletion } from '../providers/llm/prompt-cache.js';
import { getLLMProvider, type LLMCompletionOptions } from '../providers/llm/index.js';
import { ModelCallRefusedError, governedComplete } from '../providers/llm/governed.js';

const logger = componentLogger('intent-parser');

// =============================================================================
// Types
// =============================================================================

export interface ParsedIntent {
  actionType: string;
  description: string;
  targetResources: string[];
  requiredCapabilities: string[];
  parameters: Record<string, unknown>;
  hasSideEffects: boolean;
  estimatedRisk: RiskLevel;
  estimatedCost: number;
  confidence: number;
}

export interface IntentParseResult {
  success: boolean;
  intent?: TypedIntent;
  error?: string;
  clarificationNeeded?: boolean;
  clarificationQuestions?: string[];
}

// =============================================================================
// Errors
// =============================================================================

/**
 * The model could not produce a usable intent: the provider failed or its
 * reply was not the JSON the parser asks for. The gateway decides what to do
 * (fail with 503, or the heuristic fallback when INTENT_HEURISTIC_FALLBACK).
 */
export class IntentParserUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'IntentParserUnavailableError';
  }
}

// =============================================================================
// Intent Parsing
// =============================================================================

const INTENT_PARSE_PROMPT = `You are an intent parser for AEGIS-T2A, a secure automation platform.
Your task is to analyze natural language requests and extract structured intent information.

Analyze the following user request and extract:
1. actionType: The type of action (e.g., "create", "update", "delete", "query", "deploy", "configure")
2. description: A brief description of what the user wants to accomplish
3. targetResources: List of resources that will be affected
4. requiredCapabilities: List of capabilities needed (e.g., "aws:ec2", "github:repo", "database:write")
5. parameters: Key parameters extracted from the request
6. hasSideEffects: Whether this action modifies external state (true/false)
7. estimatedRisk: Risk level ("low", "medium", "high", "destructive")
8. estimatedCost: Estimated cost in USD (0 for free operations)
9. confidence: Your confidence in this interpretation (0.0 to 1.0)

Risk level guidelines:
- low: Read-only operations, status checks, non-sensitive queries
- medium: Configuration changes, non-production updates
- high: Production data modifications, infrastructure changes
- destructive: Deletions, irreversible operations

Respond ONLY with a valid JSON object matching this structure:
{
  "actionType": "string",
  "description": "string",
  "targetResources": ["string"],
  "requiredCapabilities": ["string"],
  "parameters": {},
  "hasSideEffects": boolean,
  "estimatedRisk": "low|medium|high|destructive",
  "estimatedCost": number,
  "confidence": number
}

If the request is ambiguous or needs clarification, set confidence below 0.7 and include a "clarificationNeeded" field with suggested questions.`;

const ParsedIntentResponseSchema = z.object({
  actionType: z.string(),
  description: z.string(),
  targetResources: z.array(z.string()),
  requiredCapabilities: z.array(z.string()),
  parameters: z.record(z.string(), z.unknown()),
  hasSideEffects: z.boolean(),
  estimatedRisk: z.enum(['low', 'medium', 'high', 'destructive']),
  estimatedCost: z.number().min(0),
  confidence: z.number().min(0).max(1),
  clarificationNeeded: z.boolean().optional(),
  clarificationQuestions: z.array(z.string()).optional(),
});

/**
 * Parse natural language into a typed intent using LLM
 */
export async function parseIntent(
  userId: string,
  nlText: string,
  context?: Record<string, unknown>
): Promise<IntentParseResult> {
  const startTime = Date.now();

  logger.info({ userId, textLength: nlText.length }, 'Parsing intent');

  // Uses the provider for LLM_PROVIDER (F16), not a hard-coded client.
  const provider = getLLMProvider();
  const contextStr = context
    ? `\n\nAdditional context:\n${JSON.stringify(context, null, 2)}`
    : '';
  const model = selectModelForTask('intent', nlText);
  const options: LLMCompletionOptions = {
    messages: [
      {
        role: 'user',
        content: `${INTENT_PARSE_PROMPT}${contextStr}\n\nUser request: "${nlText}"`,
      },
    ],
    maxTokens: 1024,
    model,
  };
  const cacheModel = `${provider.name}:${model ?? 'default'}`;

  let validated: z.infer<typeof ParsedIntentResponseSchema>;
  try {
    // The gate decides the call, looks in the prompt cache, and applies the output guardrails.
    const completion = await governedComplete(provider, options, { purpose: 'intent', actorId: userId, cacheModel });
    const cached = completion.fromCache;
    const text = completion.content;

    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      throw new Error('No JSON object in the model reply');
    }
    validated = ParsedIntentResponseSchema.parse(JSON.parse(jsonMatch[0]));

    if (!cached) {
      setCachedCompletion(cacheModel, options, { content: text, model: cacheModel });
    }
  } catch (error) {
    // A refusal by the model call policy is not a parser failure: no fallback may stand in for it.
    if (error instanceof ModelCallRefusedError) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    logger.error({ error, userId, provider: provider.name }, 'Intent parsing via LLM failed');
    throw new IntentParserUnavailableError(
      `Intent parsing is unavailable (${provider.name}): ${reason}`,
      { cause: error }
    );
  }

  // Check if clarification is needed
  if (validated.confidence < 0.7 || validated.clarificationNeeded) {
    logger.info(
      { userId, confidence: validated.confidence },
      'Intent requires clarification'
    );

    return {
      success: false,
      clarificationNeeded: true,
      clarificationQuestions: validated.clarificationQuestions ?? [
        'Could you provide more details about what you want to accomplish?',
        'Which specific resources should be affected?',
      ],
    };
  }

  // Build the TypedIntent
  const intentId = generateIntentId();
  const now = new Date().toISOString();

  const budget: Budget = {
    currency: 'USD',
    limit: Math.max(validated.estimatedCost * 2, 10), // 2x estimate or minimum $10
    spent: 0,
  };

  const typedIntent: TypedIntent = {
    intentId,
    userId,
    timestamp: now,
    nlText,
    actionType: validated.actionType,
    riskLevel: validated.estimatedRisk,
    sensitivity: determineSensitivity(validated),
    budget,
    requiredCapabilities: validated.requiredCapabilities,
    sideEffect: validated.hasSideEffects,
    idempotencyKey: generateIdempotencyKey('intent', userId, nlText),
    policyStatus: 'pending',
    approvalRequired: shouldRequireApproval(validated.estimatedRisk),
    confidence: validated.confidence,
    metadata: {
      description: validated.description,
      targetResources: validated.targetResources,
      parameters: validated.parameters,
      parseTimeMs: Date.now() - startTime,
    },
  };

  // Validate against schema
  TypedIntentSchema.parse(typedIntent);

  logger.info(
    {
      intentId,
      actionType: validated.actionType,
      riskLevel: validated.estimatedRisk,
      confidence: validated.confidence,
      parseTimeMs: Date.now() - startTime,
    },
    'Intent parsed successfully'
  );

  return {
    success: true,
    intent: typedIntent,
  };
}

/**
 * Determine sensitivity level based on parsed intent
 */
function determineSensitivity(parsed: z.infer<typeof ParsedIntentResponseSchema>): Sensitivity {
  const sensitiveCapabilities = [
    'database:write',
    'secrets',
    'credentials',
    'pii',
    'financial',
    'payment',
  ];

  const hasSensitiveCapability = parsed.requiredCapabilities.some((cap) =>
    sensitiveCapabilities.some((s) => cap.toLowerCase().includes(s))
  );

  if (hasSensitiveCapability || parsed.estimatedRisk === 'destructive') {
    return Sensitivity.RESTRICTED;
  }

  if (parsed.hasSideEffects || parsed.estimatedRisk === 'high') {
    return Sensitivity.CONFIDENTIAL;
  }

  return Sensitivity.PUBLIC;
}

/**
 * Determine if approval is required based on risk level
 */
function shouldRequireApproval(riskLevel: RiskLevel): boolean {
  return riskLevel === 'medium' || riskLevel === 'high' || riskLevel === 'destructive';
}

/**
 * Simple heuristic-based parser for when LLM is unavailable
 */
export function parseIntentHeuristic(
  userId: string,
  nlText: string,
  fallbackReason?: string
): IntentParseResult {
  const lowerText = nlText.toLowerCase();

  // Simple keyword matching
  let actionType = 'unknown';
  let riskLevel: RiskLevel = 'low';
  let hasSideEffects = false;

  if (lowerText.includes('delete') || lowerText.includes('remove') || lowerText.includes('destroy')) {
    actionType = 'delete';
    riskLevel = 'destructive';
    hasSideEffects = true;
  } else if (lowerText.includes('create') || lowerText.includes('add') || lowerText.includes('new')) {
    actionType = 'create';
    riskLevel = 'medium';
    hasSideEffects = true;
  } else if (lowerText.includes('update') || lowerText.includes('modify') || lowerText.includes('change')) {
    actionType = 'update';
    riskLevel = 'medium';
    hasSideEffects = true;
  } else if (lowerText.includes('get') || lowerText.includes('list') || lowerText.includes('show') || lowerText.includes('query')) {
    actionType = 'query';
    riskLevel = 'low';
    hasSideEffects = false;
  } else if (lowerText.includes('deploy')) {
    actionType = 'deploy';
    riskLevel = 'high';
    hasSideEffects = true;
  }

  const intentId = generateIntentId();
  const now = new Date().toISOString();

  const typedIntent: TypedIntent = {
    intentId,
    userId,
    timestamp: now,
    nlText,
    actionType,
    riskLevel,
    sensitivity: Sensitivity.PUBLIC,
    budget: { currency: 'USD', limit: 10, spent: 0 },
    requiredCapabilities: [],
    sideEffect: hasSideEffects,
    idempotencyKey: generateIdempotencyKey('intent', userId, nlText),
    policyStatus: 'pending',
    // Keyword matching misjudges risk ('purge all buckets' reads as low), so a
    // human always approves a heuristic intent (F16).
    approvalRequired: true,
    confidence: 0.5,
    metadata: {
      parsingMethod: 'heuristic',
      ...(fallbackReason ? { fallbackReason } : {}),
    },
  };

  return {
    success: true,
    intent: typedIntent,
    clarificationNeeded: true,
    clarificationQuestions: [
      'This request was parsed using basic heuristics. Please confirm the action type and provide more details.',
    ],
  };
}
