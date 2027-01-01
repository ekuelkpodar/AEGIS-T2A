/**
 * The console's first page says only what is measured. Until 2026-12-31 its
 * Dashboard stated "0 Total Intents", "0 Completed" and "No recent activity"
 * as fixed text that nothing filled. Now frontend/js/overview.js counts from
 * what GET /audit/events answered, and with no answer shows a dash and says
 * why in words.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const FRONTEND = join(__dirname, '..', '..', 'frontend');
const page = readFileSync(join(FRONTEND, 'index.html'), 'utf8');
const source = readFileSync(join(FRONTEND, 'js', 'overview.js'), 'utf8');

interface Summary { state: string; message: string; intents: number | null; completed: number | null; items: Array<{ ok: boolean; what: string; who: string; when: string }> }
interface Overview { onShow?: (summary: Summary) => void; summarize(status: number, body: unknown, hadToken?: boolean): Summary; show(doc: unknown, summary: Summary): void; load(): Promise<void>; LATEST: number }

interface FakeElement {
  textContent: string; className: string; attrs: Record<string, string>; children: FakeElement[]; firstChild: FakeElement | null;
  setAttribute(k: string, v: string): void; appendChild(c: FakeElement): void; removeChild(c: FakeElement): void;
}
type Fetch = (url: string, init: { headers: Record<string, string> }) => Promise<unknown>;

/** A document with just enough to hold what the script writes: text, never HTML. */
function fakeDocument() {
  const make = (): FakeElement => {
    const el = { textContent: '', className: '', attrs: {}, children: [] } as unknown as FakeElement;
    el.setAttribute = (k, v) => { el.attrs[k] = v; };
    el.appendChild = (c) => { el.children.push(c); };
    el.removeChild = (c) => { el.children.splice(el.children.indexOf(c), 1); };
    Object.defineProperty(el, 'firstChild', { get: () => el.children[0] ?? null });
    Object.defineProperty(el, 'innerHTML', { set: () => { throw new Error('the script must not write HTML'); } });
    return el;
  };
  const byId: Record<string, FakeElement> = { 'stat-intents': make(), 'stat-completed': make(), 'overview-state': make(), 'recent-activity': make() };
  return { byId, getElementById: (id: string) => byId[id] ?? null, createElement: make };
}

function loadScript(fetchImpl?: Fetch, token = 'a-token') {
  const doc = fakeDocument();
  const root: { document: unknown; fetch: Fetch | undefined; setTimeout: typeof setTimeout; AegisOverview?: Overview } = { document: doc, fetch: fetchImpl, setTimeout };
  new Function('window', 'AegisAPI', source)(root, { getStoredToken: () => token, baseUrl: '' });
  return { doc, overview: root.AegisOverview! };
}

const event = (eventType: string, success = true, extra: Record<string, unknown> = {}) => ({ eventType, success, action: eventType, actorId: 'olivia', timestamp: '2026-12-31T10:00:00.000Z', ...extra });

describe('what the Dashboard says, from what the audit events request answered', () => {
  const { overview } = loadScript();

  it('counts accepted intents and completed workflows in the events answered, and says how many events that was', () => {
    const body = { events: [event('intent_created'), event('intent_created'), event('intent_rejected', false), event('intent_created', false), event('workflow_completed'), event('feature_flag_set')], count: 6 };
    const s = overview.summarize(200, body);
    expect([s.state, s.intents, s.completed, s.message]).toEqual(['loaded', 2, 1, 'Counted in the latest 6 recorded events.']);
    expect(s.items).toHaveLength(5);
    // An action name is shown in words; who and when are as recorded.
    expect(s.items[2]).toEqual({ ok: false, what: 'Intent rejected', who: 'olivia', when: '2026-12-31T10:00:00.000Z' });
  });

  it('says when older events are not counted, and when there is one event or none', () => {
    const full = { events: Array.from({ length: overview.LATEST }, () => event('intent_created')) };
    expect(overview.summarize(200, full).message).toBe(`Counted in the latest ${overview.LATEST} recorded events (older ones are not counted).`);
    expect(overview.summarize(200, { events: [event('workflow_completed')] }).message).toBe('Counted in the latest 1 recorded event.');
    expect(overview.summarize(200, { events: [] })).toMatchObject({ state: 'empty', intents: 0, completed: 0, message: 'Nothing is recorded yet for this token.' });
  });

  it.each([
    [401, 'signed-out', /^Not signed in/],
    [403, 'denied', /^Not shown: this token does not have the assessor role/],
    [500, 'unavailable', /^Unavailable/],
    [0, 'unavailable', /^Unavailable/],
  ])('with status %i there is no figure, and the reason is in words (%s)', (status, state, message) => {
    const s = overview.summarize(status, null);
    expect([s.state, s.intents, s.completed, s.items]).toEqual([state, null, null, []]);
    expect(s.message).toMatch(message);
  });

  it('tells a token the server did not accept from no token at all', () => {
    expect(overview.summarize(401, null, false).message).toBe('Not signed in: paste an API token above to see recorded activity.');
    expect(overview.summarize(401, null, true).message).toBe('Not signed in: the server did not accept this token. It may have expired; sign in again above.');
  });

  it('leaves an action that is not a plain name exactly as recorded', () => {
    const odd = ['Deploy To Prod', 'a_b ', '<b>x</b>', 'ünï_code'];
    expect(overview.summarize(200, { events: odd.map((action) => event('x', true, { action })) }).items.map((i) => i.what)).toEqual(odd);
    expect(overview.summarize(200, { events: [event('x', true, { action: 'enable_feature_flag' })] }).items[0]!.what).toBe('Enable feature flag');
  });

  it('an answer of 200 that is not a list of events counts nothing', () => {
    for (const body of [null, {}, { events: 'none' }, 'text']) expect(overview.summarize(200, body)).toMatchObject({ state: 'unavailable', intents: null, completed: null });
  });
});

describe('what the Dashboard shows on the page', () => {
  it('asks the API once with the stored token, then shows the counts, the state in words and each event as text', async () => {
    const asked: Array<[string, string]> = [];
    const MARK = '<img src=x onerror=alert(1)>';
    const { doc, overview } = loadScript(async (url, init) => {
      asked.push([url, init.headers['Authorization']!]);
      return { status: 200, json: async () => ({ events: [event('intent_created', true, { action: MARK }), event('workflow_completed'), event('approval_denied', false)] }) };
    });
    await overview.load();
    expect(asked).toEqual([[`/api/v1/audit/events?limit=${overview.LATEST}`, 'Bearer a-token']]);
    expect([doc.byId['stat-intents']!.textContent, doc.byId['stat-completed']!.textContent]).toEqual(['1', '1']);
    expect([doc.byId['overview-state']!.textContent, doc.byId['overview-state']!.attrs['data-state']]).toEqual(['Counted in the latest 3 recorded events.', 'loaded']);
    const rows = doc.byId['recent-activity']!.children;
    // Each row: the outcome in words, what was done, then who and when.
    expect(rows.map((r) => r.children.slice(0, 2).map((c) => c.textContent))).toEqual([['Done', MARK], ['Done', 'Workflow completed'], ['Refused or failed', 'Approval denied']]);
    expect(rows.map((r) => r.children[0]!.className)).toEqual(['outcome ok', 'outcome ok', 'outcome no']);
    expect(rows[0]!.children[2]!.textContent).toBe(`by olivia, ${new Date('2026-12-31T10:00:00.000Z').toLocaleString()}`);
  });

  it.each<[string, Fetch | undefined, string, string]>([
    ['no token', undefined, '', 'signed-out'],
    ['a token without the role', async () => ({ status: 403, json: async () => ({}) }), 'a-token', 'denied'],
    ['an API that does not answer', async () => { throw new Error('offline'); }, 'a-token', 'unavailable'],
  ])('with %s it shows a dash for each figure and no activity, never a number', async (_name, fetchImpl, token, state) => {
    let calls = 0;
    const { doc, overview } = loadScript(fetchImpl ? (async (url, init) => { calls += 1; return fetchImpl(url, init); }) : undefined, token);
    await overview.load();
    expect([doc.byId['stat-intents']!.textContent, doc.byId['stat-completed']!.textContent]).toEqual(['\u2014', '\u2014']);
    expect(doc.byId['overview-state']!.attrs['data-state']).toBe(state);
    expect(doc.byId['recent-activity']!.children.map((c) => c.textContent)).toEqual(['Recorded activity is not shown.']);
    expect(calls).toBe(token ? 1 : 0);
  });

  it('tells the page each time what it showed, so the sign-in card can follow', async () => {
    const { overview } = loadScript(async () => ({ status: 401, json: async () => ({}) }));
    const told: string[] = [];
    overview.onShow = (summary) => { told.push(summary.state); };
    await overview.load();
    expect(told).toEqual(['loading', 'signed-out']);
  });
});

describe('frontend/index.html', () => {
  it('states no figure of its own: each starts as a dash, with a line that says nothing is counted', () => {
    expect(page).toContain('<h3 id="stat-intents">&mdash;</h3>');
    expect(page).toContain('<h3 id="stat-completed">&mdash;</h3>');
    expect(page).toMatch(/<p id="overview-state" role="status" data-state="not-loaded">Not counted: /);
    expect(page).not.toMatch(/id="stat-[a-z]+">\d/);
    expect(page).not.toContain('No recent activity');
  });

  it('loads the script that fills them, after the API client', () => {
    const loaded = [...page.matchAll(/<script src="(js\/[a-z-]+\.js)"><\/script>/g)].map((m) => m[1]);
    expect(loaded).toEqual(['js/toast.js', 'js/config.js', 'js/api.js', 'js/settings-panel.js', 'js/sandbox-builder.js', 'js/overview.js', 'js/home.js', 'js/server-settings.js']);
    expect(source).not.toContain('innerHTML');
    expect(readFileSync(join(FRONTEND, 'js', 'home.js'), 'utf8')).not.toContain('innerHTML');
  });
});

describe('the shell of frontend/index.html', () => {
  /** The menu of a page: each group label and link, in order, with where a link leads. */
  const menu = (html: string, navOpen: string): string[] => {
    const nav = html.slice(html.indexOf(navOpen), html.indexOf('</nav>', html.indexOf(navOpen)));
    return [...nav.matchAll(/<p class="nav-label">([^<]+)<\/p>|<a href="([^"]+)"[^>]*>.*?<span>([^<]+)<\/span>/g)].map((m) => m[1] ? `# ${m[1]}` : `${m[3]} -> ${m[2]}`);
  };
  const home = menu(page, '<nav class="sidebar-nav"');

  it('has the same menu, in the same groups and order, as the other console pages', () => {
    const other = menu(readFileSync(join(FRONTEND, 'evidence.html'), 'utf8'), '<nav aria-label="Main">');
    const place = (entry: string): string => entry.replace(/ -> .*/, '');
    expect(home.map(place)).toEqual(other.map(place));
    expect(home.filter((e) => e.startsWith('#'))).toEqual(['# Workspace', '# Governed releases', '# Compliance', '# Integrate']);
  });

  it('every menu link leads to a page that exists, and no link is inside another', () => {
    const files = home.filter((e) => !e.startsWith('#')).map((e) => e.split(' -> ')[1]!);
    for (const href of files.filter((h) => !h.startsWith('#'))) expect(() => readFileSync(join(FRONTEND, href.replace(/#.*/, ''))), href).not.toThrow();
    // Until 2026-12-31 seven links were written inside other links, and showed as unstyled text.
    const nav = page.slice(page.indexOf('<nav class="sidebar-nav"'), page.indexOf('</nav>', page.indexOf('<nav class="sidebar-nav"')));
    expect(nav.match(/<a /g)!.length).toBe(nav.match(/<\/a>/g)!.length);
    expect(nav).not.toMatch(/<a [^>]*>(?:(?!<\/a>)[\s\S])*<a /);
  });

  it('opens on the Dashboard: the setup wizard is opened on request, not put in front of a first visit', () => {
    expect(page).toMatch(/if \(!setupComplete && window\.location\.hash === '#setup'\) \{\s*showWizard\(\);\s*\} else \{\s*showApp\(\);/);
    expect(page).toContain('id="rerun-wizard-btn"');
  });

  it('states no connection of its own: the API state starts as not checked', () => {
    expect(page).toContain('id="api-state" role="status" data-state="not-checked"');
    expect(page).not.toContain('status-dot connected');
    expect(page).toContain('<h3 id="stat-api">&mdash;</h3>');
  });

  it('reads who is signed in from the token for display only, and says nothing for a token it cannot read', () => {
    const root: { document: { readyState: string; addEventListener(): void }; atob: typeof atob; AegisHome?: { subject(token: string): { sub: string; roles: string[] } } } = { document: { readyState: 'loading', addEventListener: () => undefined }, atob };
    new Function('window', 'AegisAPI', 'AegisOverview', readFileSync(join(FRONTEND, 'js', 'home.js'), 'utf8'))(root, undefined, undefined);
    const part = (claims: unknown): string => Buffer.from(JSON.stringify(claims)).toString('base64url');
    expect(root.AegisHome!.subject(`h.${part({ sub: 'olivia', roles: ['operator', 'approver'] })}.s`)).toEqual({ sub: 'olivia', roles: ['operator', 'approver'] });
    for (const bad of ['', 'not-a-token', 'a.b.c', `h.${part('text')}.s`, `h.${part({ roles: 'admin' })}.s`]) expect(root.AegisHome!.subject(bad), bad).toEqual({ sub: '', roles: [] });
  });
});
