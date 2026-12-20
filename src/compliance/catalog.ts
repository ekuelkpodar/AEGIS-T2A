/**
 * Compliance control catalog loader (WS2 M1).
 *
 * Framework catalogs and policy-to-control mappings are JSON data in
 * `compliance/catalog/`, checked against the JSON Schemas in
 * `compliance/catalog/schema/`. Loading collects every problem (schema
 * violations, duplicate IDs, dangling references, stray files) and throws
 * them together, so a bad catalog never loads partially. The loaded catalog
 * is deeply frozen.
 *
 * Coverage is `implements`, `supports` or `partial` with a rationale; the
 * catalog never states that a control is met (D5).
 */

import fs from 'node:fs';
import path from 'node:path';
import { assertSupportedSchema, checkSchema, type JsonSchema } from './schema-check.js';

export type Coverage = 'implements' | 'supports' | 'partial';

export interface CatalogSource {
  readonly title: string;
  readonly url: string;
  readonly published: string;
  readonly retrieved?: string;
  readonly notes?: string;
}

export interface CatalogControl {
  readonly framework: string;
  readonly id: string;
  readonly title: string;
  readonly kind?: string;
  readonly family?: string;
  readonly parent?: string;
  readonly aliases?: Readonly<Record<string, string>>;
}

export interface CatalogFramework {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly publisher: string;
  readonly source: CatalogSource;
  readonly controls: readonly CatalogControl[];
}

export interface ControlRef {
  readonly framework: string;
  readonly control: string;
  readonly coverage: Coverage;
  readonly rationale: string;
}

export interface PolicyMapping {
  /** id of the mapping file the entry came from. */
  readonly mappingSet: string;
  readonly policy_id: string;
  readonly rule_id: string;
  readonly controls: readonly ControlRef[];
  /** Why the rule maps to no control; present exactly when `controls` is empty. */
  readonly unmapped_reason?: string;
}

export interface MappedControl extends ControlRef {
  readonly title: string;
}

export interface Catalog {
  readonly dir: string;
  readonly frameworks: readonly CatalogFramework[];
  readonly mappings: readonly PolicyMapping[];
  getFramework(frameworkId: string): CatalogFramework | undefined;
  getControl(frameworkId: string, controlId: string): CatalogControl | undefined;
  /** Controls mapped to one policy decision; empty when the rule is unmapped. */
  controlsFor(policyId: string, ruleId: string): readonly MappedControl[];
}

export class CatalogValidationError extends Error {
  readonly problems: readonly string[];

  constructor(dir: string, problems: string[]) {
    super(`compliance catalog at ${dir} is invalid (${problems.length} problem(s)):\n- ${problems.join('\n- ')}`);
    this.name = 'CatalogValidationError';
    this.problems = Object.freeze([...problems]);
  }
}

export const DEFAULT_CATALOG_DIR = path.join(process.cwd(), 'compliance', 'catalog');

interface RawFramework {
  id: string;
  name: string;
  version: string;
  publisher: string;
  source: CatalogSource;
  controls: Array<Omit<CatalogControl, 'framework'>>;
}

interface RawMappingFile {
  id: string;
  mappings: Array<{ policy_id: string; rule_id: string; controls: ControlRef[]; unmapped_reason?: string }>;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

function readSchema(dir: string, name: string): JsonSchema {
  const file = path.join(dir, 'schema', name);
  const schema = JSON.parse(fs.readFileSync(file, 'utf8')) as JsonSchema;
  assertSupportedSchema(schema);
  return schema;
}

/** Reads every file in a catalog subdirectory; anything but *.json is a problem. */
function readJsonFiles(dir: string, sub: string, problems: string[]): Array<{ file: string; data: unknown }> {
  const folder = path.join(dir, sub);
  if (!fs.existsSync(folder)) return [];
  const out: Array<{ file: string; data: unknown }> = [];
  for (const name of fs.readdirSync(folder).sort()) {
    const rel = `${sub}/${name}`;
    if (name.startsWith('.')) continue;
    if (!name.endsWith('.json')) {
      problems.push(`${rel}: only .json files are allowed here`);
      continue;
    }
    try {
      out.push({ file: rel, data: JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8')) });
    } catch (err) {
      problems.push(`${rel}: not valid JSON (${(err as Error).message})`);
    }
  }
  return out;
}

const key = (a: string, b: string): string => `${a}\u0000${b}`;

/** Loads, checks and freezes the catalog in `dir`. Throws CatalogValidationError listing every problem. */
export function loadCatalog(dir: string = DEFAULT_CATALOG_DIR): Catalog {
  const problems: string[] = [];
  const frameworkSchema = readSchema(dir, 'framework.schema.json');
  const mappingSchema = readSchema(dir, 'mapping.schema.json');

  const frameworks: CatalogFramework[] = [];
  const controlIndex = new Map<string, CatalogControl>();
  const frameworkIndex = new Map<string, CatalogFramework>();

  for (const { file, data } of readJsonFiles(dir, 'frameworks', problems)) {
    const schemaProblems = checkSchema(frameworkSchema, data);
    if (schemaProblems.length) {
      problems.push(...schemaProblems.map((p) => `${file}: ${p}`));
      continue;
    }
    const raw = data as RawFramework;
    if (`frameworks/${raw.id}.json` !== file) problems.push(`${file}: id "${raw.id}" must match the file name`);
    if (frameworkIndex.has(raw.id)) {
      problems.push(`${file}: duplicate framework id "${raw.id}"`);
      continue;
    }

    const controls: CatalogControl[] = [];
    const ids = new Set<string>();
    const aliasSeen = new Map<string, string>();
    for (const c of raw.controls) {
      if (ids.has(c.id)) problems.push(`${file}: duplicate control id "${c.id}"`);
      ids.add(c.id);
      for (const [scheme, alias] of Object.entries(c.aliases ?? {})) {
        const prior = aliasSeen.get(key(scheme, alias));
        if (prior) problems.push(`${file}: alias ${scheme} "${alias}" is used by both "${prior}" and "${c.id}"`);
        aliasSeen.set(key(scheme, alias), c.id);
      }
      controls.push({ ...c, framework: raw.id });
    }
    const byId = new Map(controls.map((c) => [c.id, c]));
    for (const c of controls) {
      if (c.parent === undefined) continue;
      if (!byId.has(c.parent)) {
        problems.push(`${file}: control "${c.id}" has unknown parent "${c.parent}"`);
        continue;
      }
      const seen = new Set<string>([c.id]);
      for (let p: string | undefined = c.parent; p !== undefined; p = byId.get(p)?.parent) {
        if (seen.has(p)) {
          problems.push(`${file}: control "${c.id}" is in a parent cycle`);
          break;
        }
        seen.add(p);
      }
    }

    const framework: CatalogFramework = {
      id: raw.id,
      name: raw.name,
      version: raw.version,
      publisher: raw.publisher,
      source: raw.source,
      controls,
    };
    frameworks.push(framework);
    frameworkIndex.set(raw.id, framework);
    for (const c of controls) controlIndex.set(key(raw.id, c.id), c);
  }

  const mappings: PolicyMapping[] = [];
  const mappingIndex = new Map<string, PolicyMapping>();
  const mappingFiles = new Set<string>();
  for (const { file, data } of readJsonFiles(dir, 'mappings', problems)) {
    const schemaProblems = checkSchema(mappingSchema, data);
    if (schemaProblems.length) {
      problems.push(...schemaProblems.map((p) => `${file}: ${p}`));
      continue;
    }
    const raw = data as RawMappingFile;
    if (`mappings/${raw.id}.json` !== file) problems.push(`${file}: id "${raw.id}" must match the file name`);
    if (mappingFiles.has(raw.id)) problems.push(`${file}: duplicate mapping set id "${raw.id}"`);
    mappingFiles.add(raw.id);

    raw.mappings.forEach((m, i) => {
      const where = `${file}: mappings[${i}] (${m.policy_id} / ${m.rule_id})`;
      const k = key(m.policy_id, m.rule_id);
      const prior = mappingIndex.get(k);
      if (prior) {
        problems.push(`${where}: already mapped in mappings/${prior.mappingSet}.json`);
        return;
      }
      if (m.controls.length === 0 && m.unmapped_reason === undefined) {
        problems.push(`${where}: lists no controls and gives no unmapped_reason`);
      } else if (m.controls.length > 0 && m.unmapped_reason !== undefined) {
        problems.push(`${where}: has both controls and an unmapped_reason`);
      }
      const targets = new Set<string>();
      for (const ref of m.controls) {
        const target = key(ref.framework, ref.control);
        if (targets.has(target)) problems.push(`${where}: control ${ref.framework} "${ref.control}" listed twice`);
        targets.add(target);
        if (!frameworkIndex.has(ref.framework)) {
          problems.push(`${where}: unknown framework "${ref.framework}"`);
        } else if (!controlIndex.has(target)) {
          problems.push(`${where}: unknown control ${ref.framework} "${ref.control}"`);
        }
      }
      const mapping: PolicyMapping = {
        mappingSet: raw.id,
        policy_id: m.policy_id,
        rule_id: m.rule_id,
        controls: m.controls,
        ...(m.unmapped_reason !== undefined ? { unmapped_reason: m.unmapped_reason } : {}),
      };
      mappings.push(mapping);
      mappingIndex.set(k, mapping);
    });
  }

  if (problems.length) throw new CatalogValidationError(dir, problems);

  deepFreeze(frameworks);
  deepFreeze(mappings);
  const mappedCache = new Map<string, readonly MappedControl[]>();

  const catalog: Catalog = {
    dir,
    frameworks,
    mappings,
    getFramework: (frameworkId) => frameworkIndex.get(frameworkId),
    getControl: (frameworkId, controlId) => controlIndex.get(key(frameworkId, controlId)),
    controlsFor(policyId, ruleId) {
      const k = key(policyId, ruleId);
      let result = mappedCache.get(k);
      if (!result) {
        const mapping = mappingIndex.get(k);
        result = Object.freeze(
          (mapping?.controls ?? []).map((ref) =>
            Object.freeze({ ...ref, title: controlIndex.get(key(ref.framework, ref.control))!.title })
          )
        );
        mappedCache.set(k, result);
      }
      return result;
    },
  };
  return Object.freeze(catalog);
}

let cached: Catalog | null = null;

/** The catalog in `compliance/catalog/`, loaded once per process. */
export function getCatalog(): Catalog {
  if (!cached) cached = loadCatalog();
  return cached;
}
