import { describe, expect, it } from 'vitest';
import { getCatalog } from '../../src/compliance/catalog.js';

describe('OWASP Top 10 for Agentic Applications 2026 catalog (WS2 M7)', () => {
  const framework = getCatalog().getFramework('owasp-agentic-top10-2026')!;

  it('has exactly ASI01 to ASI10, in order, unique, with the published titles', () => {
    const ids = framework.controls.map((c) => c.id);
    expect(new Set(ids).size).toBe(10);
    expect(framework.controls.map((c) => [c.id, c.title, c.kind])).toEqual([
      ['ASI01', 'Agent Goal Hijack', 'risk'],
      ['ASI02', 'Tool Misuse and Exploitation', 'risk'],
      ['ASI03', 'Identity and Privilege Abuse', 'risk'],
      ['ASI04', 'Agentic Supply Chain Vulnerabilities', 'risk'],
      ['ASI05', 'Unexpected Code Execution (RCE)', 'risk'],
      ['ASI06', 'Memory and Context Poisoning', 'risk'],
      ['ASI07', 'Insecure Inter-Agent Communication', 'risk'],
      ['ASI08', 'Cascading Failures', 'risk'],
      ['ASI09', 'Human-Agent Trust Exploitation', 'risk'],
      ['ASI10', 'Rogue Agents', 'risk'],
    ]);
  });

  it('uses the post-draft ASI01 name, not the first public draft one', () => {
    expect(framework.controls.map((c) => c.title)).not.toContain('Agent Behaviour Hijack');
  });

  it('records the release and that its titles come from a secondary source pending verification', () => {
    expect(framework.version).toBe('2026');
    expect(framework.publisher).toBe('OWASP GenAI Security Project');
    expect(framework.source.url).toBe('https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications-for-2026/');
    expect(framework.source.published).toBe('2025-12');
    const notes = framework.source.notes ?? '';
    expect(notes).toMatch(/^PENDING VERIFICATION against OWASP's published document/);
    expect(notes).toContain('Palo Alto Networks');
    expect(notes).toContain('cc15e24616c0b0b4f6d0dc50a25e998e92c6038f499bcc4b3792918d8ee8c3e6');
    expect(notes).toContain('Agent Behaviour Hijack');
  });
});
