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
interface Overview { summarize(status: number, body: unknown): Summary; show(doc: unknown, summary: Summary): void; load(): Promise<void>; LATEST: number }

/** A document with just enough to hold what the script writes: text, never HTML. */
function fakeDocument() {
  const make = (): any => {
    const el: any = { textContent: '', className: '', attrs: {} as Record<string, string>, children: [] as any[] };
    el.setAttribute = (k: string, v: string) => { el.attrs[k] = v; };
    el.appendChild = (c: any) => { el.children.push(c); };
    el.removeChild = (c: any) => { el.children.splice(el.children.indexOf(c), 1); };
    Object.defineProperty(el, 'firstChild', { get: () => el.children[0] ?? null });
    Object.defineProperty(el, 'innerHTML', { set: () => { throw new Error('the script must not write HTML'); } });
    return el;
  };
  const byId: Record<string, any> = { 'stat-intents': make(), 'stat-completed': make(), 'overview-state': make(), 'recent-activity': make() };
  return { byId, getElementById: (id: string) => byId[id] ?? null, createElement: make };
}

function loadScript(fetchImpl?: (url: string, init: { headers: Record<string, string> }) => Promise<unknown>, token = 'a-token') {
  const doc = fakeDocument();
  const root: any = { document: doc, fetch: fetchImpl, setTimeout };
  new Function('window', 'AegisAPI', source)(root, { getStoredToken: () => token, baseUrl: '' });
  return { doc, overview: root.AegisOverview as Overview };
}

const event = (eventType: string, success = true, extra: Record<string, unknown> = {}) => ({ eventType, success, action: eventType, actorId: 'olivia', timestamp: '2026-12-31T10:00:00.000Z', ...extra });

describe('what the Dashboard says, from what the audit events request answered', () => {
  const { overview } = loadScript();

  it('counts accepted intents and completed workflows in the events answered, and says how many events that was', () => {
    const body = { events: [event('intent_created'), event('intent_created'), event('intent_rejected', false), event('intent_created', false), event('workflow_completed'), event('feature_flag_set')], count: 6 };
    const s = overview.summarize(200, body);
    expect([s.state, s.intents, s.completed, s.message]).toEqual(['loaded', 2, 1, 'Counted in the latest 6 recorded events.']);
    expect(s.items).toHaveLength(5);
    expect(s.items[2]).toEqual({ ok: false, what: 'intent_rejected', who: 'olivia', when: '2026-12-31T10:00:00.000Z' });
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
    expect([doc.byId['stat-intents'].textContent, doc.byId['stat-completed'].textContent]).toEqual(['1', '1']);
    expect([doc.byId['overview-state'].textContent, doc.byId['overview-state'].attrs['data-state']]).toEqual(['Counted in the latest 3 recorded events.', 'loaded']);
    const rows = doc.byId['recent-activity'].children;
    expect(rows.map((r: any) => r.children[0].textContent)).toEqual([`Done: ${MARK}`, 'Done: workflow_completed', 'Refused or failed: approval_denied']);
    expect(rows[0].children[1].textContent).toBe('by olivia, 2026-12-31T10:00:00.000Z');
  });

  it.each([
    ['no token', undefined, '', 'signed-out'],
    ['a token without the role', async () => ({ status: 403, json: async () => ({}) }), 'a-token', 'denied'],
    ['an API that does not answer', async () => { throw new Error('offline'); }, 'a-token', 'unavailable'],
  ])('with %s it shows a dash for each figure and no activity, never a number', async (_name, fetchImpl, token, state) => {
    let calls = 0;
    const { doc, overview } = loadScript(fetchImpl ? (async (...args: [string, never]) => { calls += 1; return (fetchImpl as any)(...args); }) : undefined, token);
    await overview.load();
    expect([doc.byId['stat-intents'].textContent, doc.byId['stat-completed'].textContent]).toEqual(['\u2014', '\u2014']);
    expect(doc.byId['overview-state'].attrs['data-state']).toBe(state);
    expect(doc.byId['recent-activity'].children.map((c: any) => c.textContent)).toEqual(['Recorded activity is not shown.']);
    expect(calls).toBe(token ? 1 : 0);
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
    expect(loaded).toEqual(['js/toast.js', 'js/config.js', 'js/api.js', 'js/settings-panel.js', 'js/sandbox-builder.js', 'js/overview.js']);
    expect(source).not.toContain('innerHTML');
  });
});
