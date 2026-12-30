/**
 * Which policy rules a Rego test names (Enterprise M5: "tested" as a
 * dimension of its own, apart from "mapped").
 *
 * `compliance/catalog/tested-rules.json` lists, for each rule, the test
 * file of its policy that names its rule id. It is written from the Rego by
 * `aegis catalog rules --write-tested` and checked against the Rego by
 * `aegis catalog rules`, which CI runs: the file cannot say a rule is
 * tested when no test names it. What it shows is narrow: a test of that
 * policy mentions the rule id. It does not show that the rule is right, and
 * says nothing about the control the rule is mapped to.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { RegoPolicyRules } from './rego-rules.js';

export const TESTED_RULES_FILE = 'tested-rules.json';

export interface TestedRule {
  readonly policy_id: string;
  readonly rule_id: string;
  /** Repository-relative path of the test file that names the rule id. */
  readonly test_file: string;
}

export interface TestedRulesFile {
  readonly schema_version: '1';
  readonly description: string;
  readonly rules: readonly TestedRule[];
}

const DESCRIPTION =
  'For each policy rule, the Rego test file of its policy that names its rule id. Written by `aegis catalog rules --write-tested` and checked against the Rego by `aegis catalog rules`. '
  + 'It shows that a test mentions the rule, not that the rule is correct, and nothing about any control.';

/** Every string literal in a Rego file, from OPA's own parser. */
function stringsIn(file: string): Set<string> {
  const out = new Set<string>();
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (node && typeof node === 'object') {
      const record = node as Record<string, unknown>;
      if (record['type'] === 'string' && typeof record['value'] === 'string') out.add(record['value']);
      Object.values(record).forEach(walk);
    }
  };
  walk(JSON.parse(execFileSync(process.env['AEGIS_OPA_BIN'] ?? 'opa', ['parse', '--format', 'json', file], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })));
  return out;
}

/** From the Rego: the rules a test of their own policy names, and those none does. A policy `x.rego` is tested by `x_test.rego` beside it. */
export function testedRulesFromRego(rego: ReadonlyMap<string, RegoPolicyRules>): { tested: TestedRule[]; untested: string[] } {
  const tested: TestedRule[] = [];
  const untested: string[] = [];
  for (const policy of rego.values()) {
    const testFile = policy.file.replace(/\.rego$/, '_test.rego');
    const named = fs.existsSync(testFile) ? stringsIn(testFile) : new Set<string>();
    for (const ruleId of policy.ruleIds) {
      if (named.has(ruleId)) tested.push({ policy_id: policy.policyId, rule_id: ruleId, test_file: testFile.split(path.sep).join('/') });
      else untested.push(`${policy.policyId} / ${ruleId}`);
    }
  }
  const order = (a: TestedRule, b: TestedRule): number => `${a.policy_id}\u0000${a.rule_id}`.localeCompare(`${b.policy_id}\u0000${b.rule_id}`);
  return { tested: tested.sort(order), untested: untested.sort() };
}

export function testedRulesDocument(tested: readonly TestedRule[]): string {
  const file: TestedRulesFile = { schema_version: '1', description: DESCRIPTION, rules: tested };
  return `${JSON.stringify(file, null, 2)}\n`;
}

const cache = new Map<string, ReadonlyMap<string, string>>();

/**
 * The recorded file, as "policy_id / rule_id" -> test file. Empty when there is no file or it cannot be read:
 * a rule is then shown as not recorded as tested, never as tested.
 */
export function recordedTestedRules(catalogDir: string): ReadonlyMap<string, string> {
  const cached = cache.get(catalogDir);
  if (cached) return cached;
  const out = new Map<string, string>();
  try {
    const file = JSON.parse(fs.readFileSync(path.join(catalogDir, TESTED_RULES_FILE), 'utf8')) as Partial<TestedRulesFile>;
    for (const rule of Array.isArray(file.rules) ? file.rules : []) {
      if (typeof rule?.policy_id === 'string' && typeof rule.rule_id === 'string' && typeof rule.test_file === 'string') out.set(`${rule.policy_id} / ${rule.rule_id}`, rule.test_file);
    }
  } catch { /* no file: nothing is recorded as tested */ }
  cache.set(catalogDir, out);
  return out;
}

/** Whether the recorded file says exactly what the Rego says. */
export function testedRulesProblems(catalogDir: string, rego: ReadonlyMap<string, RegoPolicyRules>): string[] {
  const { tested, untested } = testedRulesFromRego(rego);
  const problems = untested.map((rule) => `no test of its policy names the rule: ${rule}`);
  let recorded = '';
  try { recorded = fs.readFileSync(path.join(catalogDir, TESTED_RULES_FILE), 'utf8'); } catch { /* reported below */ }
  if (recorded !== testedRulesDocument(tested)) problems.push(`${TESTED_RULES_FILE} does not say what the Rego says; write it again with: aegis catalog rules --write-tested`);
  return problems;
}
