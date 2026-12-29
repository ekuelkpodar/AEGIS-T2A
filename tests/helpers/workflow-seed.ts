/** A stored intent, plan and pending workflow, for tests that need rows and not a run. */
import { computePlanChecksum } from '../../src/core/crypto.js';
import { generateIntentId, generatePlanId, generateStepId } from '../../src/core/ids.js';
import { execute } from '../../src/core/database.js';
import type { PlanManifest, PlanStep } from '../../src/core/types.js';
import { WorkflowEngine } from '../../src/workflow/index.js';

export async function seedWorkflow(engine: WorkflowEngine, stepCount = 2): Promise<{ workflowId: string; plan: PlanManifest }> {
  const now = new Date().toISOString();
  const planId = generatePlanId();
  const intentId = generateIntentId();
  const steps: PlanStep[] = Array.from({ length: stepCount }, (_, i) => ({
    stepId: generateStepId(), planId, sequenceNumber: i, action: `step-${i}`, description: `step ${i}`, toolAdapter: 'capture', parameters: { n: i },
    sideEffect: false, dependencies: [], requiredCapabilities: [], idempotencyKey: `idem-${planId}-${i}`, estimatedCost: 0, estimatedDuration: 1,
    riskLevel: 'low', approvalRequired: false, timeout: 1000,
  }));
  const plan: PlanManifest = { planId, intentId, version: 1, createdAt: now, updatedAt: now, steps, totalEstimatedCost: 0, totalEstimatedDuration: 1, riskLevel: 'low', approvalRequired: false, checksum: '' };
  plan.checksum = computePlanChecksum(plan);
  execute(
    `INSERT INTO intents (intent_id, user_id, nl_text, typed_intent, risk_level, sensitivity, budget, policy_status, confidence, created_at, updated_at)
     VALUES (?, 'user-1', 'test', '{}', 'low', 'internal', '{}', 'approved', 0.9, ?, ?)`, [intentId, now, now]);
  execute(
    `INSERT INTO plans (plan_id, intent_id, version, steps, total_estimated_cost, total_estimated_duration, risk_level, approval_required, checksum, created_at, updated_at)
     VALUES (?, ?, 1, ?, 0, 1, 'low', 0, ?, ?, ?)`, [planId, intentId, JSON.stringify(steps), plan.checksum, now, now]);
  const workflow = await engine.createWorkflow(plan);
  return { workflowId: workflow.workflowId, plan };
}
