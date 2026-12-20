/**
 * A small JSON Schema checker for the compliance catalog (WS2 M1).
 *
 * It understands only the keywords the catalog schemas use, so the schema
 * files stay the single source of truth without a schema library (the user
 * chose JSON with no new dependency on 2026-12-20). A schema that uses any
 * other keyword is rejected outright, so a keyword can never be silently
 * ignored.
 */

export type JsonSchema = {
  [keyword: string]: unknown;
};

const ANNOTATIONS = new Set(['$schema', '$id', 'title', 'description']);
const SUPPORTED = new Set([
  'type',
  'required',
  'properties',
  'additionalProperties',
  'enum',
  'pattern',
  'minLength',
  'minItems',
  'items',
]);

export class UnsupportedSchemaError extends Error {
  constructor(keyword: string, path: string) {
    super(`schema keyword "${keyword}" at ${path} is not supported by the catalog checker`);
    this.name = 'UnsupportedSchemaError';
  }
}

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function typeMatches(expected: string, actual: string): boolean {
  return expected === actual || (expected === 'number' && actual === 'integer');
}

/** Fails if the schema (recursively) uses a keyword the checker does not implement. */
export function assertSupportedSchema(schema: JsonSchema, path = '#'): void {
  for (const [keyword, value] of Object.entries(schema)) {
    if (ANNOTATIONS.has(keyword)) continue;
    if (!SUPPORTED.has(keyword)) throw new UnsupportedSchemaError(keyword, path);
    if (keyword === 'properties') {
      for (const [name, sub] of Object.entries(value as Record<string, JsonSchema>)) {
        assertSupportedSchema(sub, `${path}/properties/${name}`);
      }
    } else if ((keyword === 'items' || keyword === 'additionalProperties') && typeof value === 'object') {
      assertSupportedSchema(value as JsonSchema, `${path}/${keyword}`);
    }
  }
}

/**
 * Checks `value` against `schema`. Returns every problem found, each as
 * "<json-path>: <message>"; an empty list means the value conforms.
 */
export function checkSchema(schema: JsonSchema, value: unknown, path = '$'): string[] {
  const problems: string[] = [];
  const actual = typeOf(value);

  if (typeof schema.type === 'string' && !typeMatches(schema.type, actual)) {
    return [`${path}: expected ${schema.type}, got ${actual}`];
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value as never)) {
    problems.push(`${path}: must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}`);
  }

  if (actual === 'string') {
    const text = value as string;
    if (typeof schema.minLength === 'number' && text.length < schema.minLength) {
      problems.push(`${path}: must be at least ${schema.minLength} characters`);
    }
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern, 'u').test(text)) {
      problems.push(`${path}: does not match ${schema.pattern}`);
    }
  }

  if (actual === 'array') {
    const list = value as unknown[];
    if (typeof schema.minItems === 'number' && list.length < schema.minItems) {
      problems.push(`${path}: must have at least ${schema.minItems} item(s)`);
    }
    if (schema.items && typeof schema.items === 'object') {
      list.forEach((item, i) => problems.push(...checkSchema(schema.items as JsonSchema, item, `${path}[${i}]`)));
    }
  }

  if (actual === 'object') {
    const record = value as Record<string, unknown>;
    const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
    for (const name of (schema.required ?? []) as string[]) {
      if (!(name in record)) problems.push(`${path}: missing required property "${name}"`);
    }
    for (const [name, child] of Object.entries(record)) {
      const childPath = `${path}.${name}`;
      if (name in properties) {
        problems.push(...checkSchema(properties[name], child, childPath));
      } else if (schema.additionalProperties === false) {
        problems.push(`${childPath}: unknown property`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        problems.push(...checkSchema(schema.additionalProperties as JsonSchema, child, childPath));
      }
    }
  }

  return problems;
}
