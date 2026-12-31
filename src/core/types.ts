/**
 * AEGIS-T2A Core Types
 *
 * Foundational types for the Text-to-Action Anywhere platform.
 * All components depend on these type definitions.
 */

import { z } from 'zod';

// =============================================================================
// Identifier Schemas
// =============================================================================

const UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/**
 * Schema for a prefixed resource ID as produced by src/core/ids.ts
 * (e.g. `int_<uuid>`, `pln_<uuid>`). Must stay in sync with the generators.
 */
export function prefixedId(prefix: string) {
  return z
    .string()
    .regex(new RegExp(`^${prefix}_${UUID_PATTERN}$`, 'i'), `Expected a ${prefix}_<uuid> identifier`);
}

/**
 * Schema for a principal (user, approver, actor) identifier. These are opaque
 * subject strings from the caller's identity (JWT `sub`, SPIFFE ID, email,
 * 'anonymous'), not UUIDs we generate.
 */
export const PrincipalIdSchema = z
  .string()
  .min(1)
  .max(256)
  // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
  .regex(/^[^\u0000-\u001f\u007f]+$/, 'Principal ID must not contain control characters');

// =============================================================================
// Enums and Constants
// =============================================================================

export const RiskLevel = {
  LOW: 'low',
  MEDIUM: 'medium',
  HIGH: 'high',
  DESTRUCTIVE: 'destructive',
} as const;

export type RiskLevel = typeof RiskLevel[keyof typeof RiskLevel];

export const Sensitivity = {
  PUBLIC: 'public',
  INTERNAL: 'internal',
  CONFIDENTIAL: 'confidential',
  RESTRICTED: 'restricted',
} as const;

export type Sensitivity = typeof Sensitivity[keyof typeof Sensitivity];

export const StepStatus = {
  PENDING: 'pending',
  IN_PROGRESS: 'in_progress',
  COMPLETED: 'completed',
  FAILED: 'failed',
  COMPENSATING: 'compensating',
  COMPENSATED: 'compensated',
  SKIPPED: 'skipped',
} as const;

export type StepStatus = typeof StepStatus[keyof typeof StepStatus];

export const WorkflowStatus = {
  PENDING: 'pending',
  RUNNING: 'running',
  PAUSED: 'paused',
  AWAITING_APPROVAL: 'awaiting_approval',
  COMPLETED: 'completed',
  FAILED: 'failed',
  COMPENSATING: 'compensating',
  CANCELLED: 'cancelled',
} as const;

export type WorkflowStatus = typeof WorkflowStatus[keyof typeof WorkflowStatus];

export const ApprovalDecision = {
  APPROVED: 'approved',
  REJECTED: 'rejected',
  DELEGATED: 'delegated',
  TIMEOUT: 'timeout',
} as const;

export type ApprovalDecision = typeof ApprovalDecision[keyof typeof ApprovalDecision];

export const ActorType = {
  USER: 'user',
  AGENT: 'agent',
  SYSTEM: 'system',
} as const;

export type ActorType = typeof ActorType[keyof typeof ActorType];

export const EventType = {
  INTENT_CREATED: 'intent_created',
  INTENT_VALIDATED: 'intent_validated',
  INTENT_REJECTED: 'intent_rejected',
  PLAN_GENERATED: 'plan_generated',
  PLAN_VALIDATED: 'plan_validated',
  SIMULATION_STARTED: 'simulation_started',
  SIMULATION_COMPLETED: 'simulation_completed',
  APPROVAL_REQUESTED: 'approval_requested',
  APPROVAL_GRANTED: 'approval_granted',
  APPROVAL_DENIED: 'approval_denied',
  WORKFLOW_STARTED: 'workflow_started',
  WORKFLOW_PAUSED: 'workflow_paused',
  WORKFLOW_RESUMED: 'workflow_resumed',
  WORKFLOW_COMPLETED: 'workflow_completed',
  WORKFLOW_FAILED: 'workflow_failed',
  /** A person cancelled a workflow: nothing further is sent, and nothing is undone. */
  WORKFLOW_CANCELLED: 'workflow_cancelled',
  /** A finding about a held write (did it happen or not) was offered and not taken. */
  RESOLUTION_REFUSED: 'resolution_refused',
  /** An installation operator turned a feature flag on or off. */
  FEATURE_FLAG_SET: 'feature_flag_set',
  /** An installation operator asked the installation's Ollama to pull a model, or to delete one. */
  LOCAL_MODEL_CHANGED: 'local_model_changed',
  STEP_STARTED: 'step_started',
  STEP_COMPLETED: 'step_completed',
  STEP_FAILED: 'step_failed',
  COMPENSATION_STARTED: 'compensation_started',
  COMPENSATION_COMPLETED: 'compensation_completed',
  COMPENSATION_FAILED: 'compensation_failed',
  SECRET_ISSUED: 'secret_issued',
  SECRET_REVOKED: 'secret_revoked',
  POLICY_VIOLATION: 'policy_violation',
  ANOMALY_DETECTED: 'anomaly_detected',
  /** An administrator's connection test, made or refused (Enterprise M3). */
  CONNECTION_TESTED: 'connection_tested',
  /** The app builder was asked to generate and run an application, or to stop one (Enterprise M3). */
  BUILD_REQUESTED: 'build_requested',
  BUILD_STOPPED: 'build_stopped',
  /** One file a build wrote, and one command a build ran (Enterprise M3). */
  BUILD_FILE_WRITTEN: 'build_file_written',
  BUILD_COMMAND_RUN: 'build_command_run',
  /** A request to a language model, sent or refused (Enterprise M3, M7). */
  MODEL_CALLED: 'model_called',
  /** An installation operator took a copy of the whole audit ledger (Enterprise M5). */
  AUDIT_EXPORTED: 'audit_exported',
  LEGAL_HOLD_PLACED: 'legal_hold_placed',
  LEGAL_HOLD_RELEASED: 'legal_hold_released',
  STORED_TEXT_REDACTED: 'stored_text_redacted',
  /** Dependency observations from an outside source were imported into a tenant's graph (Enterprise M6). */
  GRAPH_OBSERVATIONS_IMPORTED: 'graph_observations_imported',
  /** A version of a rate card for model usage was recorded (Enterprise M7). */
  RATE_CARD_RECORDED: 'rate_card_recorded',
} as const;

export type EventType = typeof EventType[keyof typeof EventType];

// =============================================================================
// Zod Schemas
// =============================================================================

export const BudgetSchema = z.object({
  currency: z.string().default('USD'),
  limit: z.number().positive(),
  spent: z.number().min(0).default(0),
});

export const ResourceRequirementSchema = z.object({
  type: z.string(),
  cpu: z.number().optional(),
  memoryMb: z.number().optional(),
  storageGb: z.number().optional(),
  region: z.string().optional(),
});

export const TypedIntentSchema = z.object({
  intentId: prefixedId('int'),
  userId: PrincipalIdSchema,
  timestamp: z.string().datetime(),
  nlText: z.string().min(1),
  actionType: z.string(),
  riskLevel: z.enum(['low', 'medium', 'high', 'destructive']),
  sensitivity: z.enum(['public', 'internal', 'confidential', 'restricted']),
  budget: BudgetSchema,
  requiredCapabilities: z.array(z.string()),
  requiredInfra: z.array(ResourceRequirementSchema).optional(),
  sideEffect: z.boolean(),
  idempotencyKey: z.string(),
  policyStatus: z.enum(['pending', 'approved', 'denied']).default('pending'),
  approvalRequired: z.boolean(),
  confidence: z.number().min(0).max(1),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const CompensationActionSchema = z.object({
  action: z.string(),
  toolAdapter: z.string(),
  parameters: z.record(z.string(), z.unknown()),
  idempotencyKey: z.string(),
  timeout: z.number().optional(),
});

export const PlanStepSchema = z.object({
  stepId: prefixedId('stp'),
  planId: prefixedId('pln'),
  sequenceNumber: z.number().int().min(0),
  action: z.string(),
  description: z.string(),
  toolAdapter: z.string(),
  parameters: z.record(z.string(), z.unknown()),
  targetResource: z.string().optional(),
  sideEffect: z.boolean(),
  compensationAction: CompensationActionSchema.optional(),
  dependencies: z.array(prefixedId('stp')),
  requiredCapabilities: z.array(z.string()),
  idempotencyKey: z.string(),
  estimatedCost: z.number().min(0),
  estimatedDuration: z.number().int().min(0),
  riskLevel: z.enum(['low', 'medium', 'high', 'destructive']),
  approvalRequired: z.boolean(),
  timeout: z.number().int().positive().default(60000),
  retryPolicy: z.object({
    maxRetries: z.number().int().min(0).default(3),
    backoffMs: z.number().int().min(0).default(1000),
    backoffMultiplier: z.number().min(1).default(2),
  }).optional(),
});

export const PlanManifestSchema = z.object({
  planId: prefixedId('pln'),
  intentId: prefixedId('int'),
  version: z.number().int().min(1),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  steps: z.array(PlanStepSchema),
  totalEstimatedCost: z.number().min(0),
  totalEstimatedDuration: z.number().int().min(0),
  riskLevel: z.enum(['low', 'medium', 'high', 'destructive']),
  approvalRequired: z.boolean(),
  checksum: z.string(),
  signature: z.string().optional(),
});

export const SimulationResultSchema = z.object({
  simulationId: prefixedId('sim'),
  planId: prefixedId('pln'),
  timestamp: z.string().datetime(),
  status: z.enum(['success', 'partial_fail', 'fail']),
  blastRadius: z.enum(['low', 'medium', 'high']),
  riskScore: z.number().min(0).max(100),
  estimatedCost: z.number().min(0),
  anomalies: z.array(z.string()),
  stepResults: z.array(z.object({
    stepId: prefixedId('stp'),
    status: z.enum(['success', 'fail', 'skipped']),
    outputs: z.record(z.string(), z.unknown()).optional(),
    error: z.string().optional(),
  })),
  humanReviewRequired: z.boolean(),
  recommendations: z.array(z.string()),
});

export const ApprovalRecordSchema = z.object({
  approvalId: prefixedId('apr'),
  workflowId: prefixedId('wfl'),
  stepId: prefixedId('stp').optional(),
  riskLevel: z.enum(['low', 'medium', 'high', 'destructive']),
  approverId: PrincipalIdSchema,
  approverIdentity: z.object({
    email: z.string().email(),
    mfaMethod: z.enum(['totp', 'webauthn', 'sms', 'none']),
    mfaVerified: z.boolean(),
  }),
  decision: z.enum(['approved', 'rejected', 'delegated', 'timeout']),
  rationale: z.string().optional(),
  modifications: z.record(z.string(), z.unknown()).optional(),
  timestamp: z.string().datetime(),
  signature: z.string(),
  previousApprovalHash: z.string().optional(),
});

export const WorkflowStateSchema = z.object({
  workflowId: prefixedId('wfl'),
  intentId: prefixedId('int'),
  planId: prefixedId('pln'),
  planVersion: z.number().int().min(1),
  status: z.enum([
    'pending', 'running', 'paused', 'awaiting_approval',
    'completed', 'failed', 'compensating', 'cancelled'
  ]),
  currentStepId: prefixedId('stp').optional(),
  completedSteps: z.array(prefixedId('stp')),
  failedSteps: z.array(prefixedId('stp')),
  compensationStack: z.array(z.object({
    stepId: prefixedId('stp'),
    compensationAction: CompensationActionSchema,
    executedAt: z.string().datetime().optional(),
    outputs: z.record(z.string(), z.unknown()).optional(),
    /** Every step this one depends on, directly or through others. While this step is in place, those are not undone. */
    dependsOn: z.array(prefixedId('stp')).optional(),
  })),
  checkpointData: z.record(z.string(), z.unknown()).optional(),
  approvalRequired: z.boolean(),
  startedAt: z.string().datetime().optional(),
  updatedAt: z.string().datetime(),
  completedAt: z.string().datetime().optional(),
  error: z.string().optional(),
});

export const AuditEventSchema = z.object({
  eventId: prefixedId('evt'),
  timestamp: z.string().datetime(),
  eventType: z.string(),
  /** The tenant the event belongs to, when known. Signed with the event. */
  tenantId: z.string().optional(),
  /** The tenant's own count of its events, 1, 2, 3, ... in the order written. Signed with the event. None for an event of no tenant, or from before numbering. */
  tenantSeq: z.number().int().positive().optional(),
  /** The policy decision this event records, as "policy[@revision]/rule/outcome". Signed with the event. */
  policyDecision: z.string().optional(),
  intentId: prefixedId('int').optional(),
  planId: prefixedId('pln').optional(),
  planVersion: z.number().int().optional(),
  stepId: prefixedId('stp').optional(),
  workflowId: prefixedId('wfl').optional(),
  actorId: PrincipalIdSchema,
  actorType: z.enum(['user', 'agent', 'system']),
  actorSpiffeId: z.string().optional(),
  parentSpiffeId: z.string().optional(),
  svidSerialNumber: z.string().optional(),
  action: z.string(),
  targetResource: z.string().optional(),
  inputsHash: z.string(),
  outputsHash: z.string().optional(),
  success: z.boolean(),
  errorCode: z.string().optional(),
  errorMessage: z.string().optional(),
  riskLevel: z.enum(['low', 'medium', 'high', 'destructive']).optional(),
  costIncurred: z.number().optional(),
  durationMs: z.number().int().optional(),
  signature: z.string(),
  previousEventHash: z.string(),
});

export const ToolAdapterSchema = z.object({
  adapterId: z.string(),
  name: z.string(),
  version: z.string(),
  description: z.string(),
  capabilities: z.array(z.string()),
  inputSchema: z.record(z.string(), z.unknown()),
  outputSchema: z.record(z.string(), z.unknown()),
  sideEffects: z.boolean(),
  compensationSupported: z.boolean(),
  riskLevel: z.enum(['low', 'medium', 'high', 'destructive']),
  timeout: z.number().int().positive().default(30000),
  rateLimits: z.object({
    requestsPerMinute: z.number().int().positive(),
    burstLimit: z.number().int().positive(),
  }).optional(),
  sbomHash: z.string().optional(),
  signature: z.string().optional(),
});

export const EphemeralCredentialSchema = z.object({
  credentialId: prefixedId('crd'),
  workflowId: prefixedId('wfl'),
  stepId: prefixedId('stp'),
  scope: z.array(z.string()),
  issuedAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  nonce: z.string(),
  signature: z.string(),
});

export const PolicyRuleSchema = z.object({
  ruleId: z.string(),
  name: z.string(),
  description: z.string(),
  condition: z.string(),
  action: z.enum(['allow', 'deny', 'require_approval']),
  riskLevel: z.enum(['low', 'medium', 'high', 'destructive']).optional(),
  priority: z.number().int(),
  enabled: z.boolean().default(true),
});

// =============================================================================
// Type Exports (inferred from schemas)
// =============================================================================

export type Budget = z.infer<typeof BudgetSchema>;
export type ResourceRequirement = z.infer<typeof ResourceRequirementSchema>;
export type TypedIntent = z.infer<typeof TypedIntentSchema>;
export type CompensationAction = z.infer<typeof CompensationActionSchema>;
export type PlanStep = z.infer<typeof PlanStepSchema>;
export type PlanManifest = z.infer<typeof PlanManifestSchema>;
export type SimulationResult = z.infer<typeof SimulationResultSchema>;
export type ApprovalRecord = z.infer<typeof ApprovalRecordSchema>;
export type WorkflowState = z.infer<typeof WorkflowStateSchema>;
export type AuditEvent = z.infer<typeof AuditEventSchema>;
export type ToolAdapter = z.infer<typeof ToolAdapterSchema>;
export type EphemeralCredential = z.infer<typeof EphemeralCredentialSchema>;
export type PolicyRule = z.infer<typeof PolicyRuleSchema>;

// =============================================================================
// Utility Types
// =============================================================================

export interface Result<T, E = Error> {
  success: boolean;
  data?: T;
  error?: E;
}

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
}

export interface HealthStatus {
  status: 'healthy' | 'degraded' | 'unhealthy';
  components: Record<string, {
    status: 'healthy' | 'degraded' | 'unhealthy';
    latencyMs?: number;
    message?: string;
  }>;
  timestamp: string;
}

/** One DLP finding on a step's parameters: where and what, never the value (F15). */
export interface StepDlpFinding {
  path: string;
  patternId: string;
  dataType: string;
  classification: string;
  /** What the tool received: redacted, the original (allowed field), nothing (blocked), or unchanged (shadow mode). */
  action: 'redacted' | 'passed_to_tool' | 'blocked' | 'recorded_only';
}

/** Why a step could not be run at all, as opposed to having run and failed. */
export type StepUnavailableCode = 'executor_unavailable' | 'simulation_only' | 'capability_unavailable';
/** Why a step was refused before anything ran: unavailable, or not what was stored and decided. */
export type StepErrorCode = StepUnavailableCode | 'invalid_parameters' | 'plan_mismatch' | 'policy_denied' | 'policy_unavailable' | 'tenant_not_active' | 'approval_required' | 'obligation_unsupported' | 'obligation_unmet'
  /** A step that writes was sent and how it ended is not known. It is not sent again. The one code here that does not mean "nothing was run". */
  | 'outcome_uncertain'
  /** The audit record that must exist before a write is sent could not be written. Nothing was run. */
  | 'evidence_unavailable';

export interface StepExecutionResult {
  stepId: string;
  status: StepStatus;
  outputs: Record<string, unknown>;
  error?: string;
  /** Set when nothing was run. A step is never reported as completed in that case. */
  errorCode?: StepErrorCode;
  /** The policy decision made on this step just before it ran or was refused (aegis.step). */
  policyDecision?: { policyId: string | null; policyRevision?: string; ruleId: string; outcome: 'ALLOW' | 'DENY' | 'AWAIT_APPROVAL'; /** Ids of the obligations an ALLOW came with. */ obligations?: string[] };
  durationMs: number;
  costIncurred: number;
  /** The step's parameters as recorded: redacted unless DLP is off or in shadow mode (F15). */
  inputs?: Record<string, unknown>;
  dlpFindings?: StepDlpFinding[];
}

export interface WorkflowExecutionContext {
  workflowId: string;
  intentId: string;
  planId: string;
  userId: string;
  variables: Record<string, unknown>;
  secrets: Map<string, string>;
}
