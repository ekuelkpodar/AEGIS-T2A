import { describe, it, expect } from 'vitest';
import { canonicalJson, hashObject, sha256 } from '../../src/core/crypto.js';

// Test vectors are copied from RFC 8785 (https://www.rfc-editor.org/rfc/rfc8785.txt,
// fetched 2026-12-19, sha256 63d52294eb0e3f0014174288186d388b4ddbf2c67d1ce8af1d9726eb0c3ab240).

describe('canonicalJson: RFC 8785 vectors', () => {
  it('canonicalizes the Section 3.2.2 sample to the Section 3.2.3 output', () => {
    const input = String.raw`{
      "numbers": [333333333.33333329, 1E30, 4.50,
                  2e-3, 0.000000000000000000000000001],
      "string": "\u20ac$\u000F\u000aA'\u0042\u0022\u005c\\\"\/",
      "literals": [null, true, false]
    }`;
    const expected = String.raw`{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\u000f\nA'B\"\\\\\"/"}`;

    expect(canonicalJson(JSON.parse(input))).toBe(expected);
  });

  it('sorts property names by UTF-16 code units (Section 3.2.3 test data)', () => {
    const input = String.raw`{
      "\u20ac": "Euro Sign",
      "\r": "Carriage Return",
      "\ufb33": "Hebrew Letter Dalet With Dagesh",
      "1": "One",
      "\ud83d\ude00": "Emoji: Grinning Face",
      "\u0080": "Control",
      "\u00f6": "Latin Small Letter O With Diaeresis"
    }`;
    const expectedOrder = [
      'Carriage Return',
      'One',
      'Control',
      'Latin Small Letter O With Diaeresis',
      'Euro Sign',
      'Emoji: Grinning Face',
      'Hebrew Letter Dalet With Dagesh',
    ];

    const out = canonicalJson(JSON.parse(input));
    const order = [...out.matchAll(/:"([^"]+)"/g)].map((m) => m[1]);
    expect(order).toEqual(expectedOrder);
  });

  // Appendix B, Table 1. `null` marks the rows with no JSON representation.
  const numberSamples: Array<[string, string | null]> = [
    ['0000000000000000', '0'],
    ['8000000000000000', '0'],
    ['0000000000000001', '5e-324'],
    ['8000000000000001', '-5e-324'],
    ['7fefffffffffffff', '1.7976931348623157e+308'],
    ['ffefffffffffffff', '-1.7976931348623157e+308'],
    ['4340000000000000', '9007199254740992'],
    ['c340000000000000', '-9007199254740992'],
    ['4430000000000000', '295147905179352830000'],
    ['7fffffffffffffff', null],
    ['7ff0000000000000', null],
    ['44b52d02c7e14af5', '9.999999999999997e+22'],
    ['44b52d02c7e14af6', '1e+23'],
    ['44b52d02c7e14af7', '1.0000000000000001e+23'],
    ['444b1ae4d6e2ef4e', '999999999999999700000'],
    ['444b1ae4d6e2ef4f', '999999999999999900000'],
    ['444b1ae4d6e2ef50', '1e+21'],
    ['3eb0c6f7a0b5ed8c', '9.999999999999997e-7'],
    ['3eb0c6f7a0b5ed8d', '0.000001'],
    ['41b3de4355555553', '333333333.3333332'],
    ['41b3de4355555554', '333333333.33333325'],
    ['41b3de4355555555', '333333333.3333333'],
    ['41b3de4355555556', '333333333.3333334'],
    ['41b3de4355555557', '333333333.33333343'],
    ['becbf647612f3696', '-0.0000033333333333333333'],
    ['43143ff3c1cb0959', '1424953923781206.2'],
  ];

  it.each(numberSamples)('serializes IEEE 754 %s as %s (Appendix B)', (hex, expected) => {
    const value = Buffer.from(hex, 'hex').readDoubleBE(0);
    if (expected === null) {
      expect(() => canonicalJson(value)).toThrow(TypeError);
    } else {
      expect(canonicalJson(value)).toBe(expected);
    }
  });
});

describe('canonicalJson: string escaping (Section 3.2.2.2)', () => {
  it('uses short escapes, lowercase \\u00xx for other controls, and literal text otherwise', () => {
    const value = '\b\t\n\f\r\u0000\u001f"\\/é€😀';
    expect(canonicalJson(value)).toBe(String.raw`"\b\t\n\f\r\u0000\u001f\"\\/é€😀"`);
  });

  it.each(['\ud83d', '\ude00', 'a\ud83db', 'a\ude00\ud83d'])('rejects a lone surrogate (%j)', (s) => {
    expect(() => canonicalJson(s)).toThrow(/lone surrogate/);
    expect(() => canonicalJson({ [s]: 1 })).toThrow(/lone surrogate/);
  });
});

describe('canonicalJson: inputs with no faithful JSON form', () => {
  it.each([
    ['undefined', undefined],
    ['a function', () => 1],
    ['a symbol', Symbol('s')],
    ['a BigInt', BigInt(1)],
    ['a Map', new Map([['a', 1]])],
    ['a Set', new Set([1])],
    ['undefined in an array', [1, undefined]],
    ['a function member', { f: () => 1 }],
    ['NaN in an object', { n: NaN }],
  ])('throws for %s', (_label, value) => {
    expect(() => canonicalJson(value)).toThrow(TypeError);
  });

  it('throws on a circular reference but accepts a shared one', () => {
    const shared = { x: 1 };
    expect(canonicalJson({ a: shared, b: shared })).toBe('{"a":{"x":1},"b":{"x":1}}');

    const loop: Record<string, unknown> = {};
    loop['self'] = loop;
    expect(() => canonicalJson(loop)).toThrow(/circular/);
  });

  it('omits object members whose value is undefined', () => {
    expect(canonicalJson({ b: 1, a: undefined })).toBe('{"b":1}');
    expect(hashObject({ b: 1, a: undefined })).toBe(hashObject({ b: 1 }));
  });

  it('serializes a Date as its ISO string instead of {}', () => {
    const when = new Date('2026-12-19T00:00:00.000Z');
    expect(canonicalJson({ when })).toBe('{"when":"2026-12-19T00:00:00.000Z"}');
    expect(hashObject({ when })).not.toBe(hashObject({ when: {} }));
  });
});

describe('hashObject', () => {
  it('is the SHA-256 of the canonical JSON', () => {
    const value = { z: [3, { y: 'é', x: null }], a: true };
    expect(hashObject(value)).toBe(sha256('{"a":true,"z":[3,{"x":null,"y":"é"}]}'));
  });

  it('is independent of key insertion order at every level', () => {
    expect(hashObject({ a: 1, n: { c: 2, d: [{ f: 1, e: 2 }] } })).toBe(
      hashObject({ n: { d: [{ e: 2, f: 1 }], c: 2 }, a: 1 })
    );
  });

  // Regression for the original bug: a top-level key replacer dropped
  // nested fields, so these two hashed the same.
  it('changes when a nested field changes', () => {
    expect(hashObject({ a: 1, data: { secret: 'x' } })).not.toBe(
      hashObject({ a: 1, data: { secret: 'y' } })
    );
  });
});
