/**
 * What one tenant's ledger holds for each mapped policy rule (Enterprise
 * M5: evidence as a dimension of its own, apart from "mapped" and
 * "tested").
 *
 * The ledger records the policy decision on the events that carry one, as
 * "policy[@revision]/rule/outcome". This counts a tenant's own such events
 * per rule and gives the time of the first and the latest. It reports dates
 * and counts; it calls nothing current, expired or sufficient, and nothing
 * here says a control is met. The counts are of the ledger as stored: the
 * tenant's export, verified elsewhere, is what shows those events are
 * whole and signed.
 */
import { z } from 'zod';
import { getAuditLedger } from '../audit/index.js';
import type { Catalog, CatalogSource, Coverage } from './catalog.js';
import { selectFrameworkIds } from './catalog-api.js';
import { recordedTestedRules } from './tested-rules.js';

export const EVIDENCE_NOTE =
  'Counts and dates of the policy decisions recorded in this tenant\'s ledger, per mapped rule. A decision recorded under a rule shows the rule was applied to an action; '
  + 'it does not show a control is met, and nothing here is called current or expired. Verify the events themselves with the tenant\'s audit export.';

export interface RecordedDecision {
  readonly policyId: string;
  readonly revision?: string;
  readonly ruleId: string;
  /** As recorded: ALLOW, DENY, REQUIRE_APPROVAL, UNAVAILABLE, ... with any obligations after a plus sign removed. */
  readonly outcome: string;
}

/** Reads "policy[@revision]/rule/outcome[+obligations]". Null for text that is not of that form. */
export function parsePolicyDecision(text: string): RecordedDecision | null {
  const lastSlash = text.lastIndexOf('/');
  const ruleSlash = text.lastIndexOf('/', lastSlash - 1);
  if (lastSlash < 0 || ruleSlash < 0) return null;
  const head = text.slice(0, ruleSlash);
  const ruleId = text.slice(ruleSlash + 1, lastSlash);
  const outcome = text.slice(lastSlash + 1).split('+')[0] ?? '';
  const at = head.indexOf('@');
  const policyId = at < 0 ? head : head.slice(0, at);
  if (!policyId || !ruleId || !outcome) return null;
  return { policyId, ...(at < 0 ? {} : { revision: head.slice(at + 1) }), ruleId, outcome };
}

export interface RuleEvidence {
  /** Events of this tenant that record a decision under the rule. */
  readonly events: number;
  readonly byOutcome: Readonly<Record<string, number>>;
  /** Present exactly when `events` is above zero. */
  readonly firstAt?: string;
  readonly latestAt?: string;
}

export interface EvidenceMapping {
  readonly policy_id: string;
  readonly rule_id: string;
  readonly coverage: Coverage;
  readonly tested: boolean;
  readonly evidence: RuleEvidence;
}

export interface TenantEvidenceView {
  readonly tenantId: string;
  readonly frameworks: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly version: string;
    readonly source: CatalogSource;
    /** Only controls some rule is mapped to; the others are in GET /compliance/gaps. */
    readonly controls: ReadonlyArray<{ readonly id: string; readonly title: string; readonly mappings: readonly EvidenceMapping[] }>;
  }>;
  /** Recorded decisions under a policy and rule the catalog does not map, such as a policy service that did not answer. */
  readonly unmappedDecisions: ReadonlyArray<{ readonly policy_id: string; readonly rule_id: string } & RuleEvidence>;
  /** Events whose decision text could not be read. */
  readonly unreadableDecisions: number;
  readonly note: string;
}

interface Tally { events: number; byOutcome: Record<string, number>; firstAt?: string; latestAt?: string }

function toEvidence(tally: Tally | undefined): RuleEvidence {
  if (!tally) return { events: 0, byOutcome: {} };
  return { events: tally.events, byOutcome: tally.byOutcome, ...(tally.firstAt ? { firstAt: tally.firstAt } : {}), ...(tally.latestAt ? { latestAt: tally.latestAt } : {}) };
}

const ruleEvidenceFields = {
  events: z.number(),
  byOutcome: z.record(z.string(), z.number()),
  /** Present exactly when `events` is above zero. */
  firstAt: z.string().optional(),
  latestAt: z.string().optional(),
};

/**
 * What `GET /tenant/compliance/evidence` answers, for the API reference. Coverage is one of implements,
 * supports or partial: there is no value here that says a control is met. A test parses the server's real
 * answer with it. No field is taken that is not named here.
 */
export const TenantEvidenceAnswerSchema = z.object({
  tenantId: z.string(),
  frameworks: z.array(z.object({
    id: z.string(),
    name: z.string(),
    version: z.string(),
    source: z.object({ title: z.string(), url: z.string(), published: z.string(), retrieved: z.string().optional(), notes: z.string().optional() }).strict(),
    controls: z.array(z.object({
      id: z.string(),
      title: z.string(),
      mappings: z.array(z.object({
        policy_id: z.string(),
        rule_id: z.string(),
        coverage: z.enum(['implements', 'supports', 'partial']),
        tested: z.boolean(),
        evidence: z.object(ruleEvidenceFields).strict(),
      }).strict()),
    }).strict()),
  }).strict()),
  unmappedDecisions: z.array(z.object({ policy_id: z.string(), rule_id: z.string(), ...ruleEvidenceFields }).strict()),
  unreadableDecisions: z.number(),
  note: z.string(),
}).strict();

/** `tenantId` must come from the caller's authenticated identity, never from the request. */
export function tenantEvidenceView(catalog: Catalog, tenantId: string, framework?: string): TenantEvidenceView {
  const ids = new Set(selectFrameworkIds(catalog, framework));
  const byRule = new Map<string, Tally>();
  let unreadableDecisions = 0;
  for (const row of getAuditLedger().policyDecisionCounts(tenantId)) {
    const decision = parsePolicyDecision(row.policyDecision);
    if (!decision) { unreadableDecisions += row.events; continue; }
    const key = `${decision.policyId}\u0000${decision.ruleId}`;
    const tally = byRule.get(key) ?? { events: 0, byOutcome: {} };
    tally.events += row.events;
    tally.byOutcome[decision.outcome] = (tally.byOutcome[decision.outcome] ?? 0) + row.events;
    if (!tally.firstAt || row.firstAt < tally.firstAt) tally.firstAt = row.firstAt;
    if (!tally.latestAt || row.latestAt > tally.latestAt) tally.latestAt = row.latestAt;
    byRule.set(key, tally);
  }

  const testedRules = recordedTestedRules(catalog.dir);
  const known = new Set(catalog.mappings.map((m) => `${m.policy_id}\u0000${m.rule_id}`));
  const frameworks = catalog.frameworks.filter((fw) => ids.has(fw.id)).map((fw) => ({
    id: fw.id, name: fw.name, version: fw.version, source: fw.source,
    controls: fw.controls.map((control) => ({
      id: control.id, title: control.title,
      mappings: catalog.mappings.flatMap((m) => m.controls.filter((ref) => ref.framework === fw.id && ref.control === control.id).map((ref) => ({
        policy_id: m.policy_id, rule_id: m.rule_id, coverage: ref.coverage, tested: testedRules.has(`${m.policy_id} / ${m.rule_id}`),
        evidence: toEvidence(byRule.get(`${m.policy_id}\u0000${m.rule_id}`)),
      }))),
    })).filter((control) => control.mappings.length > 0),
  }));
  const unmappedDecisions = [...byRule.entries()].filter(([key]) => !known.has(key)).map(([key, tally]) => {
    const [policy_id, rule_id] = key.split('\u0000') as [string, string];
    return { policy_id, rule_id, ...toEvidence(tally) };
  });
  return { tenantId, frameworks, unmappedDecisions, unreadableDecisions, note: EVIDENCE_NOTE };
}
