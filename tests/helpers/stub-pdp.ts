/**
 * An in-memory PolicyDecisionPoint for unit tests of code that consumes
 * decisions. Rule semantics are tested in Rego; this only feeds decisions.
 */

import type { PdpDecision, PolicyDecisionPoint } from '../../src/core/pdp.js';

export type StubDecision = Pick<PdpDecision, 'outcome'> & Partial<PdpDecision>;

export function stubPdp(decide: (path: string, input: any) => StubDecision): PolicyDecisionPoint & {
  calls: { path: string; input: any }[];
} {
  const calls: { path: string; input: any }[] = [];
  return {
    calls,
    async decide(path, input) {
      calls.push({ path, input });
      const d = decide(path, input);
      const ruleId = d.ruleId ?? (d.failure ? 'pdp-failure' : 'stub-rule');
      return {
        reason: d.reason ?? `stub ${d.outcome}`,
        policyId: d.failure ? null : (d.policyId ?? 'aegis.authz'),
        ruleId,
        ruleIds: d.ruleIds ?? [ruleId],
        evaluationMs: 0,
        ...d,
      };
    },
    async checkHealth() {
      return { ok: true, detail: 'stub' };
    },
    async readData() {
      return undefined;
    },
  };
}

/** Decide by action name, as the old test bundles did. */
export function byAction(table: Record<string, [PdpDecision['outcome'], string]>) {
  return stubPdp((_path, input) => {
    const hit = table[input?.action?.action as string];
    return hit ? { outcome: hit[0], ruleId: hit[1] } : { outcome: 'DENY', ruleId: 'default-deny' };
  });
}
