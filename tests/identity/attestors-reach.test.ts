/**
 * Enterprise M3: what the identity attestors can reach and what their answer is used for.
 *
 * They are not behind a policy gate. This pins the review that says why that is acceptable for now:
 * the cloud attestors ask fixed instance-metadata addresses only, with a time limit, never offline;
 * their answer is logged at start-up and nothing else reads it. If either stops being true, a test
 * here fails and the row in docs/enterprise/execution-paths.md has to be looked at again.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

const DIR = join('src', 'identity', 'attestors');
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []));
const read = (f: string) => readFileSync(f, 'utf8');
const METADATA_HOSTS = ['169.254.169.254', 'metadata.google.internal'];

describe('identity attestors', () => {
  const cloud = ['aws-attestor.ts', 'azure-attestor.ts', 'gcp-attestor.ts'].map((f) => join(DIR, f));

  it('the cloud attestors ask only fixed instance-metadata addresses, each with a time limit', () => {
    for (const file of cloud) {
      const source = read(file);
      const calls = [...source.matchAll(/fetch\(\s*(['"`])(https?:\/\/[^'"`/]+)[^'"`]*\1([^;]*?)\);/gs)];
      expect(source.match(/\bfetch\(/g)?.length, file).toBe(calls.length); // every fetch starts with a literal address
      expect(calls.length, file).toBeGreaterThan(0);
      for (const call of calls) {
        expect(METADATA_HOSTS, `${file}: ${call[2]}`).toContain(new URL(call[2]!).hostname);
        expect(call[3], `${file}: ${call[2]}`).toContain('AbortSignal.timeout(');
      }
      expect(source, file).toMatch(/if \(isOffline\(\)\) return false;/);
    }
  });

  it('offline, the cloud attestors are not registered at all', () => {
    const source = read(join(DIR, 'workload-attestation.ts'));
    const offlineReturn = source.indexOf('if (isOffline()) {');
    expect(offlineReturn).toBeGreaterThan(-1);
    for (const name of ['AWSAttestor', 'GCPAttestor', 'AzureAttestor']) {
      expect(source.indexOf(`new ${name}()`), name).toBeGreaterThan(offlineReturn);
    }
  });

  it('nothing outside the attestors reads an attestation except the start-up log', () => {
    const outside = files('src').filter((f) => !f.startsWith(DIR));
    const importers = outside.filter((f) => /from '[^']*attestors\/[^']*'|import\('[^']*attestors\/[^']*'\)/.test(read(f)));
    // identity/index.ts re-exports the module for library users; inside the application only start-up uses it.
    expect(importers).toEqual([join('src', 'identity', 'index.ts'), join('src', 'identity', 'initialization.ts')]);
    expect(read(importers[0]!).split('\n').filter((l) => l.includes('attestors/'))).toEqual(["export * from './attestors/workload-attestation.js';"]);

    const init = read(importers[1]!);
    expect(init.match(/attestors\/[a-z-]+\.js/g)).toEqual(['attestors/workload-attestation.js']);
    // The result is named once, tested for presence, and two of its fields are logged.
    const uses = init.split('\n').filter((line) => /\battestation\b/.test(line) && !/^\s*(\/\/|\*|\/\*)/.test(line) && !line.includes('import '));
    expect(uses.map((l) => l.trim())).toEqual([
      'const attestation = await initializeWorkloadAttestation();',
      'if (attestation) {',
      "logger.info('Workload attestation completed', {",
      'attestorType: attestation.attestorType,',
      'workloadId: attestation.workloadId,',
    ]);
    expect(outside.filter((f) => /getWorkloadAttestationManager|NodeAttestation/.test(read(f)))).toEqual([]);
  });

  it('node-attestation.ts is imported by nothing', () => {
    expect(files('src').filter((f) => /node-attestation/.test(read(f)) && !f.endsWith('node-attestation.ts'))).toEqual([]);
  });
});
