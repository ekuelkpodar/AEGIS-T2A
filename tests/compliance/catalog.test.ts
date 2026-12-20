import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { CatalogValidationError, DEFAULT_CATALOG_DIR, getCatalog, loadCatalog } from '../../src/compliance/catalog.js';

const REAL_SCHEMA_DIR = path.join(DEFAULT_CATALOG_DIR, 'schema');
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function framework(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: '1',
    id: 'demo-fw',
    name: 'Demo Framework',
    version: '1.0',
    publisher: 'Example Publisher',
    source: { title: 'Demo Framework 1.0', url: 'https://example.org/demo', published: '2024-01' },
    controls: [
      { id: 'D', title: 'Domain', kind: 'family' },
      { id: 'D.1', title: 'First requirement', kind: 'requirement', parent: 'D', aliases: { alt: 'X-1' } },
      { id: 'D.2', title: 'Second requirement', kind: 'requirement', parent: 'D', aliases: { alt: 'X-2' } },
    ],
    ...overrides,
  };
}

function mappingSet(mappings: unknown[], id = 'aegis-policies'): Record<string, unknown> {
  return { schema_version: '1', id, mappings };
}

const goodMapping = {
  policy_id: 'aegis.gateway',
  rule_id: 'deny-destructive',
  controls: [
    {
      framework: 'demo-fw',
      control: 'D.1',
      coverage: 'implements',
      rationale: 'The gateway denies destructive intents before planning.',
    },
    {
      framework: 'demo-fw',
      control: 'D.2',
      coverage: 'supports',
      rationale: 'Each denial is written to the signed audit ledger as evidence.',
    },
  ],
};

/** Builds a catalog directory with the real schemas plus the given files. */
function makeCatalog(files: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-catalog-'));
  temps.push(dir);
  fs.cpSync(REAL_SCHEMA_DIR, path.join(dir, 'schema'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'frameworks'));
  fs.mkdirSync(path.join(dir, 'mappings'));
  for (const [rel, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, rel), typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
  return dir;
}

function problemsOf(dir: string): string[] {
  try {
    loadCatalog(dir);
  } catch (err) {
    expect(err).toBeInstanceOf(CatalogValidationError);
    return [...(err as CatalogValidationError).problems];
  }
  throw new Error('expected the catalog to be rejected');
}

describe('compliance catalog loader (WS2 M1)', () => {
  it('loads the repository catalog', () => {
    const catalog = getCatalog();
    expect(catalog.dir).toBe(DEFAULT_CATALOG_DIR);
    expect(getCatalog()).toBe(catalog);
  });

  it('loads frameworks and mappings and answers the typed accessors', () => {
    const dir = makeCatalog({
      'frameworks/demo-fw.json': framework(),
      'mappings/aegis-policies.json': mappingSet([goodMapping]),
    });
    const catalog = loadCatalog(dir);

    expect(catalog.frameworks.map((f) => f.id)).toEqual(['demo-fw']);
    expect(catalog.getFramework('demo-fw')?.source.published).toBe('2024-01');
    expect(catalog.getControl('demo-fw', 'D.1')).toMatchObject({
      framework: 'demo-fw',
      title: 'First requirement',
      parent: 'D',
      aliases: { alt: 'X-1' },
    });
    expect(catalog.getControl('demo-fw', 'nope')).toBeUndefined();
    expect(catalog.getControl('other-fw', 'D.1')).toBeUndefined();

    const mapped = catalog.controlsFor('aegis.gateway', 'deny-destructive');
    expect(mapped.map((m) => [m.control, m.coverage, m.title])).toEqual([
      ['D.1', 'implements', 'First requirement'],
      ['D.2', 'supports', 'Second requirement'],
    ]);
    expect(catalog.controlsFor('aegis.gateway', 'unmapped-rule')).toEqual([]);
    expect(catalog.mappings[0].mappingSet).toBe('aegis-policies');
  });

  it('freezes everything it returns', () => {
    const dir = makeCatalog({
      'frameworks/demo-fw.json': framework(),
      'mappings/aegis-policies.json': mappingSet([goodMapping]),
    });
    const catalog = loadCatalog(dir);
    const control = catalog.getControl('demo-fw', 'D.1')!;

    expect(Object.isFrozen(catalog)).toBe(true);
    expect(Object.isFrozen(catalog.frameworks)).toBe(true);
    expect(Object.isFrozen(control)).toBe(true);
    expect(Object.isFrozen(control.aliases)).toBe(true);
    expect(Object.isFrozen(catalog.getFramework('demo-fw')!.source)).toBe(true);
    expect(Object.isFrozen(catalog.mappings[0].controls[0])).toBe(true);
    expect(Object.isFrozen(catalog.controlsFor('aegis.gateway', 'deny-destructive'))).toBe(true);
    expect(() => {
      (control as { title: string }).title = 'changed';
    }).toThrow(TypeError);
  });

  it('reports schema violations with the file and JSON path', () => {
    const bad = framework({
      version: '',
      source: { title: 'x', url: 'http://insecure.example', published: 'January 2024' },
      extra: true,
    });
    (bad.controls as Array<Record<string, unknown>>)[1].status = 'met';
    const problems = problemsOf(makeCatalog({ 'frameworks/demo-fw.json': bad }));

    expect(problems).toEqual(
      expect.arrayContaining([
        'frameworks/demo-fw.json: $.version: must be at least 1 characters',
        'frameworks/demo-fw.json: $.source.url: does not match ^https://',
        expect.stringMatching(/^frameworks\/demo-fw\.json: \$\.source\.published: does not match/),
        'frameworks/demo-fw.json: $.extra: unknown property',
        'frameworks/demo-fw.json: $.controls[1].status: unknown property',
      ])
    );
  });

  it('rejects a coverage that claims a control is met (D5)', () => {
    const mapping = {
      ...goodMapping,
      controls: [{ ...goodMapping.controls[0], coverage: 'met' }],
    };
    const problems = problemsOf(
      makeCatalog({
        'frameworks/demo-fw.json': framework(),
        'mappings/aegis-policies.json': mappingSet([mapping]),
      })
    );
    expect(problems).toEqual([
      'mappings/aegis-policies.json: $.mappings[0].controls[0].coverage: must be one of "implements", "supports", "partial"',
    ]);
  });

  it('requires a written rationale, and controls or an unmapped_reason but not both', () => {
    const reason = 'Loosens policy in development; enforces nothing.';
    const problems = problemsOf(
      makeCatalog({
        'frameworks/demo-fw.json': framework(),
        'mappings/aegis-policies.json': mappingSet([
          { policy_id: 'p', rule_id: 'r1', controls: [] },
          { policy_id: 'p', rule_id: 'r2', controls: [{ ...goodMapping.controls[0], rationale: 'yes' }] },
          { policy_id: 'p', rule_id: 'r3', controls: [goodMapping.controls[0]], unmapped_reason: reason },
          { policy_id: 'p', rule_id: 'r4', controls: [], unmapped_reason: 'too short' },
        ]),
      })
    );
    expect(problems).toEqual([
      'mappings/aegis-policies.json: $.mappings[1].controls[0].rationale: must be at least 20 characters',
      'mappings/aegis-policies.json: $.mappings[3].unmapped_reason: must be at least 20 characters',
    ]);

    const semantic = problemsOf(
      makeCatalog({
        'frameworks/demo-fw.json': framework(),
        'mappings/aegis-policies.json': mappingSet([
          { policy_id: 'p', rule_id: 'r1', controls: [] },
          { policy_id: 'p', rule_id: 'r3', controls: [goodMapping.controls[0]], unmapped_reason: reason },
        ]),
      })
    );
    expect(semantic).toEqual([
      'mappings/aegis-policies.json: mappings[0] (p / r1): lists no controls and gives no unmapped_reason',
      'mappings/aegis-policies.json: mappings[1] (p / r3): has both controls and an unmapped_reason',
    ]);

    const ok = loadCatalog(
      makeCatalog({
        'frameworks/demo-fw.json': framework(),
        'mappings/aegis-policies.json': mappingSet([{ policy_id: 'p', rule_id: 'dev', controls: [], unmapped_reason: reason }]),
      })
    );
    expect(ok.controlsFor('p', 'dev')).toEqual([]);
    expect(ok.mappings[0].unmapped_reason).toBe(reason);
  });

  it('rejects duplicate control ids and aliases', () => {
    const controls = [
      { id: 'D.1', title: 'One', aliases: { alt: 'X-1' } },
      { id: 'D.1', title: 'One again' },
      { id: 'D.3', title: 'Three', aliases: { alt: 'X-1' } },
    ];
    const problems = problemsOf(makeCatalog({ 'frameworks/demo-fw.json': framework({ controls }) }));
    expect(problems).toEqual([
      'frameworks/demo-fw.json: duplicate control id "D.1"',
      'frameworks/demo-fw.json: alias alt "X-1" is used by both "D.1" and "D.3"',
    ]);
  });

  it('rejects unknown parents and parent cycles', () => {
    const controls = [
      { id: 'A', title: 'A', parent: 'B' },
      { id: 'B', title: 'B', parent: 'A' },
      { id: 'C', title: 'C', parent: 'missing' },
      { id: 'S', title: 'Self', parent: 'S' },
    ];
    const problems = problemsOf(makeCatalog({ 'frameworks/demo-fw.json': framework({ controls }) }));
    expect(problems).toEqual([
      'frameworks/demo-fw.json: control "A" is in a parent cycle',
      'frameworks/demo-fw.json: control "B" is in a parent cycle',
      'frameworks/demo-fw.json: control "C" has unknown parent "missing"',
      'frameworks/demo-fw.json: control "S" is in a parent cycle',
    ]);
  });

  it('rejects dangling framework and control references in mappings', () => {
    const mapping = {
      policy_id: 'aegis.authz',
      rule_id: 'missing-tool-scope',
      controls: [
        { ...goodMapping.controls[0], framework: 'no-such-fw' },
        { ...goodMapping.controls[0], control: 'D.99' },
      ],
    };
    const problems = problemsOf(
      makeCatalog({
        'frameworks/demo-fw.json': framework(),
        'mappings/aegis-policies.json': mappingSet([mapping]),
      })
    );
    expect(problems).toEqual([
      'mappings/aegis-policies.json: mappings[0] (aegis.authz / missing-tool-scope): unknown framework "no-such-fw"',
      'mappings/aegis-policies.json: mappings[0] (aegis.authz / missing-tool-scope): unknown control demo-fw "D.99"',
    ]);
  });

  it('rejects a rule mapped twice, across files too, and a control listed twice in one entry', () => {
    const twice = { ...goodMapping, controls: [goodMapping.controls[0], goodMapping.controls[0]] };
    const problems = problemsOf(
      makeCatalog({
        'frameworks/demo-fw.json': framework(),
        'mappings/a-set.json': mappingSet([goodMapping], 'a-set'),
        'mappings/b-set.json': mappingSet([goodMapping, { ...twice, rule_id: 'other' }], 'b-set'),
      })
    );
    expect(problems).toEqual([
      'mappings/b-set.json: mappings[0] (aegis.gateway / deny-destructive): already mapped in mappings/a-set.json',
      'mappings/b-set.json: mappings[1] (aegis.gateway / other): control demo-fw "D.1" listed twice',
    ]);
  });

  it('rejects ids that differ from the file name, stray files and invalid JSON', () => {
    const problems = problemsOf(
      makeCatalog({
        'frameworks/renamed.json': framework(),
        'frameworks/notes.yaml': 'id: demo',
        'frameworks/broken.json': '{ "id": ',
        'mappings/aegis-policies.json': mappingSet([], 'something-else'),
      })
    );
    expect(problems).toEqual([
      expect.stringMatching(/^frameworks\/broken\.json: not valid JSON/),
      'frameworks/notes.yaml: only .json files are allowed here',
      'frameworks/renamed.json: id "demo-fw" must match the file name',
      'mappings/aegis-policies.json: id "something-else" must match the file name',
    ]);
  });

  it('collects every problem into one error message', () => {
    const dir = makeCatalog({
      'frameworks/demo-fw.json': framework({ name: '' }),
      'mappings/aegis-policies.json': mappingSet([{ ...goodMapping, controls: [{ ...goodMapping.controls[0], framework: 'x' }] }]),
    });
    expect(() => loadCatalog(dir)).toThrow(/is invalid \(2 problem\(s\)\)/);
  });

  it('`catalog validate` exits 0 on a good catalog and 1 listing problems on a bad one', () => {
    const run = (dir: string): { code: number; out: string } => {
      try {
        const out = execFileSync('npx', ['tsx', 'src/cli/index.ts', 'catalog', 'validate', '--dir', dir], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        return { code: 0, out };
      } catch (err) {
        const e = err as { status: number; stdout: string; stderr: string };
        return { code: e.status, out: e.stdout + e.stderr };
      }
    };

    const good = run(
      makeCatalog({
        'frameworks/demo-fw.json': framework(),
        'mappings/aegis-policies.json': mappingSet([goodMapping]),
      })
    );
    expect(good.code).toBe(0);
    expect(good.out).toContain('Catalog OK: 1 framework(s), 3 control(s), 1 mapped rule(s), 2 control reference(s)');

    const bad = run(makeCatalog({ 'frameworks/demo-fw.json': framework({ controls: 'none' }) }));
    expect(bad.code).toBe(1);
    expect(bad.out).toContain('frameworks/demo-fw.json: $.controls: expected array, got string');
  }, 30_000);
});
