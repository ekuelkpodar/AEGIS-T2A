/**
 * Enterprise M0: src/governance is typechecked with the rest of the app.
 * It used to be excluded from tsconfig.json, which hid real type errors.
 */
import { describe, it, expect } from 'vitest';
import { createPublicKey, createPrivateKey, sign, verify } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { TokenService } from '../../src/governance/token/TokenService';
import { PolicyEngine } from '../../src/governance/policy/PolicyEngine';
import { byAction } from '../helpers/stub-pdp.js';

const root = resolve(__dirname, '../..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(p);
    return e.name.endsWith('.ts') && !e.name.endsWith('.d.ts') ? [p] : [];
  });
}

describe('typecheck coverage', () => {
  it('tsconfig.json excludes no source directory', () => {
    const tsconfig = JSON.parse(readFileSync(join(root, 'tsconfig.json'), 'utf8'));
    expect(tsconfig.include).toEqual(['src/**/*']);
    expect(tsconfig.exclude.filter((e: string) => e.startsWith('src'))).toEqual([]);
  });

  it('tsc compiles every .ts file under src, governance included', () => {
    const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
    const listed = new Set(
      execFileSync(process.execPath, [tsc, '--noEmit', '--listFilesOnly', '-p', root], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      }).split('\n').map((l) => resolve(l.trim())),
    );
    const all = sourceFiles(join(root, 'src'));
    const missing = all.filter((f) => !listed.has(resolve(f)));
    expect(missing).toEqual([]);
    expect(all.filter((f) => f.includes(`${join('src', 'governance')}`)).length).toBeGreaterThanOrEqual(11);
  }, 120_000);
});

describe('TokenService.generateKeyPair', () => {
  const cases = [
    ['RS256', 'rsa', undefined],
    ['RS384', 'rsa', undefined],
    ['RS512', 'rsa', undefined],
    ['ES256', 'ec', 'prime256v1'],
    ['ES384', 'ec', 'secp384r1'],
    ['ES512', 'ec', 'secp521r1'],
  ] as const;

  it.each(cases)('%s gives a matching PEM %s key pair', async (algorithm, type, curve) => {
    const { privateKey, publicKey } = await TokenService.generateKeyPair(algorithm);
    expect(privateKey).toMatch(/^-----BEGIN PRIVATE KEY-----/);
    expect(publicKey).toMatch(/^-----BEGIN PUBLIC KEY-----/);
    const pub = createPublicKey(publicKey);
    expect(pub.asymmetricKeyType).toBe(type);
    if (type === 'rsa') expect(pub.asymmetricKeyDetails?.modulusLength).toBe(2048);
    else expect(pub.asymmetricKeyDetails?.namedCurve).toBe(curve);
    const data = Buffer.from('governance key pair check');
    const signature = sign('sha256', data, createPrivateKey(privateKey));
    expect(verify('sha256', data, pub, signature)).toBe(true);
  });
});

describe('PolicyEngine default bundle', () => {
  it('gives each default rule a reason_template, the field PolicyEffect defines', async () => {
    const engine = new PolicyEngine({
      opa_url: 'http://localhost:8181',
      bundle_path: join(mkdtempSync(join(tmpdir(), 'aegis-no-bundles-')), 'missing'),
      hot_reload: false,
      reload_interval_seconds: 60,
      cache_ttl_seconds: 10,
    }, byAction({}));
    await engine.loadPolicies();
    const rules = engine.getBundle('default')!.rules;
    expect(rules.map((r) => r.id)).toEqual(['allow-readonly', 'require-approval-destructive']);
    for (const rule of rules) {
      expect(typeof rule.effect.reason_template).toBe('string');
      expect(rule.effect.reason_template.length).toBeGreaterThan(0);
      expect(rule.effect).not.toHaveProperty('reason');
    }
  });
});
