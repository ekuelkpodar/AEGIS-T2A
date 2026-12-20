import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { getCatalog } from '../../src/compliance/catalog.js';

const FILE = 'compliance/catalog/frameworks/nist-800-171-r2.json';

// Requirements per family as published in NIST SP 800-171 Rev. 2, Chapter 3.
const FAMILY_COUNTS: Record<string, [string, number]> = {
  '3.1': ['AC', 22],
  '3.2': ['AT', 3],
  '3.3': ['AU', 9],
  '3.4': ['CM', 9],
  '3.5': ['IA', 11],
  '3.6': ['IR', 3],
  '3.7': ['MA', 6],
  '3.8': ['MP', 9],
  '3.9': ['PS', 2],
  '3.10': ['PE', 6],
  '3.11': ['RA', 3],
  '3.12': ['CA', 4],
  '3.13': ['SC', 16],
  '3.14': ['SI', 7],
};

describe('NIST SP 800-171 Rev. 2 catalog (WS2 M2)', () => {
  const framework = getCatalog().getFramework('nist-800-171-r2')!;
  const requirements = framework.controls.filter((c) => c.kind !== 'family');
  const families = framework.controls.filter((c) => c.kind === 'family');

  it('records its source, version and publication date', () => {
    expect(framework.version).toBe('Revision 2');
    expect(framework.source.url).toBe('https://csrc.nist.gov/pubs/sp/800/171/r2/upd1/final');
    expect(framework.source.published).toBe('2020-02');
    expect(framework.source.notes).toMatch(/January 28, 2021/);
  });

  it('has all 110 security requirements: 31 basic and 79 derived', () => {
    expect(requirements).toHaveLength(110);
    expect(requirements.filter((c) => c.kind === 'basic-requirement')).toHaveLength(31);
    expect(requirements.filter((c) => c.kind === 'derived-requirement')).toHaveLength(79);
  });

  it('has the 14 families with the published requirement count each, numbered without gaps', () => {
    expect(families.map((f) => [f.id, f.family])).toEqual(
      Object.entries(FAMILY_COUNTS).map(([id, [abbr]]) => [id, abbr])
    );
    for (const [section, [abbr, count]] of Object.entries(FAMILY_COUNTS)) {
      const inFamily = requirements.filter((c) => c.parent === section);
      expect(inFamily.map((c) => c.id), section).toEqual(
        Array.from({ length: count }, (_, i) => `${section}.${i + 1}`)
      );
      expect(new Set(inFamily.map((c) => c.family))).toEqual(new Set([abbr]));
    }
  });

  it('gives every requirement its CMMC Level 2 practice id', () => {
    for (const c of requirements) {
      expect(c.aliases?.['cmmc-l2']).toBe(`${c.family}.L2-${c.id}`);
    }
    expect(getCatalog().getControl('nist-800-171-r2', '3.13.11')?.aliases).toEqual({ 'cmmc-l2': 'SC.L2-3.13.11' });
  });

  const title = (id: string) => getCatalog().getControl('nist-800-171-r2', id)?.title;

  it('uses NIST requirement text as titles', () => {
    expect(title('3.1.1')).toBe(
      'Limit system access to authorized users, processes acting on behalf of authorized users, and devices (including other systems).'
    );
    expect(title('3.3.1')).toMatch(/^Create and retain system audit logs and records/);
    expect(title('3.13.11')).toBe('Employ FIPS-validated cryptography when used to protect the confidentiality of CUI.');
    expect(title('3.14.7')).toBe('Identify unauthorized use of organizational systems.');
    for (const c of requirements) expect(c.title).not.toMatch(/\s{2}|^\s|\s$/);
  });

  it('drops the publication\'s footnote markers from titles', () => {
    for (const c of requirements) expect(c.title, c.id).not.toMatch(/\[\d+\]|\.\s*\.$/);
    expect(title('3.1.19')).toBe('Encrypt CUI on mobile devices and mobile computing platforms.');
    expect(title('3.5.3')).toMatch(/for network access to non-privileged accounts\.$/);
    expect(title('3.7.1')).toBe('Perform maintenance on organizational systems.');
  });

  it('is exactly what the generator builds from the committed NIST spreadsheet', () => {
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-800-171-')), 'out.json');
    execFileSync('python3', [
      '-I',
      path.resolve('scripts/catalog/build_nist_800_171r2.py'),
      path.resolve('compliance/catalog/sources/sp800-171r2-security-reqs.xlsx'),
      out,
    ]);
    expect(fs.readFileSync(out, 'utf8')).toBe(fs.readFileSync(FILE, 'utf8'));
    fs.rmSync(path.dirname(out), { recursive: true, force: true });
  });
});
