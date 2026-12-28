import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { getCatalog, type Catalog } from '../../src/compliance/catalog.js';
import { checkRuleMappings, computeGaps, formatGapReport } from '../../src/compliance/catalog-gaps.js';
import { listRegoRules, RegoRulesError, rulesInFile, type RegoPolicyRules } from '../../src/compliance/rego-rules.js';

const opaBin = process.env['AEGIS_OPA_BIN'] ?? 'opa';
const haveOpa = spawnSync(opaBin, ['version'], { encoding: 'utf8' }).status === 0;
// CI installs OPA; there the rule checks must run, never skip.
const needOpa = describe.skipIf(!haveOpa && !process.env['CI']);

function tempRego(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-rego-'));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}

function policy(policyId: string, ruleIds: string[]): [string, RegoPolicyRules] {
  return [policyId, { policyId, file: `${policyId}.rego`, ruleIds }];
}

needOpa('Rego rule extraction (WS2 M5)', () => {
  it('finds every policy and rule id in the repository Rego', () => {
    const rego = listRegoRules();
    expect([...rego.keys()]).toEqual([
      'aegis.authz',
      'aegis.build',
      'aegis.connect',
      'aegis.gateway',
      'aegis.model',
      'aegis.release',
      'aegis.step',
      'aegis.industry.finance',
      'aegis.industry.healthcare',
      'aegis.industry.logistics',
    ]);
    expect([...rego.values()].map((p) => p.ruleIds.length)).toEqual([15, 5, 8, 12, 7, 19, 13, 8, 7, 8]);
    for (const p of rego.values()) expect(p.ruleIds).toContain('default-deny');
    expect(rego.get('aegis.authz')!.ruleIds).toEqual(
      expect.arrayContaining(['missing-tool-scope', 'budget-exceeded', 'dev-environment-allow', 'system-admin-full-access'])
    );
    expect(rego.get('aegis.industry.finance')!.ruleIds).toContain('finance-dual-approval-over-100k');
  });

  it("agrees with the gateway policy's own rule catalog", () => {
    const out = JSON.parse(
      execFileSync(opaBin, ['eval', '--format', 'json', '-d', 'src/governance/policy/opa', 'data.aegis.gateway.catalog'], {
        encoding: 'utf8',
      })
    );
    const ids = (out.result[0].expressions[0].value as Array<{ id: string }>).map((r) => r.id);
    expect(listRegoRules().get('aegis.gateway')!.ruleIds).toEqual([...ids, 'default-deny'].sort());
  });

  it('reads each kind of rule id, skips test files and files without policy_id', () => {
    const dir = tempRego({
      'pack.rego': `package demo.pack
import rego.v1
policy_id := "demo.pack"
deny_rules["deny-a"] := "a" if input.a
require_approval_rules["approve-b"] := "b" if input.b
allow_rules["allow-c"] := "c" if input.c
default matched := {"default-deny": "none"}
candidate contains {"result": {"matched_rule": "candidate-d"}} if input.d
rules contains {"id": "set-e"} if input.e
default decision := {"rule_id": "default-f"}
`,
      'pack_test.rego': 'package demo.pack_test\npolicy_id := "demo.test"\n',
      'helpers.rego': 'package demo.helpers\nx := {"id": "not-a-policy"}\n',
    });
    const rego = listRegoRules([dir]);
    expect([...rego.keys()]).toEqual(['demo.pack']);
    expect(rego.get('demo.pack')!.ruleIds).toEqual([
      'allow-c',
      'approve-b',
      'candidate-d',
      'default-deny',
      'default-f',
      'deny-a',
      'set-e',
    ]);
    expect(rulesInFile(path.join(dir, 'helpers.rego'))).toBeNull();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('refuses two files that declare the same policy_id, and unparsable Rego', () => {
    const dup = tempRego({
      'a.rego': 'package a\npolicy_id := "same"\n',
      'b.rego': 'package b\npolicy_id := "same"\n',
    });
    expect(() => listRegoRules([dup])).toThrow(/policy_id same is declared in both/);
    const bad = tempRego({ 'bad.rego': 'package bad\npolicy_id := \n' });
    expect(() => listRegoRules([bad])).toThrow(RegoRulesError);
    fs.rmSync(dup, { recursive: true, force: true });
    fs.rmSync(bad, { recursive: true, force: true });
  });

  it('every rule the Rego can emit is mapped, and every mapping names a real rule', () => {
    expect(checkRuleMappings(getCatalog(), listRegoRules())).toEqual({ unmapped: [], unknown: [] });
  });

  it('`catalog rules` exits 0 on the repository', () => {
    const out = execFileSync('npx', ['tsx', 'src/cli/index.ts', 'catalog', 'rules'], { encoding: 'utf8' });
    expect(out).toContain('Rule mappings OK: 102 rule(s) across 10 polic(ies)');
  }, 30_000);
});

describe('rule mapping check (WS2 M5)', () => {
  it('reports rules without a mapping and mappings without a rule', () => {
    const rego = new Map([policy('aegis.gateway', ['default-deny', 'brand-new-rule'])]);
    const catalog = {
      mappings: [
        { policy_id: 'aegis.gateway', rule_id: 'default-deny', controls: [] },
        { policy_id: 'aegis.gateway', rule_id: 'renamed-rule', controls: [] },
        { policy_id: 'aegis.removed', rule_id: 'x', controls: [] },
      ],
    } as unknown as Catalog;
    expect(checkRuleMappings(catalog, rego)).toEqual({
      unmapped: ['aegis.gateway / brand-new-rule'],
      unknown: ['aegis.gateway / renamed-rule', 'aegis.removed / x'],
    });
  });
});

describe('repository mappings stay honest (D5)', () => {
  const catalog = getCatalog();

  it('never claim "implements": a rule covers only actions that pass through AEGIS', () => {
    const coverages = new Set(catalog.mappings.flatMap((m) => m.controls.map((c) => c.coverage)));
    expect(coverages.has('implements')).toBe(false);
  });

  it('map only two permissive rules to nothing, and say why', () => {
    const empty = catalog.mappings.filter((m) => m.controls.length === 0);
    expect(empty.map((m) => `${m.policy_id} / ${m.rule_id}`)).toEqual([
      'aegis.authz / dev-environment-allow',
      'aegis.release / release-allow-read',
    ]);
    for (const m of empty) expect(m.unmapped_reason).toMatch(/enforces nothing/);
  });

  it('say in every aegis.release rationale where that policy is enforced', () => {
    const release = catalog.mappings.filter((x) => x.policy_id === 'aegis.release');
    expect(release).toHaveLength(19);
    for (const m of release) {
      for (const c of m.controls) {
        expect(c.rationale, `${m.rule_id} → ${c.control}`).toContain('governed release service');
        expect(c.coverage, `${m.rule_id} → ${c.control}`).not.toBe('implements');
        // The agentic catalog's source is still pending verification (M7).
        expect(c.framework).not.toBe('owasp-agentic-top10-2026');
      }
    }
  });

  it('say in every aegis.authz rationale where that policy is enforced', () => {
    for (const m of catalog.mappings.filter((x) => x.policy_id === 'aegis.authz')) {
      for (const c of m.controls) {
        expect(c.rationale, `${m.rule_id} → ${c.control}`).toContain('governance API');
      }
    }
  });
});

describe('gap report (WS2 M5)', () => {
  it('counts only leaf controls and splits every framework into mapped and unmapped', () => {
    const report = computeGaps(getCatalog());
    const byId = Object.fromEntries(report.frameworks.map((f) => [f.framework, f]));
    expect(byId['nist-800-171-r2'].leafControls).toBe(110);
    expect(byId['nist-ai-rmf-1.0'].leafControls).toBe(72);
    expect(byId['owasp-llm-top10-2025'].leafControls).toBe(10);
    for (const f of report.frameworks) {
      expect(f.covered.length + f.gaps.length).toBe(f.leafControls);
      expect(f.byCoverage.implements + f.byCoverage.partial + f.byCoverage.supports).toBe(f.covered.length);
      expect(f.covered.every((c) => c.control.kind !== 'family' && c.control.kind !== 'function')).toBe(true);
    }
    expect(report.unmappedRules).toEqual([
      { rule: 'aegis.authz / dev-environment-allow', reason: expect.stringMatching(/enforces nothing/) },
      { rule: 'aegis.release / release-allow-read', reason: expect.stringMatching(/enforces nothing/) },
    ]);
  });

  it('keeps the strongest coverage per control and lists every rule behind it', () => {
    const catalog = {
      frameworks: [
        {
          id: 'fw',
          name: 'FW',
          version: '1',
          controls: [
            { framework: 'fw', id: 'A', title: 'Family A', kind: 'family' },
            { framework: 'fw', id: 'A.1', title: 'One', parent: 'A' },
            { framework: 'fw', id: 'A.2', title: 'Two', parent: 'A' },
          ],
        },
      ],
      mappings: [
        { policy_id: 'p', rule_id: 'r1', controls: [{ framework: 'fw', control: 'A.1', coverage: 'supports', rationale: '' }] },
        { policy_id: 'p', rule_id: 'r2', controls: [{ framework: 'fw', control: 'A.1', coverage: 'partial', rationale: '' }] },
        { policy_id: 'p', rule_id: 'r3', controls: [], unmapped_reason: 'nothing to map here at all' },
      ],
    } as unknown as Catalog;
    const [fw] = computeGaps(catalog).frameworks;
    expect(fw.leafControls).toBe(2);
    expect(fw.covered.map((c) => [c.control.id, c.coverage, c.rules])).toEqual([['A.1', 'partial', ['p / r1', 'p / r2']]]);
    expect(fw.gaps.map((c) => c.id)).toEqual(['A.2']);
    const text = formatGapReport(computeGaps(catalog));
    expect(text).toContain('FW 1 (fw): 1 of 2 controls mapped (implements 0, partial 1, supports 0); 1 unmapped');
    expect(text).toContain('    A.2  Two');
    expect(text).toContain('  p / r3: nothing to map here at all');
  });

  it('`catalog gaps --json` reports one framework and rejects an unknown one', () => {
    const out = JSON.parse(
      execFileSync('npx', ['tsx', 'src/cli/index.ts', 'catalog', 'gaps', '--json', '--framework', 'owasp-llm-top10-2025'], {
        encoding: 'utf8',
      })
    );
    expect(out.frameworks).toHaveLength(1);
    expect(out.frameworks[0].leaf_controls).toBe(10);
    expect(out.frameworks[0].mapped + out.frameworks[0].unmapped.length).toBe(10);

    const bad = spawnSync('npx', ['tsx', 'src/cli/index.ts', 'catalog', 'gaps', '--framework', 'nope'], { encoding: 'utf8' });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('unknown framework "nope"');
  }, 30_000);
});

needOpa('release policy rule catalog (Enterprise M1)', () => {
  it("agrees with the release policy's own rule catalog", () => {
    const out = JSON.parse(
      execFileSync(opaBin, ['eval', '--format', 'json', '-d', 'src/governance/policy/opa', 'data.aegis.release.catalog'], {
        encoding: 'utf8',
      })
    );
    const ids = (out.result[0].expressions[0].value as { id: string }[]).map((e) => e.id);
    expect(listRegoRules().get('aegis.release')!.ruleIds).toEqual([...ids, 'default-deny'].sort());
  });
});
