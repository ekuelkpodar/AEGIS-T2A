import { describe, it, expect } from 'vitest';
import {
  TypedIntentSchema,
  PlanStepSchema,
  PlanManifestSchema,
  SimulationResultSchema,
  ApprovalRecordSchema,
  WorkflowStateSchema,
  AuditEventSchema,
  EphemeralCredentialSchema,
} from '../../src/core/types.js';
import {
  generateId,
  generateIntentId,
  generatePlanId,
  generateStepId,
  generateWorkflowId,
  generateSimulationId,
  generateApprovalId,
  generateEventId,
  generateCredentialId,
} from '../../src/core/ids.js';

// Regression: every *Id field was z.string().uuid(), but the generators emit
// prefixed IDs (int_<uuid>, pln_<uuid>, ...), so no generated object could
// pass validation and POST /intents always failed.

type Shape = Record<string, { safeParse: (v: unknown) => { success: boolean } }>;
const shape = (schema: unknown): Shape => (schema as { shape: Shape }).shape;

const cases: Array<[string, Shape, string, () => string]> = [
  ['TypedIntent.intentId', shape(TypedIntentSchema), 'intentId', generateIntentId],
  ['PlanStep.stepId', shape(PlanStepSchema), 'stepId', generateStepId],
  ['PlanStep.planId', shape(PlanStepSchema), 'planId', generatePlanId],
  ['PlanManifest.planId', shape(PlanManifestSchema), 'planId', generatePlanId],
  ['PlanManifest.intentId', shape(PlanManifestSchema), 'intentId', generateIntentId],
  ['SimulationResult.simulationId', shape(SimulationResultSchema), 'simulationId', generateSimulationId],
  ['SimulationResult.planId', shape(SimulationResultSchema), 'planId', generatePlanId],
  ['ApprovalRecord.approvalId', shape(ApprovalRecordSchema), 'approvalId', generateApprovalId],
  ['ApprovalRecord.workflowId', shape(ApprovalRecordSchema), 'workflowId', generateWorkflowId],
  ['WorkflowState.workflowId', shape(WorkflowStateSchema), 'workflowId', generateWorkflowId],
  ['WorkflowState.intentId', shape(WorkflowStateSchema), 'intentId', generateIntentId],
  ['WorkflowState.planId', shape(WorkflowStateSchema), 'planId', generatePlanId],
  ['AuditEvent.eventId', shape(AuditEventSchema), 'eventId', generateEventId],
  ['EphemeralCredential.credentialId', shape(EphemeralCredentialSchema), 'credentialId', generateCredentialId],
  ['EphemeralCredential.workflowId', shape(EphemeralCredentialSchema), 'workflowId', generateWorkflowId],
  ['EphemeralCredential.stepId', shape(EphemeralCredentialSchema), 'stepId', generateStepId],
];

describe('ID schemas match ID generators', () => {
  it.each(cases)('%s accepts its generator output', (_name, s, field, gen) => {
    expect(s[field]!.safeParse(gen()).success).toBe(true);
  });

  it.each(cases)('%s rejects a bare UUID and a wrong prefix', (_name, s, field, gen) => {
    expect(s[field]!.safeParse(generateId()).success).toBe(false);
    const wrongPrefix = gen().replace(/^[a-z]+_/, 'zzz_');
    expect(s[field]!.safeParse(wrongPrefix).success).toBe(false);
  });
});

describe('principal ID fields', () => {
  const principals: Array<[string, Shape, string]> = [
    ['TypedIntent.userId', shape(TypedIntentSchema), 'userId'],
    ['ApprovalRecord.approverId', shape(ApprovalRecordSchema), 'approverId'],
    ['AuditEvent.actorId', shape(AuditEventSchema), 'actorId'],
  ];

  it.each(principals)('%s accepts opaque subject identifiers', (_name, s, field) => {
    for (const id of ['anonymous', 'user-123', 'alice@example.mil', generateId(), 'spiffe://aegis.local/ns/a/sa/b']) {
      expect(s[field]!.safeParse(id).success).toBe(true);
    }
  });

  it.each(principals)('%s rejects empty, oversized and control-character values', (_name, s, field) => {
    expect(s[field]!.safeParse('').success).toBe(false);
    expect(s[field]!.safeParse('x'.repeat(257)).success).toBe(false);
    expect(s[field]!.safeParse('bob\nadmin').success).toBe(false);
  });
});

describe('step ID arrays', () => {
  const arrays: Array<[string, Shape, string]> = [
    ['PlanStep.dependencies', shape(PlanStepSchema), 'dependencies'],
    ['WorkflowState.completedSteps', shape(WorkflowStateSchema), 'completedSteps'],
    ['WorkflowState.failedSteps', shape(WorkflowStateSchema), 'failedSteps'],
  ];

  it.each(arrays)('%s accepts generated step IDs only', (_name, s, field) => {
    expect(s[field]!.safeParse([generateStepId(), generateStepId()]).success).toBe(true);
    expect(s[field]!.safeParse([generateId()]).success).toBe(false);
  });
});
