import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { getCatalog } from '../../src/compliance/catalog.js';

const FILE = 'compliance/catalog/frameworks/nist-ai-rmf-1.0.json';

// Categories and subcategories per function in NIST AI 100-1 (AI RMF 1.0), Tables 1-4.
const SUBCATEGORIES: Record<string, number[]> = {
  GOVERN: [7, 3, 2, 3, 2, 2], // 19
  MAP: [6, 3, 5, 2, 2], // 18
  MEASURE: [3, 13, 3, 3], // 22
  MANAGE: [4, 4, 2, 3], // 13
};

describe('NIST AI RMF 1.0 catalog (WS2 M3)', () => {
  const framework = getCatalog().getFramework('nist-ai-rmf-1.0')!;
  const byKind = (kind: string) => framework.controls.filter((c) => c.kind === kind);
  const title = (id: string) => getCatalog().getControl('nist-ai-rmf-1.0', id)?.title;

  it('records its source and publication date', () => {
    expect(framework.version).toBe('1.0');
    expect(framework.source.url).toBe('https://doi.org/10.6028/NIST.AI.100-1');
    expect(framework.source.published).toBe('2023-01');
  });

  it('has the four functions, 19 categories and 72 subcategories', () => {
    expect(byKind('function').map((c) => c.id)).toEqual(['GOVERN', 'MAP', 'MEASURE', 'MANAGE']);
    expect(byKind('category')).toHaveLength(19);
    expect(byKind('subcategory')).toHaveLength(72);
  });

  it('matches the published subcategory count per function and category, with canonical ids', () => {
    for (const [fn, counts] of Object.entries(SUBCATEGORIES)) {
      expect(byKind('subcategory').filter((c) => c.family === fn), fn).toHaveLength(
        counts.reduce((a, b) => a + b, 0)
      );
      expect(byKind('category').filter((c) => c.parent === fn).map((c) => c.id)).toEqual(
        counts.map((_, i) => `${fn} ${i + 1}`)
      );
      counts.forEach((count, i) => {
        const category = `${fn} ${i + 1}`;
        expect(byKind('subcategory').filter((c) => c.parent === category).map((c) => c.id)).toEqual(
          Array.from({ length: count }, (_, j) => `${category}.${j + 1}`)
        );
      });
    }
  });

  it('uses the framework document text, not the Playbook wording', () => {
    expect(title('GOVERN 1')).toBe(
      'Policies, processes, procedures, and practices across the organization related to the mapping, measuring, and managing of AI risks are in place, transparent, and implemented effectively.'
    );
    expect(title('GOVERN 4')).toBe('Organizational teams are committed to a culture that considers and communicates AI risk.');
    // The Playbook says "Processes and procedures are in place ..."
    expect(title('GOVERN 1.3')).toMatch(/^Processes, procedures, and practices are in place to determine/);
    expect(title('GOVERN 4.1')).toBe(
      'Organizational policies and practices are in place to foster a critical thinking and safety-first mindset in the design, development, deployment, and uses of AI systems to minimize potential negative impacts.'
    );
    expect(title('MAP 1.1')).toMatch(/context-specific laws/);
    expect(title('MANAGE 4.3')).toBe(
      'Incidents and errors are communicated to relevant AI actors, including affected communities. Processes for tracking, responding to, and recovering from incidents and errors are followed and documented.'
    );
  });

  it('has no text from outside the tables or split words in any title', () => {
    for (const c of framework.controls) {
      expect(c.title, c.id).not.toMatch(/Table \d|Page \d|Continued|NIST AI 100-1|\b5\.\d\b|AI RMF Profiles/);
      expect(c.title, c.id).not.toMatch(/\s{2}|\w- \w/);
      if (c.kind !== 'function') expect(c.title, c.id).toMatch(/^[A-Z].*\.$/);
    }
  });

  it('is exactly what the generator builds from the committed text of NIST AI 100-1', () => {
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-ai-rmf-')), 'out.json');
    execFileSync('python3', [
      '-I',
      path.resolve('scripts/catalog/build_nist_ai_rmf_1_0.py'),
      path.resolve('compliance/catalog/sources/NIST.AI.100-1.layout.txt'),
      out,
    ]);
    expect(fs.readFileSync(out, 'utf8')).toBe(fs.readFileSync(FILE, 'utf8'));
    fs.rmSync(path.dirname(out), { recursive: true, force: true });
  });
});
