/**
 * Enterprise M3: two outbound paths that are in the source and that nothing in the application starts.
 *
 * Neither is behind a policy gate. This pins the review that says they do not need one yet: the setup
 * wizard has no caller and no script, and the control-plane clients are only handed out to library
 * users. If the application starts using either, a test here fails and the path needs a gate first
 * (docs/enterprise/execution-paths.md, "Not behind the step gate").
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []));
const read = (f: string) => readFileSync(f, 'utf8');
const src = files('src');

describe('outbound paths nothing in the application starts', () => {
  it('the setup wizard has no caller in src and no script in package.json', () => {
    const wizard = join('src', 'cli', 'setup-wizard.ts');
    expect(src.filter((f) => f !== wizard && /setup-wizard|runSetupWizard|SetupWizard/.test(read(f)))).toEqual([]);
    expect(read('package.json')).not.toMatch(/wizard/i);
  });

  it('the control-plane clients are used by the SOC 2 reporter only, and nothing in src asks for that reporter', () => {
    const inside = (f: string) => f.startsWith(join('src', 'controlplane'));
    const barrel = join('src', 'index.ts'); // re-exports for library users
    const users = src.filter((f) => !inside(f) && f !== barrel && /controlplane\//.test(read(f)));
    expect(users).toEqual([join('src', 'compliance', 'soc2-reporter.ts')]);
    const reporter = join('src', 'compliance', 'soc2-reporter.ts');
    expect(src.filter((f) => f !== reporter && f !== barrel && /getSOC2Reporter|SOC2Reporter\b/.test(read(f)))).toEqual([]);
  });

  it('both go through the offline guard when a library user does start them', () => {
    expect(read(join('src', 'cli', 'setup-wizard.ts'))).toMatch(/const outboundFetch = guardedFetch\(/);
    expect(read(join('src', 'cli', 'setup-wizard.ts')).match(/\bfetch\(/g)).toBeNull();
    expect(read(join('src', 'controlplane', 'client.ts'))).toMatch(/const outboundFetch = guardedFetch\(/);
    expect(read(join('src', 'controlplane', 'client.ts')).match(/(?<![A-Za-z])fetch\(/g)).toBeNull();
  });
});
