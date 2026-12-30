/**
 * API views of the compliance catalog (WS2 M6): what
 * GET /api/v1/compliance/controls and GET /api/v1/compliance/gaps return.
 *
 * Everything comes from the JSON catalog (compliance/catalog): framework
 * controls as published, plus the AEGIS policy-rule mappings with their
 * coverage level. Nothing here says a control is met.
 */

import { z } from 'zod';
import type { Catalog, CatalogControl, CatalogSource, Coverage } from './catalog.js';
import { computeGaps, type FrameworkGaps } from './catalog-gaps.js';
import { recordedTestedRules } from './tested-rules.js';

export const COVERAGE_NOTE =
  'Coverage is implements / partial / supports for actions that pass through AEGIS; no control is claimed as met. '
  + '"tested" says only that a test of the rule\'s policy names the rule.';

export class UnknownFrameworkError extends Error {
  readonly known: readonly string[];

  constructor(framework: string, known: readonly string[]) {
    super(`Unknown framework: ${framework}`);
    this.name = 'UnknownFrameworkError';
    this.known = known;
  }
}

export interface ControlRuleMapping {
  readonly policy_id: string;
  readonly rule_id: string;
  readonly coverage: Coverage;
  readonly rationale: string;
  /**
   * Whether a test of the rule's own policy names the rule (compliance/catalog/tested-rules.json, checked against the
   * Rego in CI). A dimension of its own: it says the rule has a test, not that the control is satisfied.
   */
  readonly tested: boolean;
  /** The test file that names the rule; present exactly when `tested` is true. */
  readonly test_file?: string;
}

export interface ControlView extends CatalogControl {
  /** AEGIS policy rules mapped to this control; empty when none is. */
  readonly mappings: readonly ControlRuleMapping[];
}

export interface FrameworkView {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly publisher: string;
  readonly source: CatalogSource;
  readonly controls: readonly ControlView[];
}

export interface ControlsView {
  readonly frameworks: readonly FrameworkView[];
  /** Number of controls across the returned frameworks. */
  readonly count: number;
  readonly note: string;
}

export interface GapsView {
  readonly frameworks: readonly FrameworkGaps[];
  /** Rules mapped to no control, with the stated reason. */
  readonly unmappedRules: readonly { rule: string; reason: string }[];
  readonly note: string;
}

const coverage = z.enum(['implements', 'supports', 'partial']);
const controlFields = {
  framework: z.string(),
  id: z.string(),
  title: z.string(),
  kind: z.string().optional(),
  family: z.string().optional(),
  parent: z.string().optional(),
  aliases: z.record(z.string(), z.string()).optional(),
};
const sourceSchema = z.object({ title: z.string(), url: z.string(), published: z.string(), retrieved: z.string().optional(), notes: z.string().optional() }).strict();

/**
 * What `GET /compliance/controls` answers, for the API reference. Coverage is one of implements, supports or
 * partial: there is no value here that says a control is met. A test parses the server's real answer with it.
 */
export const ControlsAnswerSchema = z.object({
  frameworks: z.array(z.object({
    id: z.string(),
    name: z.string(),
    version: z.string(),
    publisher: z.string(),
    source: sourceSchema,
    controls: z.array(z.object({
      ...controlFields,
      mappings: z.array(z.object({
        policy_id: z.string(), rule_id: z.string(), coverage, rationale: z.string(), tested: z.boolean(),
        /** Present exactly when `tested` is true. */
        test_file: z.string().optional(),
      }).strict()),
    }).strict()),
  }).strict()),
  count: z.number(),
  note: z.string(),
}).strict();

/** What `GET /compliance/gaps` answers, for the API reference. A test parses the server's real answer with it. */
export const GapsAnswerSchema = z.object({
  frameworks: z.array(z.object({
    framework: z.string(),
    name: z.string(),
    version: z.string(),
    leafControls: z.number(),
    covered: z.array(z.object({ control: z.object(controlFields).strict(), coverage, rules: z.array(z.string()) }).strict()),
    gaps: z.array(z.object(controlFields).strict()),
    byCoverage: z.object({ implements: z.number(), supports: z.number(), partial: z.number() }).strict(),
  }).strict()),
  unmappedRules: z.array(z.object({ rule: z.string(), reason: z.string() }).strict()),
  note: z.string(),
}).strict();

export function selectFrameworkIds(catalog: Catalog, framework: string | undefined): string[] {
  const known = catalog.frameworks.map((f) => f.id);
  if (framework === undefined) return known;
  if (!known.includes(framework)) throw new UnknownFrameworkError(framework, known);
  return [framework];
}

export function controlsView(catalog: Catalog, framework?: string): ControlsView {
  const ids = new Set(selectFrameworkIds(catalog, framework));
  const byControl = new Map<string, ControlRuleMapping[]>();
  const testedRules = recordedTestedRules(catalog.dir);
  for (const m of catalog.mappings) {
    const testFile = testedRules.get(`${m.policy_id} / ${m.rule_id}`);
    for (const ref of m.controls) {
      const key = `${ref.framework}\u0000${ref.control}`;
      const list = byControl.get(key) ?? [];
      list.push({ policy_id: m.policy_id, rule_id: m.rule_id, coverage: ref.coverage, rationale: ref.rationale, tested: testFile !== undefined, ...(testFile !== undefined ? { test_file: testFile } : {}) });
      byControl.set(key, list);
    }
  }
  const frameworks = catalog.frameworks
    .filter((fw) => ids.has(fw.id))
    .map((fw) => ({
      id: fw.id,
      name: fw.name,
      version: fw.version,
      publisher: fw.publisher,
      source: fw.source,
      controls: fw.controls.map((c) => ({ ...c, mappings: byControl.get(`${fw.id}\u0000${c.id}`) ?? [] })),
    }));
  return {
    frameworks,
    count: frameworks.reduce((n, fw) => n + fw.controls.length, 0),
    note: COVERAGE_NOTE,
  };
}

export function gapsView(catalog: Catalog, framework?: string): GapsView {
  const ids = new Set(selectFrameworkIds(catalog, framework));
  const report = computeGaps(catalog);
  return {
    frameworks: report.frameworks.filter((f) => ids.has(f.framework)),
    unmappedRules: report.unmappedRules,
    note: COVERAGE_NOTE,
  };
}
