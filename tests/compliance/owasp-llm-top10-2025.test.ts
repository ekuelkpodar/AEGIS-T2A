import { describe, expect, it } from 'vitest';
import { getCatalog } from '../../src/compliance/catalog.js';

describe('OWASP Top 10 for LLM Applications 2025 catalog (WS2 M4)', () => {
  const framework = getCatalog().getFramework('owasp-llm-top10-2025')!;
  const title = (id: string) => getCatalog().getControl('owasp-llm-top10-2025', id)?.title;

  it('records the release it was taken from', () => {
    expect(framework.version).toBe('2025');
    expect(framework.source.published).toBe('2024-11-17');
    expect(framework.source.notes).toContain('015452af4fff135ed4d6f07f6f3de8cfcb46c38f');
  });

  it('has exactly LLM01:2025 to LLM10:2025, in order, with the 2025 titles', () => {
    expect(framework.controls.map((c) => [c.id, c.title])).toEqual([
      ['LLM01:2025', 'Prompt Injection'],
      ['LLM02:2025', 'Sensitive Information Disclosure'],
      ['LLM03:2025', 'Supply Chain'],
      ['LLM04:2025', 'Data and Model Poisoning'],
      ['LLM05:2025', 'Improper Output Handling'],
      ['LLM06:2025', 'Excessive Agency'],
      ['LLM07:2025', 'System Prompt Leakage'],
      ['LLM08:2025', 'Vector and Embedding Weaknesses'],
      ['LLM09:2025', 'Misinformation'],
      ['LLM10:2025', 'Unbounded Consumption'],
    ]);
  });

  it('cannot regress to the 2023 numbering', () => {
    expect(title('LLM06:2025')).toBe('Excessive Agency'); // 2023: LLM08
    expect(title('LLM07:2025')).toBe('System Prompt Leakage'); // new in 2025
    expect(title('LLM02:2025')).toBe('Sensitive Information Disclosure'); // 2023: LLM06
    expect(title('LLM10:2025')).toBe('Unbounded Consumption'); // 2023: LLM04 Model Denial of Service
    const titles = framework.controls.map((c) => c.title);
    for (const old of [
      'Insecure Output Handling',
      'Training Data Poisoning',
      'Model Denial of Service',
      'Supply Chain Vulnerabilities',
      'Insecure Plugin Design',
      'Overreliance',
      'Model Theft',
    ]) {
      expect(titles).not.toContain(old);
    }
    expect(framework.controls.every((c) => c.id.endsWith(':2025'))).toBe(true);
  });
});
