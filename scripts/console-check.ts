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
 * screen. It needs a Playwright with Chromium on this machine and is not a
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
  } finally {
    await browser.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) if (existsSync(file)) unlinkSync(file);
  }

  for (const failure of failures) console.log(`FAIL ${failure}`);
  console.log(`${failures.length === 0 ? 'PASSED' : 'FAILED'}: ${visits} page visits (${PAGES.length} pages, ${WIDTHS.length} widths, ${TENANTS.length} tenants), ${failures.length} failures.`);
  return failures.length === 0 ? 0 : 1;
}

main().then((code) => process.exit(code), (error) => { console.error(error); process.exit(1); });
