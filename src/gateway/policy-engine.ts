/**
 * AEGIS-T2A Gateway Policy Engine
 *
 * Decides intents and plan steps by asking OPA (policy `aegis.gateway`)
 * through the policy decision point. Fail closed: when OPA cannot give a
 * valid decision the intent is denied and the failure is part of the result.
 *
 * The former rule language (JavaScript conditions stored in `policy_rules`
 * and run with `new Function`) is gone; the rules live in
 * src/governance/policy/opa/gateway.rego.
 */

import type { TypedIntent, RiskLevel, PlanStep } from '../core/types.js';
import { componentLogger, logPolicyViolation } from '../core/logger.js';
import {
  getPolicyDecisionPoint,
  type PdpDecision,
  type PdpFailureKind,
  type PolicyDecisionPoint,
} from '../core/pdp.js';

const logger = componentLogger('policy-engine');

/** OPA path of the gateway decision. */
export const GATEWAY_POLICY_PATH = 'aegis.gateway.decision';
/** OPA path of the gateway rule catalog. */
export const GATEWAY_CATALOG_PATH = 'aegis.gateway.catalog';

// =============================================================================
// Types
// =============================================================================

export interface PolicyEvaluationResult {
  allowed: boolean;
  requiresApproval: boolean;
  violations: PolicyViolation[];
  warnings: string[];
  /** Rules of the deciding tier (or `pdp-failure`). */
  appliedRules: string[];
  effectiveRiskLevel: RiskLevel;
  /** Policy package that decided; null when OPA failed. */
  policyId: string | null;
  /** The deciding rule. */
  ruleId: string;
  reason: string;
  /** Present when OPA could not decide and the intent was denied for that. */
  pdpFailure?: { kind: PdpFailureKind; detail: string };
}

export interface PolicyViolation {
  ruleId: string;
  ruleName: string;
  message: string;
  severity: 'warning' | 'error' | 'critical';
}

export interface PolicyContext {
  userId: string;
  userRoles?: string[];
  environment?: 'development' | 'staging' | 'production';
  previousActions?: string[];
  currentTime?: Date;
}

/** One entry of the gateway rule catalog. */
export interface GatewayRule {
  id: string;
  tier: 'deny' | 'approval' | 'allow';
  priority: number;
}

// =============================================================================
// Policy Engine
// =============================================================================

export class PolicyEngine {
  /** Without one, the application's current decision point is used. */
  constructor(private readonly pdp?: PolicyDecisionPoint) {}

  private get decisionPoint(): PolicyDecisionPoint {
    return this.pdp ?? getPolicyDecisionPoint();
  }

  /**
   * Check that OPA answers. A failure is logged, not thrown: decisions made
   * while OPA is down are denials, so the gateway stays safe either way.
   */
  async initialize(): Promise<void> {
    const health = await this.decisionPoint.checkHealth();
    if (health.ok) {
      logger.info('Policy engine connected to OPA');
    } else {
      logger.error(
        { detail: health.detail },
        'OPA is not reachable; every intent will be denied until it is'
      );
    }
  }

  /** The OPA input for an intent. */
  static toPolicyInput(intent: TypedIntent, context: PolicyContext): Record<string, unknown> {
    return {
      intent: {
        risk_level: intent.riskLevel,
        sensitivity: intent.sensitivity,
        side_effect: intent.sideEffect,
        action_type: intent.actionType,
        budget: intent.budget,
        approval_required: intent.approvalRequired,
        confidence: intent.confidence,
        required_capabilities: intent.requiredCapabilities,
      },
      context: {
        environment: context.environment ?? 'development',
        user_id: context.userId,
        user_roles: context.userRoles ?? [],
      },
    };
  }

  /**
   * Evaluate an intent. AWAIT_APPROVAL is reported as allowed with approval
   * required (the intent is held as pending), DENY as not allowed.
   */
  async evaluateIntent(intent: TypedIntent, context: PolicyContext): Promise<PolicyEvaluationResult> {
    const decision = await this.decisionPoint.decide(
      GATEWAY_POLICY_PATH,
      PolicyEngine.toPolicyInput(intent, context)
    );
    const result = PolicyEngine.toEvaluationResult(intent, decision);

    if (!result.allowed) {
      logPolicyViolation(result.ruleId, {
        intentId: intent.intentId,
        userId: intent.userId,
        action: 'deny',
        reason: result.reason,
        pdpFailure: result.pdpFailure?.kind,
      });
    }

    logger.info(
      {
        intentId: intent.intentId,
        allowed: result.allowed,
        requiresApproval: result.requiresApproval,
        policyId: result.policyId,
        ruleId: result.ruleId,
        appliedRules: result.appliedRules,
        pdpFailure: result.pdpFailure?.kind,
        evaluationMs: decision.evaluationMs,
      },
      'Policy evaluation completed'
    );

    return result;
  }

  private static toEvaluationResult(intent: TypedIntent, decision: PdpDecision): PolicyEvaluationResult {
    const allowed = decision.outcome !== 'DENY';
    return {
      allowed,
      requiresApproval: decision.outcome === 'AWAIT_APPROVAL',
      violations: allowed
        ? []
        : [
            {
              ruleId: decision.ruleId,
              ruleName: decision.ruleId,
              message: decision.reason,
              severity: 'critical',
            },
          ],
      warnings: [],
      appliedRules: decision.ruleIds,
      effectiveRiskLevel: intent.riskLevel,
      policyId: decision.policyId,
      ruleId: decision.ruleId,
      reason: decision.reason,
      ...(decision.failure ? { pdpFailure: decision.failure } : {}),
    };
  }

  /**
   * Evaluate a plan step against policies
   */
  async evaluateStep(step: PlanStep, context: PolicyContext): Promise<PolicyEvaluationResult> {
    // Convert step to intent-like structure for evaluation
    const pseudoIntent: TypedIntent = {
      intentId: step.stepId,
      userId: context.userId,
      timestamp: new Date().toISOString(),
      nlText: step.description,
      actionType: step.action,
      riskLevel: step.riskLevel,
      sensitivity: 'confidential',
      budget: { currency: 'USD', limit: step.estimatedCost, spent: 0 },
      requiredCapabilities: step.requiredCapabilities,
      sideEffect: step.sideEffect,
      idempotencyKey: step.idempotencyKey,
      policyStatus: 'pending',
      approvalRequired: step.approvalRequired,
      confidence: 1.0,
    };

    return this.evaluateIntent(pseudoIntent, context);
  }

  /** The gateway rules, read from the policy itself. Throws if OPA is down. */
  async getRules(): Promise<GatewayRule[]> {
    return (await this.decisionPoint.readData(GATEWAY_CATALOG_PATH)) as GatewayRule[];
  }
}

// =============================================================================
// Singleton Instance
// =============================================================================

let policyEngine: PolicyEngine | null = null;

export function getPolicyEngine(): PolicyEngine {
  if (!policyEngine) {
    policyEngine = new PolicyEngine();
  }
  return policyEngine;
}

export async function initializePolicyEngine(): Promise<PolicyEngine> {
  const engine = getPolicyEngine();
  await engine.initialize();
  return engine;
}
