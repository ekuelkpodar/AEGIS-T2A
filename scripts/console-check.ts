/**
 * A browser check of the console pages (Enterprise M8), against a server this
 * script starts on the loopback address with a temporary database and
 * synthetic tenants. Nothing outside this machine is contacted.
 *
 *   npm run check:console
 *
 * Each page that signs in with a token is opened at two widths as a member of
 * two tenants. The run fails on a page error, a console error, a request to
 * another origin, a request that is not a read, sideways overflow, a page
 * that still shows the sign-in form, or one tenant's names on the other's
 * screen. The Dashboard of index.html is then opened in each of its four
 * states (no token, a token without the role, nothing recorded, three events
 * recorded) and twice more at phone width: a figure must be the number the
 * API answered, or a dash with a reason; the page must open on the Dashboard
 * and not the setup wizard, fit the screen, say who is signed in, show the
 * sign-in card only when signed out, and style every menu link. It needs a Playwright with Chromium on this machine and is not a
 * dependency of the project: where there is none the script says the check
 * did not run and exits 2. Not run is not passed.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PAGES = ['releases', 'recovery', 'policy', 'evidence', 'gaps', 'ownership', 'impact', 'agents', 'cost', 'reference'] as const;
const WIDTHS = [[1280, 900], [390, 844]] as const;
// The two tenants of the synthetic registry, a member of each, and names that exist only in that tenant.
const TENANTS = [
  { member: 'bob', service: 'alpha-only-svc', agent: 'alpha-only-agent', tenantId: 'tenant-a', owner: 'alice' },
  { member: 'mallory', service: 'beta-only-svc', agent: 'beta-only-agent', tenantId: 'tenant-b', owner: 'mallory' },
] as const;
/** Pages that must show the tenant's own seeded names, so that an empty screen cannot pass for a separated one. */
const SHOWS_OWN: Partial<Record<(typeof PAGES)[number], 'service' | 'agent'>> = { ownership: 'agent', agents: 'agent', impact: 'service' };

interface BrowserPage {
  on(event: string, handler: (arg: never) => void): void;
  goto(url: string): Promise<unknown>;
  addInitScript(script: string): Promise<void>;
  fill(selector: string, value: string): Promise<void>;
  click(selector: string): Promise<void>;
  waitForFunction(fn: string | ((id: string) => boolean), arg?: string): Promise<unknown>;
  waitForLoadState(state: string): Promise<void>;
  evaluate<T>(fn: string): Promise<T>;
  screenshot(options: { path: string; fullPage: boolean }): Promise<unknown>;
}

async function main(): Promise<number> {
  let chromium: { launch(): Promise<{ newContext(o: unknown): Promise<{ newPage(): Promise<BrowserPage>; close(): Promise<void> }>; close(): Promise<void> }> };
  try {
    chromium = (createRequire(import.meta.url)('playwright') as { chromium: typeof chromium }).chromium;
  } catch {
    console.log('NOT RUN: no Playwright is installed on this machine, so the console pages were not checked.');
    return 2;
  }

  const secret = `console-check-${randomUUID()}-${randomUUID()}`; // made for this run and never written anywhere
  const dbPath = join(tmpdir(), `aegis-console-check-${randomUUID()}.db`);
  Object.assign(process.env, { DATABASE_PATH: dbPath, JWT_SECRET: secret, RATE_LIMIT_MAX_REQUESTS: '100000', GOVERNED_RELEASE_ENABLED: 'true', LOG_LEVEL: 'fatal' });
  const { resetConfig } = await import('../src/core/config.js');
  const { runMigrations, closeDatabase } = await import('../src/core/database.js');
  const { createServer } = await import('../src/api/server.js');
  const { issueDevToken, resolveAuthSettings } = await import('../src/api/auth.js');
  const { TenantRegistry } = await import('../src/release/index.js');
  const { upsertTarget } = await import('../src/release/store.js');
  const { seedRegistry } = await import('../tests/helpers/release-harness.js'); // the same synthetic registry the tests use
  resetConfig();
  runMigrations();
  const at = new Date().toISOString();
  seedRegistry(at);
  const registry = new TenantRegistry(() => new Date());
  for (const t of TENANTS) {
    upsertTarget({
      tenantId: t.tenantId, project: 'synthetic', service: t.service, environment: 'staging', owner: `${t.service}-owner`, accountableTeam: 'platform',
      adapterId: 'synthetic', adapterVersion: '1', allowedArtifacts: [], dependencies: [], synthetic: true,
    }, at);
    registry.putAgent({ sub: t.member, roles: ['admin'] }, {
      principalId: t.agent, displayName: `${t.agent} (synthetic)`, ownerId: t.owner, scopes: [], delegators: [t.owner], purpose: 'Synthetic agent for the console check', accountableTeam: 'platform',
    });
  }

  const auth = resolveAuthSettings({ nodeEnv: 'test', jwtSecret: secret, jwtAlgorithm: 'HS256', jwtPublicKeyFile: undefined, jwtIssuer: undefined, jwtAudience: undefined });
  const server = createServer(auth).listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const browser = await chromium.launch();
  const failures: string[] = [];
  let visits = 0;
  let dashboardVisits = 0;
  let settingsVisits = 0;
  let wizardVisits = 0;
  const noted = new Map<string, number>();

  try {
    for (const [index, tenant] of TENANTS.entries()) {
      const other = TENANTS[1 - index]!;
      const token = issueDevToken(auth, 'test', { sub: tenant.member, roles: ['operator', 'approver', 'assessor', 'admin'] });
      for (const [width, height] of WIDTHS) {
        for (const name of PAGES) {
          visits += 1;
          const where = `${name}.html as ${tenant.member} at ${width}`;
          const fail = (what: string): void => { failures.push(`${where}: ${what}`); };
          let expectNotFound = false;
          const context = await browser.newContext({ viewport: { width, height } });
          const page = await context.newPage();
          page.on('pageerror', ((e: Error) => fail(`page error: ${e.message}`)) as never);
          page.on('console', ((m: { type(): string; text(): string }) => {
            if (m.type() === 'error' && !(expectNotFound && m.text().includes('404'))) fail(`console error: ${m.text()}`);
          }) as never);
          page.on('request', ((r: { url(): string; method(): string }) => {
            if (!r.url().startsWith(base)) fail(`request to another origin: ${new URL(r.url()).origin}`);
            else if (r.method() !== 'GET') fail(`a request that is not a read: ${r.method()} ${new URL(r.url()).pathname}`);
          }) as never);
          try {
            await page.goto(`${base}/${name}.html`);
            await page.fill('#token-input', token);
            await page.click('#token-form button[type=submit]');
            // A function, not a string: the pages' content security policy allows no evaluation of text, and a
            // string was at times refused for that (seen on 2026-12-31 as one failed visit in some runs).
            await page.waitForFunction((id) => document.getElementById(id)!.hidden, 'view-token');
            if (name === 'impact') {
              const ask = async (service: string, shown: string): Promise<void> => {
                await page.fill('#impact-service', service);
                await page.fill('#impact-environment', 'staging');
                await page.click('#impact-form button[type=submit]');
                await page.waitForFunction((id) => !document.getElementById(id)!.hidden, shown);
              };
              expectNotFound = true;
              await ask(other.service, 'impact-error'); // the other tenant's service is not found
              await ask(tenant.service, 'impact-body');
            }
            await page.waitForLoadState('networkidle');
            if (name === 'reference') {
              // What a refusal answers is shown once, for the three codes the server's document describes, and each
              // says on how many routes. The three are opened so that their fields count toward the width check.
              const refusals = await page.evaluate<string[]>(`Array.from(document.querySelectorAll('#refusals details')).map((d) => { d.open = true; return d.querySelector('summary').textContent; })`);
              if (refusals.length !== 3 || !refusals.every((line, i) => line.startsWith(['400', '401', '403'][i]!) && /Described on \d+ routes$/.test(line))) fail(`refusals are shown as ${JSON.stringify(refusals)}`);
            }
            if (process.env['CONSOLE_SHOT_DIR'] && index === 0 && width === WIDTHS[WIDTHS.length - 1]![0]) await page.screenshot({ path: `${process.env['CONSOLE_SHOT_DIR']}/${name}.png`, fullPage: true });
            const seen = await page.evaluate<{ text: string; overflow: boolean; signIn: boolean }>(`({
              text: document.body.innerText,
              overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
              signIn: !document.getElementById('view-token').hidden,
            })`);
            if (seen.signIn) fail('still shows the sign-in form');
            if (seen.overflow) fail('the page is wider than the screen');
            for (const theirs of [other.service, other.agent, other.tenantId]) if (seen.text.includes(theirs)) fail(`shows ${theirs}, which belongs to the other tenant`);
            const own = SHOWS_OWN[name];
            if (own && !seen.text.includes(tenant[own])) fail(`does not show the tenant's own ${own} ${tenant[own]}, so its separation was not tested`);
          } catch (error) {
            fail(`the check could not finish: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
          }
          await context.close();
        }
      }
    }

    // The Dashboard of index.html, which takes its token from the session and not from a form. Each state it can
    // be in is opened once: a figure may only be a number the API answered, and otherwise a dash with a reason.
    const { getAuditLedger } = await import('../src/audit/index.js');
    const member = TENANTS[0].member;
    const dashboard = async (label: string, roles: Array<'operator' | 'approver' | 'assessor' | 'admin'> | null, expectState: string, expectFigures: RegExp, refusedStatus?: string, size: readonly [number, number] = WIDTHS[0]): Promise<void> => {
      visits += 1;
      dashboardVisits += 1;
      const fail = (what: string): void => { failures.push(`index.html, ${label}: ${what}`); };
      const token = roles ? issueDevToken(auth, 'test', { sub: member, roles }) : null;
      const context = await browser.newContext({ viewport: { width: size[0], height: size[1] } });
      const page = await context.newPage();
      page.on('pageerror', ((e: Error) => fail(`page error: ${e.message}`)) as never);
      // What the page asks outside this origin, and what this origin refuses it, is collected and fails the run
      // at the end. A write is a failure.
      const note = (what: string): void => { noted.set(what, (noted.get(what) ?? 0) + 1); };
      page.on('request', ((r: { url(): string; method(): string }) => {
        if (!r.url().startsWith(base)) note(`asks ${r.method()} ${new URL(r.url()).origin}${new URL(r.url()).pathname} from the browser`);
        else if (r.method() !== 'GET') fail(`a request that is not a read: ${r.method()} ${new URL(r.url()).pathname}`);
      }) as never);
      page.on('response', ((r: { url(): string; status(): number }) => {
        const path = new URL(r.url()).pathname;
        // Two refusals are the page's to report in words: the audit record, and (once the cog is clicked) the
        // server's configuration, which only an administrator of the installation may read.
        const reported = (path === '/api/v1/audit/events' && String(r.status()) === refusedStatus) || (path === '/api/v1/settings' && r.status() === 403);
        if (r.status() >= 400 && !reported) note(`is answered ${r.status()} for ${path}`);
      }) as never);
      try {
        if (token) await page.addInitScript(`window.sessionStorage.setItem('aegis.apiToken', ${JSON.stringify(token)})`);
        await page.goto(`${base}/index.html`);
        await page.waitForFunction((id) => !['loading', 'not-loaded'].includes(document.getElementById(id)!.getAttribute('data-state')!), 'overview-state');
        await page.waitForFunction((id) => !document.getElementById(id)!.classList.contains('hidden') || !document.getElementById('setup-wizard')!.classList.contains('hidden'), 'app');
        await page.waitForFunction((id) => !['not-checked', 'checking'].includes(document.getElementById(id)!.getAttribute('data-state')!), 'api-state');
        const shell = await page.evaluate<{ overflow: boolean; wizard: boolean; app: boolean; signIn: boolean; who: string; api: string; menu: boolean; links: number; plain: number }>(`({
          overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          wizard: !document.getElementById('setup-wizard').classList.contains('hidden'),
          app: !document.getElementById('app').classList.contains('hidden'),
          signIn: !document.getElementById('home-signin').hidden,
          who: document.getElementById('who-label').textContent,
          api: document.getElementById('api-state').getAttribute('data-state'),
          menu: getComputedStyle(document.getElementById('menu')).display !== 'none',
          links: document.querySelectorAll('#side nav a').length,
          plain: Array.from(document.querySelectorAll('#side nav a')).filter((a) => getComputedStyle(a).display !== 'flex').length,
        })`);
        if (shell.overflow) fail('the page is wider than the screen');
        if (shell.wizard || !shell.app) fail('the setup wizard stands in front of the Dashboard');
        if (shell.api !== 'reachable') fail(`says the API is ${shell.api}, and it answered`);
        if (shell.signIn !== (expectState === 'signed-out')) fail(`${shell.signIn ? 'shows' : 'does not show'} the sign-in card in the state ${expectState}`);
        if (shell.who !== (roles ? member : 'Not signed in')) fail(`says the tab is signed in as ${JSON.stringify(shell.who)}`);
        if (shell.menu !== (size[0] < 960)) fail(`${shell.menu ? 'shows' : 'does not show'} the menu button at ${size[0]} wide`);
        if (shell.links !== 13 || shell.plain !== 0) fail(`has ${shell.links} menu links, ${shell.plain} of them unstyled`);
        const seen = await page.evaluate<{ state: string; line: string; intents: string; completed: string; activity: number }>(`({
          state: document.getElementById('overview-state').getAttribute('data-state'),
          line: document.getElementById('overview-state').textContent,
          intents: document.getElementById('stat-intents').textContent,
          completed: document.getElementById('stat-completed').textContent,
          activity: document.querySelectorAll('#recent-activity .activity-item').length,
        })`);
        if (seen.state !== expectState) fail(`is in the state ${seen.state}, not ${expectState}`);
        if (!seen.line.trim()) fail('does not say in words what state it is in');
        if (!expectFigures.test(seen.intents) || !expectFigures.test(seen.completed)) fail(`shows the figures ${JSON.stringify([seen.intents, seen.completed])}`);
        if (token && expectState === 'loaded') {
          // Counted here from the API's own answer, apart from the page's script.
          const answered = await (await fetch(`${base}/api/v1/audit/events?limit=100`, { headers: { Authorization: `Bearer ${token}` } })).json() as { events: Array<{ eventType: string; success: boolean }> };
          const count = (type: string): string => String(answered.events.filter((e) => e.eventType === type && e.success).length);
          if (seen.intents !== count('intent_created') || seen.completed !== count('workflow_completed')) fail(`shows ${seen.intents} and ${seen.completed}; the API answered ${count('intent_created')} and ${count('workflow_completed')}`);
          if (seen.activity !== Math.min(5, answered.events.length)) fail(`lists ${seen.activity} events of the ${answered.events.length} answered`);
        } else if (seen.activity !== 0) fail(`lists ${seen.activity} events with nothing answered`);
        // The cog in the top bar opens the Settings page (it is hidden at phone width, where the menu has Settings).
        if (size[0] >= 640) {
          await page.click('[data-action="open-settings"]');
          const opened = await page.evaluate<boolean>(`document.getElementById('page-settings').classList.contains('active') && !document.querySelector('.settings-panel-overlay.active, #settings-panel.open')`);
          if (!opened) fail('the cog does not open the Settings page');
        }
      } catch (error) {
        fail(`the check could not finish: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
      }
      await context.close();
    };
    const DASH = /^\u2014$/;
    await dashboard('with no token', null, 'signed-out', DASH);
    await dashboard('as an operator', ['operator'], 'denied', DASH, '403');
    await dashboard('as an assessor with nothing recorded', ['assessor'], 'empty', /^0$/);
    const synthetic = { actorId: member, actorType: 'user' as const, targetResource: 'intent:console-check', inputs: {}, tenantId: TENANTS[0].tenantId };
    await getAuditLedger().record({ ...synthetic, eventType: 'intent_created', action: 'create_intent', success: true });
    await getAuditLedger().record({ ...synthetic, eventType: 'intent_rejected', action: 'create_intent', success: false, errorCode: 'clarification_needed', errorMessage: 'Synthetic refusal for the console check' });
    await getAuditLedger().record({ ...synthetic, eventType: 'workflow_completed', action: 'complete_workflow', success: true });
    await dashboard('as an assessor with three events recorded', ['assessor'], 'loaded', /^1$/);
    await dashboard('with no token on a phone', null, 'signed-out', DASH, undefined, WIDTHS[1]);
    await dashboard('as an assessor on a phone', ['assessor'], 'loaded', /^1$/, undefined, WIDTHS[1]);

    // The setup wizard of index.html, opened on request (#setup), at both widths as a tenant's member: each of
    // its five steps must fit the screen; its check step must ask this server and nothing else, say in words that
    // the server refused (a member is not an administrator of the installation), and never say every check passed.
    for (const size of WIDTHS) {
      visits += 1;
      wizardVisits += 1;
      const context = await browser.newContext({ viewport: { width: size[0], height: size[1] } });
      const page = await context.newPage();
      const at = `index.html#setup at ${size[0]}`;
      page.on('pageerror', ((e: Error) => failures.push(`${at}: page error: ${e.message}`)) as never);
      page.on('request', ((r: { url(): string; method(): string }) => { if (!r.url().startsWith(base)) failures.push(`${at}: asks ${r.method()} ${r.url().split('?')[0]} outside this origin`); }) as never);
      try {
        await page.addInitScript(`window.sessionStorage.setItem('aegis.apiToken', ${JSON.stringify(issueDevToken(auth, 'test', { sub: member, roles: ['admin'] }))})`);
        await page.goto(`${base}/index.html#setup`);
        await page.waitForFunction((id) => !document.getElementById(id)!.classList.contains('hidden'), 'setup-wizard');
        for (let step = 1; step <= 5; step += 1) {
          await page.waitForFunction((id) => document.getElementById(id)!.classList.contains('active'), `wizard-step-${step}`);
          if (step === 2) await page.evaluate(`document.getElementById('aws-enabled').click()`);
          if (step === 4) {
            await page.waitForFunction((id) => document.getElementById(id)!.hasAttribute('data-state'), 'validation-summary');
            const seen = await page.evaluate<{ rows: string[]; states: string[]; summary: string; state: string }>(`({
              rows: Array.from(document.querySelectorAll('#validation-list .validation-item p')).map((e) => e.textContent),
              states: Array.from(document.querySelectorAll('#validation-list .validation-item')).map((e) => e.getAttribute('data-state')),
              summary: document.querySelector('#validation-summary h3').textContent,
              state: document.getElementById('validation-summary').getAttribute('data-state') })`);
            if (seen.rows.length !== 3 || seen.states.some((s) => s !== 'not-checked') || !seen.rows.every((r) => r.startsWith('Not checked: only an administrator'))) failures.push(`${at}: after the server refused all three checks (the provider, AWS, and the local computer, which is chosen at the start), shows ${JSON.stringify(seen.rows)}`);
            if (seen.state !== 'not-checked' || seen.summary !== 'Checked: 0 of 3 passed, 3 not checked') failures.push(`${at}: sums three refused checks up as ${JSON.stringify(seen.summary)}`);
          }
          const wide = await page.evaluate<number>(`Array.from(document.querySelectorAll('#setup-wizard *')).filter((e) => e.getClientRects().length > 0 && e.getBoundingClientRect().right > window.innerWidth + 0.5).length`);
          if (wide > 0) failures.push(`${at}: step ${step} has ${wide} elements wider than the screen`);
          if (step < 5) await page.click('#wizard-next-btn');
        }
        await page.click('#wizard-finish-btn');
        await page.waitForFunction((id) => document.getElementById(id)!.classList.contains('hidden'), 'setup-wizard');
      } catch (error) {
        failures.push(`${at}: ${String(error).split('\n')[0]}`);
      }
      await context.close();
    }

    // The Settings page of index.html: each of its tabs must fit the screen at both widths. A member of a tenant
    // is not an administrator of the installation, so the server's configuration must be refused in words; a
    // provider test must say what the server answered; and a typed provider key must not be kept by the browser.
    const KEY = `sk-console-check-${randomUUID()}`; // not a real key; made for this run
    for (const size of WIDTHS) {
      visits += 1;
      settingsVisits += 1;
      const context = await browser.newContext({ viewport: { width: size[0], height: size[1] } });
      const page = await context.newPage();
      page.on('pageerror', ((e: Error) => failures.push(`index.html#settings at ${size[0]}: page error: ${e.message}`)) as never);
      try {
        await page.addInitScript(`window.sessionStorage.setItem('aegis.apiToken', ${JSON.stringify(issueDevToken(auth, 'test', { sub: member, roles: ['admin'] }))})`);
        await page.goto(`${base}/index.html#settings`);
        await page.waitForFunction((id) => document.getElementById(id)!.classList.contains('active'), 'page-settings');
        await page.waitForFunction((id) => !['loading', 'not-loaded'].includes(document.getElementById(id)!.getAttribute('data-state')!), 'server-config-state');
        const config = await page.evaluate<{ state: string; rows: number }>(`({ state: document.getElementById('server-config-state').getAttribute('data-state'), rows: document.getElementById('server-config-rows').children.length })`);
        if (config.state !== 'denied' || config.rows !== 0) failures.push(`index.html#settings at ${size[0]}: shows a tenant's member the server's configuration as ${config.state} with ${config.rows} rows`);
        await page.click('[data-settings-provider="anthropic"]');
        await page.fill('#settings-api-key', KEY);
        await page.click('#test-llm-btn');
        await page.waitForFunction((id) => ['passed', 'failed'].includes(document.getElementById(id)!.getAttribute('data-state')!), 'settings-inline-status');
        const tested = await page.evaluate<string>(`document.getElementById('settings-inline-status').textContent`);
        if (!tested.startsWith('Not tested: only an administrator')) failures.push(`index.html#settings at ${size[0]}: after a test the server refused, says ${JSON.stringify(tested)}`);
        await page.click('#save-llm-btn');
        const kept = await page.evaluate<string>(`JSON.stringify(Object.keys(window.localStorage).map((k) => window.localStorage.getItem(k))) + JSON.stringify(Object.keys(window.sessionStorage).filter((k) => k !== 'aegis.apiToken').map((k) => window.sessionStorage.getItem(k)))`);
        if (kept.includes(KEY)) failures.push(`index.html#settings at ${size[0]}: keeps the typed provider key in the browser's storage`);
        if (!kept.includes('anthropic')) failures.push(`index.html#settings at ${size[0]}: did not keep the chosen provider, so the check of the key proves nothing`);
        const visible = await page.evaluate<string[]>(`['settings-require-approval', 'settings-session-timeout', 'settings-max-retries', 'settings-toggle-favorite', 'test-save-default-btn'].filter((id) => document.getElementById(id).getClientRects().length > 0)`);
        for (const id of visible) failures.push(`index.html#settings at ${size[0]}: shows #${id}, which nothing reads`);
        const tabs = await page.evaluate<number>(`document.querySelectorAll('#page-settings .settings-tab').length`);
        if (tabs !== 4) failures.push(`index.html#settings at ${size[0]}: has ${tabs} tabs, not 4`);
        for (let i = 0; i < tabs; i++) {
          const wide = await page.evaluate<string[]>(`(() => {
            const tab = document.querySelectorAll('#page-settings .settings-tab')[${i}];
            tab.click();
            return Array.from(document.querySelectorAll('#app *'))
              .filter((e) => e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().right > window.innerWidth + 0.5 && getComputedStyle(e).position !== 'fixed' && !e.closest('.settings-tabs'))
              .slice(0, 3).map((e) => tab.textContent.trim() + ': ' + e.tagName.toLowerCase() + '.' + e.className);
          })()`);
          for (const what of wide) failures.push(`index.html#settings at ${size[0]}: wider than the screen on ${what}`);
        }
      } catch (error) {
        failures.push(`index.html#settings at ${size[0]}: the check could not finish: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
      }
      await context.close();
    }
  } finally {
    await browser.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) if (existsSync(file)) unlinkSync(file);
  }

  // Since the Settings panel stopped being loaded, index.html asks nothing outside this origin and nothing this
  // origin refuses it, apart from the audit record a token may not read. Either is a failure.
  for (const [what, times] of noted) failures.push(`index.html ${what} (${times} of ${dashboardVisits} visits)`);
  for (const failure of failures) console.log(`FAIL ${failure}`);
  console.log(`${failures.length === 0 ? 'PASSED' : 'FAILED'}: ${visits} page visits (${PAGES.length} pages, ${WIDTHS.length} widths, ${TENANTS.length} tenants; the Dashboard in ${dashboardVisits} visits, the setup wizard in ${wizardVisits} and Settings in ${settingsVisits}), ${failures.length} failures.`);
  return failures.length === 0 ? 0 : 1;
}

main().then((code) => process.exit(code), (error) => { console.error(error); process.exit(1); });
