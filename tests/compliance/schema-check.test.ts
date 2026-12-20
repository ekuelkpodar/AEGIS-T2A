import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertSupportedSchema, checkSchema, UnsupportedSchemaError } from '../../src/compliance/schema-check.js';

describe('catalog schema checker', () => {
  it('accepts both repository schemas (they use only supported keywords)', () => {
    for (const name of ['framework.schema.json', 'mapping.schema.json']) {
      const schema = JSON.parse(fs.readFileSync(path.join('compliance/catalog/schema', name), 'utf8'));
      expect(() => assertSupportedSchema(schema)).not.toThrow();
    }
  });

  it('refuses a schema keyword it does not implement, however deep', () => {
    expect(() => assertSupportedSchema({ type: 'object', oneOf: [] })).toThrow(UnsupportedSchemaError);
    expect(() =>
      assertSupportedSchema({ type: 'object', properties: { a: { type: 'array', items: { maxLength: 3 } } } })
    ).toThrow('schema keyword "maxLength" at #/properties/a/items is not supported');
  });

  it('checks types, distinguishing arrays, null and integers', () => {
    expect(checkSchema({ type: 'object' }, [])).toEqual(['$: expected object, got array']);
    expect(checkSchema({ type: 'string' }, null)).toEqual(['$: expected string, got null']);
    expect(checkSchema({ type: 'number' }, 3)).toEqual([]);
    expect(checkSchema({ type: 'integer' }, 3.5)).toEqual(['$: expected integer, got number']);
  });

  it('checks enum, pattern, minLength and minItems', () => {
    expect(checkSchema({ enum: ['a', 'b'] }, 'c')).toEqual(['$: must be one of "a", "b"']);
    expect(checkSchema({ type: 'string', pattern: '^x' }, 'yx')).toEqual(['$: does not match ^x']);
    expect(checkSchema({ type: 'string', minLength: 2 }, 'a')).toEqual(['$: must be at least 2 characters']);
    expect(checkSchema({ type: 'array', minItems: 1 }, [])).toEqual(['$: must have at least 1 item(s)']);
  });

  it('checks required, nested properties, items and additionalProperties', () => {
    const schema = {
      type: 'object',
      required: ['list', 'map'],
      additionalProperties: false,
      properties: {
        list: { type: 'array', items: { type: 'string' } },
        map: { type: 'object', additionalProperties: { type: 'string' } },
      },
    };
    expect(checkSchema(schema, { list: ['a'], map: { k: 'v' } })).toEqual([]);
    expect(checkSchema(schema, { list: ['a', 2], map: { k: 1 }, other: true })).toEqual([
      '$.list[1]: expected string, got integer',
      '$.map.k: expected string, got integer',
      '$.other: unknown property',
    ]);
    expect(checkSchema(schema, {})).toEqual([
      '$: missing required property "list"',
      '$: missing required property "map"',
    ]);
  });
});
