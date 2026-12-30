/**
 * Enterprise M5: "tested" is a dimension of its own beside "mapped". The
 * record of which rules a test names is checked against the Rego, and the
 * compliance view shows a rule as tested only when the record says so.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { getCatalog, loadCatalog } from '../../src/compliance/catalog.js';
import { controlsView } from '../../src/compliance/catalog-api.js';
import { listRegoRules } from '../../src/compliance/rego-rules.js';
import { recordedTestedRules, TESTED_RULES_FILE, testedRulesDocument, testedRulesFromRego, testedRulesProblems } from '../../src/compliance/tested-rules.js';

const opaBin = process.env['AEGIS_OPA_BIN'] ?? 'opa';
const haveOpa = spawnSync(opaBin, ['version'], { encoding: 'utf8' }).status === 0;
// CI installs OPA; there these must run, never skip.
const needOpa = describe.skipIf(!haveOpa && !process.env['CI']);

function tempDir(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-tested-'));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}

const PACK = `package demo.pack
import rego.v1
policy_id := "demo.pack"
deny_rules["deny-a"] := "a" if input.a
deny_rules["deny-b"] := "b" if input.b
`;

needOpa('which rules a test names', () => {
  it('the record in the catalog says what the Rego says, for every rule', () => {
    const rego = listRegoRules();
    expect(testedRulesProblems(getCatalog().dir, rego)).toEqual([]);
    const total = [...rego.values()].reduce((n, p) => n + p.ruleIds.length, 0);
    expect(recordedTestedRules(getCatalog().dir).size).toBe(total);
  });

  it('a rule its policy\'s test does not name is not tested; a mention in a comment or in another policy\'s test does not count', () => {
    const dir = tempDir({
      'pack.rego': PACK,
      'pack_test.rego': 'package demo.pack_test\nimport rego.v1\n# deny-b is only in this comment\ntest_a if data.demo.pack.deny_rules["deny-a"] == "a" with input as {"a": true}\n',
      'other_test.rego': 'package demo.other_test\nimport rego.v1\ntest_b if "deny-b" == "deny-b"\n',
    });
    const { tested, untested } = testedRulesFromRego(listRegoRules([dir]));
    expect(tested.map((t) => t.rule_id)).toEqual(['deny-a']);
    expect(tested[0]!.test_file.endsWith('pack_test.rego')).toBe(true);
    expect(untested).toEqual(['demo.pack / deny-b']);
  });

  it('a policy with no test file has no tested rule', () => {
    const { tested, untested } = testedRulesFromRego(listRegoRules([tempDir({ 'pack.rego': PACK })]));
    expect([tested, untested]).toEqual([[], ['demo.pack / deny-a', 'demo.pack / deny-b']]);
  });

  it('a record that says more than the Rego does is reported, and so is a missing one', () => {
    const regoDir = tempDir({ 'pack.rego': PACK, 'pack_test.rego': 'package demo.pack_test\nimport rego.v1\ntest_a if data.demo.pack.deny_rules["deny-a"] == "a" with input as {"a": true}\n' });
    const rego = listRegoRules([regoDir]);
    const { tested } = testedRulesFromRego(rego);
    const current = tempDir({ [TESTED_RULES_FILE]: testedRulesDocument(tested) });
    expect(testedRulesProblems(current, rego)).toEqual(['no test of its policy names the rule: demo.pack / deny-b']);

    const overstated = tempDir({ [TESTED_RULES_FILE]: testedRulesDocument([...tested, { policy_id: 'demo.pack', rule_id: 'deny-b', test_file: 'pack_test.rego' }]) });
    expect(testedRulesProblems(overstated, rego).at(-1)).toContain('does not say what the Rego says');
    expect(testedRulesProblems(tempDir({}), rego).at(-1)).toContain('does not say what the Rego says');
  });
});

describe('the compliance view', () => {
  it('shows each mapping as tested, with the test file, from the record', () => {
    const mappings = controlsView(getCatalog()).frameworks.flatMap((f) => f.controls.flatMap((c) => c.mappings));
    expect(mappings.length).toBeGreaterThan(0);
    expect(mappings.every((m) => m.tested && m.test_file!.endsWith('_test.rego') && fs.existsSync(m.test_file!))).toBe(true);
  });

  it('shows nothing as tested when the record is missing, unreadable, or does not list the rule', () => {
    const source = getCatalog().dir;
    const tested = (prepare: (dir: string) => void): boolean[] => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-catalog-'));
      fs.cpSync(source, dir, { recursive: true });
      prepare(dir);
      return controlsView(loadCatalog(dir)).frameworks.flatMap((f) => f.controls.flatMap((c) => c.mappings.map((m) => m.tested)));
    };
    expect(tested((dir) => fs.rmSync(path.join(dir, TESTED_RULES_FILE))).some(Boolean)).toBe(false);
    expect(tested((dir) => fs.writeFileSync(path.join(dir, TESTED_RULES_FILE), '{ not json')).some(Boolean)).toBe(false);
    const one = tested((dir) => fs.writeFileSync(path.join(dir, TESTED_RULES_FILE), testedRulesDocument([{ policy_id: 'aegis.authz', rule_id: 'default-deny', test_file: 'src/governance/policy/opa/aegis_test.rego' }])));
    expect([one.some(Boolean), one.every(Boolean)]).toEqual([true, false]);
  });
});
