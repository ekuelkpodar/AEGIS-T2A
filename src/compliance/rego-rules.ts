/**
 * Lists the policy_id / rule_id pairs the AEGIS Rego can emit (WS2 M5), so
 * the catalog's mappings can be checked against the policies themselves.
 *
 * Rule ids are read from OPA's own parser output (`opa parse --format json`),
 * not with text patterns. A policy names itself with `policy_id := "<id>"`,
 * and its rule ids are:
 *   - string values of `id`, `rule_id` and `matched_rule` in object terms
 *     (aegis.authz candidates, aegis.gateway rule sets and defaults);
 *   - string keys of `deny_rules`, `require_approval_rules` and `allow_rules`
 *     (the industry packs);
 *   - string keys of the object a `default matched := {...}` rule returns
 *     (the industry packs' `default-deny`).
 * `*_test.rego` files are skipped.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const POLICY_DIRS = ['src/governance/policy/opa', 'policies/examples/industry'];

const ID_KEYS = new Set(['id', 'rule_id', 'matched_rule']);
const RULE_SET_HEADS = new Set(['deny_rules', 'require_approval_rules', 'allow_rules']);

interface Term {
  type: string;
  value: unknown;
}

interface RuleNode {
  default?: boolean;
  head: { name?: string; ref?: Term[]; value?: Term; key?: Term };
  body?: unknown;
}

export interface RegoPolicyRules {
  readonly policyId: string;
  readonly file: string;
  readonly ruleIds: readonly string[];
}

export class RegoRulesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegoRulesError';
  }
}

function opaBinary(): string {
  return process.env['AEGIS_OPA_BIN'] ?? 'opa';
}

function parse(file: string): { rules: RuleNode[] } {
  try {
    return JSON.parse(execFileSync(opaBinary(), ['parse', '--format', 'json', file], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }));
  } catch (err) {
    const stderr = String((err as { stderr?: unknown }).stderr ?? '').trim();
    throw new RegoRulesError(`could not parse ${file} with ${opaBinary()}: ${stderr || (err as Error).message}`);
  }
}

/** Calls `visit` on every term object in the tree. */
function walk(node: unknown, visit: (term: Term) => void): void {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
  } else if (node && typeof node === 'object') {
    const record = node as Record<string, unknown>;
    if (typeof record.type === 'string' && 'value' in record) visit(record as unknown as Term);
    for (const child of Object.values(record)) walk(child, visit);
  }
}

function stringOf(term: Term | undefined): string | undefined {
  return term?.type === 'string' && typeof term.value === 'string' ? term.value : undefined;
}

/** Extracts one policy file's id and rule ids. Returns null for a file without `policy_id`. */
export function rulesInFile(file: string): RegoPolicyRules | null {
  const ast = parse(file);
  let policyId: string | undefined;
  const ids = new Set<string>();

  for (const rule of ast.rules) {
    const name = rule.head.name ?? stringOf(rule.head.ref?.[0]) ?? (rule.head.ref?.[0]?.value as string | undefined);
    if (name === 'policy_id' && !rule.default) policyId = stringOf(rule.head.value) ?? policyId;

    if (name && RULE_SET_HEADS.has(name)) {
      const key = stringOf(rule.head.ref?.[1]) ?? stringOf(rule.head.key);
      if (key) ids.add(key);
    }

    if (name === 'matched' && rule.default && rule.head.value?.type === 'object') {
      for (const [k] of rule.head.value.value as Array<[Term, Term]>) {
        const key = stringOf(k);
        if (key) ids.add(key);
      }
    }

    walk(rule, (term) => {
      if (term.type !== 'object') return;
      for (const [k, v] of term.value as Array<[Term, Term]>) {
        const key = stringOf(k);
        const value = stringOf(v);
        if (key && value && ID_KEYS.has(key)) ids.add(value);
      }
    });
  }

  if (!policyId) return null;
  return { policyId, file, ruleIds: [...ids].sort() };
}

/** Every policy in `dirs` (default: the AEGIS policy directories), keyed by policy_id. */
export function listRegoRules(dirs: string[] = POLICY_DIRS): Map<string, RegoPolicyRules> {
  const out = new Map<string, RegoPolicyRules>();
  for (const dir of dirs) {
    for (const name of fs.readdirSync(dir).sort()) {
      if (!name.endsWith('.rego') || name.endsWith('_test.rego')) continue;
      const rules = rulesInFile(path.join(dir, name));
      if (!rules) continue;
      const prior = out.get(rules.policyId);
      if (prior) throw new RegoRulesError(`policy_id ${rules.policyId} is declared in both ${prior.file} and ${rules.file}`);
      out.set(rules.policyId, rules);
    }
  }
  return out;
}
