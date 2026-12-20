/**
 * Coverage checks over the compliance catalog (WS2 M5).
 *
 * - `checkRuleMappings`: every policy_id / rule_id the Rego can emit has a
 *   mapping entry, and every mapping entry names a rule that exists.
 * - `computeGaps`: per framework, which controls no AEGIS rule maps to.
 *   Only leaf controls (those no other control names as parent) count, so a
 *   family or function is never reported as covered or as a gap.
 */

import type { Catalog, CatalogControl, Coverage } from './catalog.js';
import type { RegoPolicyRules } from './rego-rules.js';

export interface RuleMappingProblems {
  /** Rules the Rego can emit that no mapping entry covers. */
  readonly unmapped: readonly string[];
  /** Mapping entries whose policy or rule does not exist in the Rego. */
  readonly unknown: readonly string[];
}

export function checkRuleMappings(catalog: Catalog, rego: ReadonlyMap<string, RegoPolicyRules>): RuleMappingProblems {
  const emitted = new Set<string>();
  for (const policy of rego.values()) {
    for (const rule of policy.ruleIds) emitted.add(`${policy.policyId} / ${rule}`);
  }
  const mapped = new Set(catalog.mappings.map((m) => `${m.policy_id} / ${m.rule_id}`));
  return {
    unmapped: [...emitted].filter((r) => !mapped.has(r)).sort(),
    unknown: [...mapped].filter((r) => !emitted.has(r)).sort(),
  };
}

export interface ControlCoverage {
  readonly control: CatalogControl;
  /** Strongest coverage any rule gives this control (implements > partial > supports). */
  readonly coverage: Coverage;
  /** "policy_id / rule_id" of every rule mapped to it. */
  readonly rules: readonly string[];
}

export interface FrameworkGaps {
  readonly framework: string;
  readonly name: string;
  readonly version: string;
  readonly leafControls: number;
  readonly covered: readonly ControlCoverage[];
  readonly gaps: readonly CatalogControl[];
  readonly byCoverage: Readonly<Record<Coverage, number>>;
}

export interface GapReport {
  readonly frameworks: readonly FrameworkGaps[];
  /** Rules mapped to no control, with the stated reason. */
  readonly unmappedRules: readonly { rule: string; reason: string }[];
}

const STRENGTH: Record<Coverage, number> = { supports: 1, partial: 2, implements: 3 };

export function computeGaps(catalog: Catalog): GapReport {
  const frameworks = catalog.frameworks.map((fw) => {
    const parents = new Set(fw.controls.map((c) => c.parent).filter((p): p is string => p !== undefined));
    const leaves = fw.controls.filter((c) => !parents.has(c.id));
    const hits = new Map<string, { coverage: Coverage; rules: string[] }>();
    for (const m of catalog.mappings) {
      for (const ref of m.controls) {
        if (ref.framework !== fw.id) continue;
        const hit = hits.get(ref.control) ?? { coverage: ref.coverage, rules: [] };
        if (STRENGTH[ref.coverage] > STRENGTH[hit.coverage]) hit.coverage = ref.coverage;
        hit.rules.push(`${m.policy_id} / ${m.rule_id}`);
        hits.set(ref.control, hit);
      }
    }
    const covered: ControlCoverage[] = [];
    const gaps: CatalogControl[] = [];
    const byCoverage: Record<Coverage, number> = { implements: 0, partial: 0, supports: 0 };
    for (const control of leaves) {
      const hit = hits.get(control.id);
      if (hit) {
        covered.push({ control, coverage: hit.coverage, rules: hit.rules.sort() });
        byCoverage[hit.coverage] += 1;
      } else {
        gaps.push(control);
      }
    }
    return { framework: fw.id, name: fw.name, version: fw.version, leafControls: leaves.length, covered, gaps, byCoverage };
  });
  const unmappedRules = catalog.mappings
    .filter((m) => m.controls.length === 0)
    .map((m) => ({ rule: `${m.policy_id} / ${m.rule_id}`, reason: m.unmapped_reason ?? '' }));
  return { frameworks, unmappedRules };
}

/** Plain-text rendering of a gap report, for `aegis catalog gaps`. */
export function formatGapReport(report: GapReport, frameworkFilter?: string): string {
  const lines: string[] = [
    'AEGIS policy coverage by framework. Coverage is implements / partial / supports; no control is claimed as met.',
  ];
  for (const fw of report.frameworks) {
    if (frameworkFilter && fw.framework !== frameworkFilter) continue;
    lines.push(
      '',
      `${fw.name} ${fw.version} (${fw.framework}): ${fw.covered.length} of ${fw.leafControls} controls mapped ` +
        `(implements ${fw.byCoverage.implements}, partial ${fw.byCoverage.partial}, supports ${fw.byCoverage.supports}); ` +
        `${fw.gaps.length} unmapped`
    );
    for (const c of fw.covered) lines.push(`  [${c.coverage}] ${c.control.id}  ${c.rules.join(', ')}`);
    if (fw.gaps.length) lines.push('  Unmapped:');
    for (const c of fw.gaps) lines.push(`    ${c.id}  ${c.title}`);
  }
  if (report.unmappedRules.length && !frameworkFilter) {
    lines.push('', 'Rules mapped to no control:');
    for (const r of report.unmappedRules) lines.push(`  ${r.rule}: ${r.reason}`);
  }
  return lines.join('\n');
}
