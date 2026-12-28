/**
 * Enterprise M3: outbound paths that are in the source and that nothing in the application starts.
 *
 * Neither is behind a policy gate. This pins the review that says they do not need one yet: the setup
 * wizard has no caller and no script, the control-plane clients are only handed out to library
 * users, and the Slack, Telegram and WhatsApp channels are imported nowhere. If the application starts using either, a test here fails and the path needs a gate first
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

  it('nothing in src imports or starts a message channel', () => {
    const inside = (f: string) => f.startsWith(join('src', 'channels'));
    expect(src.filter(inside).map((f) => f.split(/[\\/]/).pop()).sort()).toEqual(['slack.ts', 'telegram.ts', 'whatsapp.ts']);
    const starts = /channels\/(slack|telegram|whatsapp)|initialize(Telegram|Slack|WhatsApp)|get(TelegramBot|SlackBot|WhatsAppBot|SlackApp|WhatsAppClient)|\b(TelegramBot|SlackBot|WhatsAppBot|WhatsAppClient)\b/;
    expect(src.filter((f) => !inside(f) && starts.test(read(f)))).toEqual([]);
    expect(read('package.json')).not.toMatch(/channels\//);
  });

  it('what a started channel would do, so it is known before one is wired in', () => {
    for (const name of ['slack.ts', 'telegram.ts', 'whatsapp.ts']) {
      const text = read(join('src', 'channels', name));
      // It sends only through the guard that refuses when the installation is offline.
      expect(text, name).toMatch(/const outboundFetch = onlineOnlyFetch\(/);
      expect(text.match(/(?<![A-Za-z])fetch\(/g), name).toBeNull();
      // Its requests go to the gateway, so the model call gate applies; its steps go through the step gate.
      expect(text, name).toMatch(/gateway\.processRequest\(/);
      expect(text, name).toMatch(/setStepExecutor\(authorizedStepExecutor\(/);
      // Its approve button approves a workflow by itself, once: not the two-person approval of the release routes.
      expect(text.match(/workflowEngine\.approveWorkflow\(/g), name).toHaveLength(1);
      // It writes no audit event of its own for a message it sends.
      expect(text, name).not.toMatch(/getAuditLedger/);
    }
  });

  it('the resilient executor, which tries a failed step again whether or not it writes, has no caller', () => {
    const own = join('src', 'executor', 'resilient-executor.ts');
    expect(read(own)).toMatch(/private async executeWithRetry\(/);
    expect(src.filter((f) => f !== own && /resilient-executor|ResilientExecutor/.test(read(f)))).toEqual([]);
  });

  it('both go through the offline guard when a library user does start them', () => {
    expect(read(join('src', 'cli', 'setup-wizard.ts'))).toMatch(/const outboundFetch = guardedFetch\(/);
    expect(read(join('src', 'cli', 'setup-wizard.ts')).match(/\bfetch\(/g)).toBeNull();
    expect(read(join('src', 'controlplane', 'client.ts'))).toMatch(/const outboundFetch = guardedFetch\(/);
    expect(read(join('src', 'controlplane', 'client.ts')).match(/(?<![A-Za-z])fetch\(/g)).toBeNull();
  });
});
