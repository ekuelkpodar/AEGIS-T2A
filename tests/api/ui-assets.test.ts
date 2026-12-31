/**
 * F12: the UI loads fonts and icons from the app itself, never a CDN.
 */
import { OPERATION_STATES } from '../../src/release/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { existsSync, readFileSync, readdirSync, unlinkSync } from 'fs';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { createServer } from '../../src/api/server.js';
import { resolveAuthSettings } from '../../src/api/auth.js';
import { resetConfig } from '../../src/core/config.js';
import { closeDatabase, runMigrations } from '../../src/core/database.js';

const dbPath = join(tmpdir(), `aegis-ui-${randomUUID()}.db`);
const savedDb = process.env['DATABASE_PATH'];
let app: Server;
let base: string;

beforeAll(async () => {
  process.env['DATABASE_PATH'] = dbPath;
  resetConfig();
  runMigrations();
  const auth = resolveAuthSettings({
    nodeEnv: 'test', jwtSecret: 'ui-assets-secret-at-least-32-characters!', jwtAlgorithm: 'HS256',
    jwtPublicKeyFile: undefined, jwtIssuer: undefined, jwtAudience: undefined,
  });
  app = createServer(auth).listen(0, '127.0.0.1');
  await new Promise<void>((r) => app.once('listening', () => r()));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => app.close(() => r()));
  closeDatabase();
  if (savedDb === undefined) delete process.env['DATABASE_PATH'];
  else process.env['DATABASE_PATH'] = savedDb;
  resetConfig();
  for (const s of ['', '-wal', '-shm']) if (existsSync(dbPath + s)) unlinkSync(dbPath + s);
});

describe('UI assets', () => {
  it('index.html loads no stylesheet, script or font from another origin', () => {
    const html = readFileSync('frontend/index.html', 'utf8');
    const refs = [...html.matchAll(/<(?:link|script)[^>]+(?:href|src)="([^"]+)"/g)].map((m) => m[1]);
    expect(refs.length).toBeGreaterThan(0);
    expect(refs.filter((r) => /^(https?:)?\/\//.test(r!))).toEqual([]);
    const css = readFileSync('frontend/css/fonts.css', 'utf8');
    expect(css).not.toMatch(/https?:\/\//);
  });

  it('CSP allows styles and fonts from self only', async () => {
    const res = await fetch(`${base}/`);
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toMatch(/font-src 'self'(;|$)/);
    expect(csp).not.toMatch(/googleapis|gstatic|cdnjs/);
  });

  it.each([
    ['/vendor/fontawesome/css/all.min.css', 'text/css'],
    ['/vendor/fontawesome/webfonts/fa-solid-900.woff2', 'font/woff2'],
    ['/css/fonts.css', 'text/css'],
    ['/vendor/fonts/inter/400.css', 'text/css'],
    ['/vendor/fonts/inter/files/inter-latin-400-normal.woff2', 'font/woff2'],
    ['/vendor/fonts/jetbrains-mono/500.css', 'text/css'],
    ['/vendor/fonts/jetbrains-mono/files/jetbrains-mono-latin-500-normal.woff2', 'font/woff2'],
  ])('serves %s', async (path, type) => {
    const res = await fetch(`${base}${path}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain(type);
    expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(100);
  });

  it('every font the Font Awesome stylesheet references is served', async () => {
    const css = await (await fetch(`${base}/vendor/fontawesome/css/all.min.css`)).text();
    const urls = [...new Set([...css.matchAll(/url\(\.\.\/webfonts\/([^)]+)\)/g)].map((m) => m[1]))];
    expect(urls.length).toBeGreaterThan(0);
    for (const file of urls) {
      expect((await fetch(`${base}/vendor/fontawesome/webfonts/${file}`)).status, file).toBe(200);
    }
  });

  it('does not fall through to index.html for missing vendor files', async () => {
    expect((await fetch(`${base}/vendor/fonts/inter/nope.css`)).status).toBe(404);
  });

  it('the releases console is served, loads nothing from another origin and never builds HTML from data', async () => {
    const res = await fetch(`${base}/releases.html`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const refs = [...html.matchAll(/<(?:link|script)[^>]+(?:href|src)="([^"]+)"/g)].map((m) => m[1]!);
    expect(refs).toEqual(['css/fonts.css', 'vendor/fontawesome/css/all.min.css', 'css/releases.css', 'js/releases.js']);
    for (const ref of refs) expect((await fetch(`${base}/${ref}`)).status, ref).toBe(200);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/); // no inline script
    const js = readFileSync('frontend/js/releases.js', 'utf8');
    expect(js).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(/);
    expect(js).not.toMatch(/localStorage/); // the token lives in this tab's sessionStorage only
    expect(js).not.toMatch(/https?:\/\//);
    expect(readFileSync('frontend/index.html', 'utf8')).toContain('href="releases.html"');
  });

  it('the releases console has every element its script looks up, and labels its icon-only buttons', () => {
    const html = readFileSync('frontend/releases.html', 'utf8');
    const js = readFileSync('frontend/js/releases.js', 'utf8');
    const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]!));
    const looked = [...new Set([...js.matchAll(/\$\('([a-z-]+)'\)/g)].map((m) => m[1]!))];
    expect(looked.length).toBeGreaterThan(30);
    expect(looked.filter((id) => !ids.has(id))).toEqual([]);
    for (const view of ['token', 'operations', 'inbox', 'detail']) expect(ids.has(`view-${view}`), view).toBe(true);
    const iconOnly = [...html.matchAll(/<button[^>]*class="[^"]*\bicon\b[^"]*"[^>]*>/g)].map((m) => m[0]);
    expect(iconOnly.length).toBeGreaterThan(0);
    for (const button of iconOnly) expect(button).toMatch(/aria-label="[^"]+"/);
    // Both consoles link to each other.
    expect(html).toContain('href="index.html#settings"');
    // What relies on the service: read from the tenant's own route, and never offered as the whole answer.
    expect(js).toContain("'/tenant/graph/services/' + encodeURIComponent(service) + '/reach?direction=dependents&environment='");
    expect(html).toContain('A short list does not mean nothing else is affected.');
    expect(js).toContain('That is what the registry holds, not proof that none does.');
    expect(js).toContain('Treat it as unknown.');
    expect(js).toContain("link recorded by an outside source (");
    // The three options: read from the server, never scored or recommended on the page.
    expect(js).toContain("'/operations/' + encodeURIComponent(op.operationId) + '/options'");
    expect(html).toContain('Nothing here is scored or ranked, and no option is recommended.');
    expect(js).toContain('Nothing should be read into their absence.');
    // A service with no sensitivity recorded says so; it is never shown as if it had none.
    expect(js).toContain("v.sensitivities.length ? v.sensitivities.join(', ') : 'not recorded'");
  });

  it('the evidence page is served, loads nothing from another origin, never builds HTML from data, and has every element its script looks up', async () => {
    const res = await fetch(`${base}/evidence.html`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const refs = [...html.matchAll(/<(?:link|script)[^>]+(?:href|src)="([^"]+)"/g)].map((m) => m[1]!);
    expect(refs).toEqual(['css/fonts.css', 'vendor/fontawesome/css/all.min.css', 'css/releases.css', 'css/evidence.css', 'js/evidence.js']);
    for (const ref of refs) expect((await fetch(`${base}/${ref}`)).status, ref).toBe(200);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/); // no inline script
    const js = readFileSync('frontend/js/evidence.js', 'utf8');
    expect(js).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(/);
    expect(js).not.toMatch(/localStorage/);
    expect(js).not.toMatch(/https?:\/\//);
    const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]!));
    const looked = [...new Set([...js.matchAll(/\$\('([a-z-]+)'\)/g)].map((m) => m[1]!))];
    expect(looked.length).toBeGreaterThan(15);
    expect(looked.filter((id) => !ids.has(id))).toEqual([]);
    for (const button of [...html.matchAll(/<button[^>]*class="[^"]*\bicon\b[^"]*"[^>]*>/g)].map((m) => m[0])) expect(button).toMatch(/aria-label="[^"]+"/);
    // It only reads: one GET, and no word that would claim a control is satisfied.
    expect(js).not.toMatch(/method:/);
    expect(`${html}\n${js}`).not.toMatch(/\b(compliant|certified|satisfied|passed)\b/i);
    expect(html).toContain('Nothing here says a control is met.');
    // Reachable from both other consoles.
    expect(readFileSync('frontend/index.html', 'utf8')).toContain('href="evidence.html"');
    expect(readFileSync('frontend/releases.html', 'utf8')).toContain('href="evidence.html"');
  });

  it('the ownership page is served, loads nothing from another origin, never builds HTML from data, and has every element its script looks up', async () => {
    const res = await fetch(`${base}/ownership.html`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const refs = [...html.matchAll(/<(?:link|script)[^>]+(?:href|src)="([^"]+)"/g)].map((m) => m[1]!);
    expect(refs).toEqual(['css/fonts.css', 'vendor/fontawesome/css/all.min.css', 'css/releases.css', 'css/evidence.css', 'css/ownership.css', 'js/ownership.js']);
    for (const ref of refs) expect((await fetch(`${base}/${ref}`)).status, ref).toBe(200);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/); // no inline script
    const js = readFileSync('frontend/js/ownership.js', 'utf8');
    expect(js).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(/);
    expect(js).not.toMatch(/localStorage/);
    expect(js).not.toMatch(/https?:\/\//);
    const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]!));
    const looked = [...new Set([...js.matchAll(/\$\('([a-z-]+)'\)/g)].map((m) => m[1]!))];
    expect(looked.length).toBeGreaterThan(15);
    expect(looked.filter((id) => !ids.has(id))).toEqual([]);
    for (const button of [...html.matchAll(/<button[^>]*class="[^"]*\bicon\b[^"]*"[^>]*>/g)].map((m) => m[0])) expect(button).toMatch(/aria-label="[^"]+"/);
    // It only reads, from the two tenant routes, and a blank is never shown as "none".
    expect(js).not.toMatch(/method:/);
    expect(js).toContain("api('/tenant/graph/ownership' + query), api('/tenant/graph/governance' + query), api('/tenant/graph/observations' + query), api('/tenant/graph/workflows')");
    expect(js).toContain('not declared to the executor: what it would do is not known');
    expect(js).toContain("'nothing stated'");
    expect(html).toContain("Confidence is the source's own words, not a judgement made here.");
    expect(js).toContain("'not recorded'");
    expect(js).toContain('(simulated: changed nothing)');
    expect(html).toContain('A blank is "not recorded", never "none".');
    // Reachable from the other consoles.
    // A workflow's model cost is read only when asked for, for that workflow, and an absence is never shown as zero.
    expect(js).toContain("api('/workflows/' + encodeURIComponent(workflowId) + '/model-cost')");
    expect(js).toContain("ask.addEventListener('click', function () { showModelCost(n.workflowId, costCell); });");
    expect(js).toContain('No model call is tied to this workflow. That is not a cost of zero.');
    expect(js).toContain('so the amount above is not the whole cost.');
    expect(js).toContain("'Show the model cost of workflow ' + n.workflowId");
    expect(js).not.toMatch(/parseFloat|toFixed|[aA]mount\s*[*\/]/);
    expect(html).toContain('<th scope="col">Model cost</th>');
    for (const page of ['index.html', 'releases.html', 'evidence.html']) expect(readFileSync(`frontend/${page}`, 'utf8'), page).toContain('href="ownership.html"');
  });

  it('the API reference page is served, loads nothing from another origin, never builds HTML from data, and states no route itself', async () => {
    const res = await fetch(`${base}/reference.html`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const refs = [...html.matchAll(/<(?:link|script)[^>]+(?:href|src)="([^"]+)"/g)].map((m) => m[1]!);
    expect(refs).toEqual(['css/fonts.css', 'vendor/fontawesome/css/all.min.css', 'css/releases.css', 'css/evidence.css', 'css/ownership.css', 'css/reference.css', 'js/reference.js']);
    for (const ref of refs) expect((await fetch(`${base}/${ref}`)).status, ref).toBe(200);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/); // no inline script
    const js = readFileSync('frontend/js/reference.js', 'utf8');
    expect(js).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(/);
    expect(js).not.toMatch(/localStorage/);
    expect(js).not.toMatch(/https?:\/\//);
    const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]!));
    const looked = [...new Set([...js.matchAll(/\$\('([a-z-]+)'\)/g)].map((m) => m[1]!))];
    expect(looked.length).toBeGreaterThan(15);
    expect(looked.filter((id) => !ids.has(id))).toEqual([]);
    for (const button of [...html.matchAll(/<button[^>]*class="[^"]*\bicon\b[^"]*"[^>]*>/g)].map((m) => m[0])) expect(button).toMatch(/aria-label="[^"]+"/);
    // One read, of the server's own document. No route path is written in the page or its script.
    expect(js).not.toMatch(/method:/);
    expect([...js.matchAll(/api\('([^']+)'/g)].map((m) => m[1])).toEqual(['/openapi.json']);
    expect(`${html}${js}`).not.toMatch(/\/(operations|tenant|intents|workflows|delegations)\//);
    // What the document does not describe is said to be not described, and state is words as well as style.
    expect(js).toContain("'Not described'");
    // A route that reads no body and no query is said to need nothing, which is not the same as not described.
    expect(js).toContain("op['x-request'] === 'none'");
    expect(js).toContain("'Nothing to send: no body and no query'");
    expect(js).toContain("'. Refused if sent: '");
    // An answer is shown only where the document describes one; everywhere else the page says so in words.
    expect(js).toContain("if (!op.answer) ans.appendChild(el('span', 'Not described', 'none'));");
    // An answer that is not JSON is said to be text, with its media type, and no field list is made up for it.
    expect(js).toContain("else if (op.answerType !== 'application/json') ans.appendChild(el('span', 'Described: text (' + op.answerType + '), not JSON', 'muted'));");
    // An answer that comes with 201 and no 200 is still shown.
    expect(js).toContain("status.charAt(0) === '2' && op.responses[status].content");
    // What a refusal answers is shown once, from the document: how many routes describe it, in words when some
    // differ, and in words when the document describes none.
    expect(js).toContain("var REFUSALS = { '400': 'The request does not fit', '401': 'No token, or one that was not accepted', '403': 'Not allowed' };");
    expect(js).toContain("'. Described on ' + found[code].routes + ' routes'");
    expect(js).toContain("' of those routes show a different body, which is not shown here.'");
    expect(js).toContain("$('refusals-empty').hidden = codes.length > 0;");
    expect(html).toContain('When a request is refused');
    expect(html).toContain("This server's reference does not describe what a refusal answers.");
    expect(js).toContain('The server could not be reached');
    expect(html).toContain('Generated, and incomplete on purpose.');
    expect(html).toContain('No route matches these filters.');
    for (const page of ['index.html', 'releases.html', 'evidence.html', 'ownership.html', 'cost.html']) expect(readFileSync(`frontend/${page}`, 'utf8'), page).toContain('href="reference.html"');
  });

  it('the recovery queue page is served, loads nothing from another origin, never builds HTML from data, and writes only a confirmed answer', async () => {
    const res = await fetch(`${base}/recovery.html`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const refs = [...html.matchAll(/<(?:link|script)[^>]+(?:href|src)="([^"]+)"/g)].map((m) => m[1]!);
    expect(refs).toEqual(['css/fonts.css', 'vendor/fontawesome/css/all.min.css', 'css/releases.css', 'css/evidence.css', 'css/ownership.css', 'css/recovery.css', 'js/recovery.js']);
    for (const ref of refs) expect((await fetch(`${base}/${ref}`)).status, ref).toBe(200);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/); // no inline script
    const js = readFileSync('frontend/js/recovery.js', 'utf8');
    expect(js).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(/);
    expect(js).not.toMatch(/localStorage/);
    expect(js).not.toMatch(/https?:\/\//);
    const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]!));
    const looked = [...new Set([...js.matchAll(/\$\('([a-z-]+)'\)/g)].map((m) => m[1]!))];
    expect(looked.length).toBeGreaterThan(15);
    expect(looked.filter((id) => !ids.has(id))).toEqual([]);
    for (const button of [...html.matchAll(/<button[^>]*class="[^"]*\bicon\b[^"]*"[^>]*>/g)].map((m) => m[0])) expect(button).toMatch(/aria-label="[^"]+"/);
    // One read, and one write: what happened to a step, to that workflow's own route, with the two fields the route takes.
    expect([...js.matchAll(/api\('([^']+)'/g)].map((m) => m[1])).toEqual(['/workflows/', '/workflows/held']);
    expect(js).toContain("api('/workflows/' + encodeURIComponent(w.workflowId) + '/resolve-step', { happened: happened, note: $('resolve-note').value.trim() })");
    expect(js.match(/resolve-step/g)).toHaveLength(1);
    expect(js).not.toMatch(/\/resume|DELETE|PUT|PATCH/);
    // It is sent only from the confirmation, once, and only offered for an unknown outcome.
    expect(js).toContain("if (!resolving || sending) return; // sent once");
    expect(js).toContain("if (w.reason === 'unknown_outcome') {");
    expect(js.indexOf("$('resolve-send').addEventListener('click'")).toBeLessThan(js.indexOf("'/resolve-step'"));
    expect(js.slice(0, js.indexOf("$('resolve-send').addEventListener('click'"))).not.toContain("'/resolve-step'");
    // Both answers say what follows, before anything is sent; a refusal says nothing was recorded; no answer says it is not known.
    expect(html).toContain('the rest of the plan runs');
    expect(html).toContain('the earlier steps are undone');
    expect(html).toContain('Review before recording');
    expect(js).toContain('so someone else must record what happened. Nothing was recorded.');
    expect(js).toContain('so it is not known whether your answer was recorded');
    expect(html).toContain('is not offered here.');
    // Both reasons a workflow is held have words, and one the page does not know is shown as such, not hidden.
    for (const reason of ['unknown_outcome:', 'audit_record_missing:']) expect(js, reason).toContain(reason);
    expect(js).toContain('Held for a reason this page has no words for');
    // An empty list claims only what it shows, and no held workflow is written into the page itself.
    expect(html).toContain('it says nothing about workflows that are running, finished or failed');
    expect(html).not.toMatch(/wf_[a-z0-9]/);
    for (const page of ['index.html', 'releases.html', 'evidence.html', 'ownership.html', 'cost.html', 'reference.html']) expect(readFileSync(`frontend/${page}`, 'utf8'), page).toContain('href="recovery.html"');
  });

  it('the agent inventory page is served, loads nothing from another origin, never builds HTML from data, and changes nothing', async () => {
    const res = await fetch(`${base}/agents.html`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const refs = [...html.matchAll(/<(?:link|script)[^>]+(?:href|src)="([^"]+)"/g)].map((m) => m[1]!);
    expect(refs).toEqual(['css/fonts.css', 'vendor/fontawesome/css/all.min.css', 'css/releases.css', 'css/evidence.css', 'css/ownership.css', 'css/agents.css', 'js/agents.js']);
    for (const ref of refs) expect((await fetch(`${base}/${ref}`)).status, ref).toBe(200);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/); // no inline script
    const js = readFileSync('frontend/js/agents.js', 'utf8');
    expect(js).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(/);
    expect(js).not.toMatch(/localStorage/);
    expect(js).not.toMatch(/https?:\/\//);
    const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]!));
    for (const m of js.matchAll(/\$\('([a-z-]+)'\)/g)) expect(ids.has(m[1]!), m[1]).toBe(true);
    // One read and no write.
    expect([...js.matchAll(/api\('([^']+)'/g)].map((m) => m[1])).toEqual(['/tenant/agents']);
    expect(js).not.toMatch(/method:|POST|PUT|DELETE|PATCH/);
    expect(html).toContain('<strong>Read only.</strong>');
    // Standing and gaps are the server's; the page has words for every gap the server can name, and shows one it does not know as it came.
    const source = readFileSync('src/release/agent-inventory.ts', 'utf8');
    const gaps = [...source.slice(source.indexOf('export type AgentGap'), source.indexOf('export interface AgentInventoryEntry')).matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);
    expect(gaps).toHaveLength(11);
    for (const gap of gaps) expect(js, gap).toContain(`${gap}: '`);
    expect(js).toContain("'Reported by the server as: ' + g");
    expect(js).not.toMatch(/Date\.now|new Date\(\)/); // nothing is judged overdue by the browser's clock
    // State is said in words beside the icon; an empty list claims only what it shows; no agent is written into the page itself.
    expect(js).toContain("badge.appendChild(el('span', s.label))");
    expect(html).toContain('That says nothing about agents that run somewhere and were never registered here.');
    expect(html).not.toMatch(/-agent\b/);
    for (const page of ['index.html', 'releases.html', 'evidence.html', 'ownership.html', 'cost.html', 'reference.html', 'recovery.html']) expect(readFileSync(`frontend/${page}`, 'utf8'), page).toContain('href="agents.html"');
  });

  it('the policy decisions page is served, loads nothing from another origin, never builds HTML from data, and changes nothing', async () => {
    const res = await fetch(`${base}/policy.html`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const refs = [...html.matchAll(/<(?:link|script)[^>]+(?:href|src)="([^"]+)"/g)].map((m) => m[1]!);
    expect(refs).toEqual(['css/fonts.css', 'vendor/fontawesome/css/all.min.css', 'css/releases.css', 'css/evidence.css', 'css/ownership.css', 'css/policy.css', 'js/policy.js']);
    for (const ref of refs) expect((await fetch(`${base}/${ref}`)).status, ref).toBe(200);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/); // no inline script
    const js = readFileSync('frontend/js/policy.js', 'utf8');
    expect(js).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(/);
    expect(js).not.toMatch(/localStorage/);
    expect(js).not.toMatch(/https?:\/\//);
    const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]!));
    for (const m of js.matchAll(/\$\('([a-z-]+)'\)/g)) expect(ids.has(m[1]!), m[1]).toBe(true);
    // One read, of the tenant-scoped operations list at the most it returns, and no write.
    expect([...js.matchAll(/api\('([^']+)'/g)].map((m) => m[1])).toEqual(['/operations?limit=']);
    expect(js).toContain('var LIMIT = 200;');
    expect(js).not.toMatch(/method:|POST|PUT|DELETE|PATCH/);
    // Words for every outcome and state the server can name; one it does not know is shown as it came.
    for (const outcome of ['ALLOW', 'AWAIT_APPROVAL', 'DENY']) { expect(js, outcome).toContain(`${outcome}: [`); expect(html, outcome).toContain(`value="${outcome}"`); }
    for (const state of OPERATION_STATES) expect(js, state).toMatch(new RegExp(`\\b${state}: '`));
    expect(js).toContain("'Reported by the server as: ' + p.outcome");
    expect(js).toContain('STATES[op.state] || op.state');
    // It says what it is not: one decision per request, counts of what is listed only, and no finding of compliance.
    expect(html).toContain('those later decisions are in the operation\'s evidence, not here');
    expect(html).toContain('A policy decision is not a finding of compliance.');
    expect(html).toContain('the counts below cover only what is listed');
    expect(html).not.toMatch(/op_[a-z0-9]/);
    for (const page of ['index.html', 'releases.html', 'evidence.html', 'ownership.html', 'cost.html', 'reference.html', 'recovery.html', 'agents.html']) expect(readFileSync(`frontend/${page}`, 'utf8'), page).toContain('href="policy.html"');
  });

  it('the compliance gaps page is served, loads nothing from another origin, never builds HTML from data, and claims nothing', async () => {
    const res = await fetch(`${base}/gaps.html`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const refs = [...html.matchAll(/<(?:link|script)[^>]+(?:href|src)="([^"]+)"/g)].map((m) => m[1]!);
    expect(refs).toEqual(['css/fonts.css', 'vendor/fontawesome/css/all.min.css', 'css/releases.css', 'css/evidence.css', 'css/ownership.css', 'css/gaps.css', 'js/gaps.js']);
    for (const ref of refs) expect((await fetch(`${base}/${ref}`)).status, ref).toBe(200);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/); // no inline script
    const js = readFileSync('frontend/js/gaps.js', 'utf8');
    expect(js).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(/);
    expect(js).not.toMatch(/localStorage/);
    expect(js).not.toMatch(/https?:\/\//);
    const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]!));
    for (const m of js.matchAll(/\$\('([a-z-]+)'\)/g)) expect(ids.has(m[1]!), m[1]).toBe(true);
    // Two reads of the catalog and no write; a source's address is shown as text and never followed.
    expect([...js.matchAll(/api\('([^']+)'/g)].map((m) => m[1])).toEqual(['/compliance/gaps', '/compliance/controls']);
    expect(js).not.toMatch(/method:|POST|PUT|DELETE|PATCH|\.href\s*=/);
    // The counts are the server's: nothing is added up or turned into a share or a score.
    expect(js).not.toMatch(/reduce\(|percent|%|score/i);
    // It claims nothing: the server's note is shown, the page says what it is not, and the words "met" and "compliant" are only ever denied.
    expect(js).toContain("$('gaps-note').textContent = answers[0].note;");
    expect(html).toContain('<strong>A mapped control is not a met control.</strong>');
    expect(html).toContain('it is not a certification or a legal finding');
    expect(js).toContain('That is not a statement that any control is met.');
    expect(`${html}${js}`).not.toMatch(/\bcompliant\b|\bcertified\b|is met\b(?!\.)/i);
    // The pending-verification label is the catalog's own and is shown with the source's notes in full.
    expect(js).toContain('var PENDING = /^PENDING VERIFICATION/;');
    expect(js).toContain("notes.appendChild(el('p', src.notes))");
    for (const coverage of ['implements', 'partial', 'supports']) expect(js, coverage).toContain(`${coverage}: '`);
    expect(js).toContain("'Reported by the server as: ' + x.coverage");
    for (const page of ['index.html', 'releases.html', 'evidence.html', 'ownership.html', 'cost.html', 'reference.html', 'recovery.html', 'agents.html', 'policy.html']) expect(readFileSync(`frontend/${page}`, 'utf8'), page).toContain('href="gaps.html"');
  });

  it('the service impact page is served, loads nothing from another origin, never builds HTML from data, and never reads a short answer as no impact', async () => {
    const res = await fetch(`${base}/impact.html`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const refs = [...html.matchAll(/<(?:link|script)[^>]+(?:href|src)="([^"]+)"/g)].map((m) => m[1]!);
    expect(refs).toEqual(['css/fonts.css', 'vendor/fontawesome/css/all.min.css', 'css/releases.css', 'css/evidence.css', 'css/ownership.css', 'css/impact.css', 'js/impact.js']);
    for (const ref of refs) expect((await fetch(`${base}/${ref}`)).status, ref).toBe(200);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/); // no inline script
    const js = readFileSync('frontend/js/impact.js', 'utf8');
    expect(js).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(/);
    expect(js).not.toMatch(/localStorage/);
    expect(js).not.toMatch(/https?:\/\//);
    const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]!));
    for (const m of js.matchAll(/\$\('([a-z-]+)'\)/g)) expect(ids.has(m[1]!), m[1]).toBe(true);
    // One read per question, of the caller's own tenant's graph, and no write. No tenant is ever sent.
    expect([...js.matchAll(/api\('([^']+)'/g)].map((m) => m[1])).toEqual(['/tenant/graph/services/']);
    expect(js).not.toMatch(/method:|POST|PUT|DELETE|PATCH|tenantId=/);
    // The earlier answer is hidden before a new question is sent, and a late answer to an old question is dropped.
    expect(js.indexOf("$('impact-body').hidden = true;")).toBeLessThan(js.indexOf("api('/tenant/graph/services/'"));
    expect(js.match(/if \(mine !== asked\) return;/g)).toHaveLength(2);
    // An empty answer, a missing service and an unreachable server are each said to be unknown, never "nothing".
    expect(js).toContain("'. That is what the registry holds, not proof that none does.'");
    expect(js).toContain('Nothing can be said about what it touches.');
    expect(js).toContain('Treat what the service touches as unknown.');
    expect(html).toContain('not proof that nothing else is affected');
    expect(html).toContain('<h3>What could not be seen</h3>');
    expect(js).toContain("(reach.unknowns || []).forEach(");
    expect(`${html}${js}`).not.toMatch(/no impact|nothing is affected|safe to/i);
    for (const page of ['index.html', 'releases.html', 'evidence.html', 'ownership.html', 'cost.html', 'reference.html', 'recovery.html', 'agents.html', 'policy.html', 'gaps.html']) expect(readFileSync(`frontend/${page}`, 'utf8'), page).toContain('href="impact.html"');
  });

  it('the browser check covers every console page that signs in with a token, and not run is not passed', () => {
    const script = readFileSync('scripts/console-check.ts', 'utf8');
    const listed = [...script.slice(script.indexOf('const PAGES = ['), script.indexOf('] as const;')).matchAll(/'([a-z]+)'/g)].map((m) => m[1]!).sort();
    const withSignIn = readdirSync('frontend').filter((f) => f.endsWith('.html') && readFileSync(`frontend/${f}`, 'utf8').includes('id="token-form"')).map((f) => f.replace('.html', '')).sort();
    expect(listed).toEqual(withSignIn);
    expect(listed).toHaveLength(10);
    expect(script).toContain("console.log('NOT RUN: no Playwright is installed on this machine, so the console pages were not checked.');\n    return 2;");
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    expect(pkg.scripts['check:console']).toBe('tsx scripts/console-check.ts');
    expect(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter((d) => d.includes('playwright'))).toEqual([]);
  });

  it('the usage and cost page is served, loads nothing from another origin, never builds HTML from data, and works nothing out itself', async () => {
    const res = await fetch(`${base}/cost.html`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const refs = [...html.matchAll(/<(?:link|script)[^>]+(?:href|src)="([^"]+)"/g)].map((m) => m[1]!);
    expect(refs).toEqual(['css/fonts.css', 'vendor/fontawesome/css/all.min.css', 'css/releases.css', 'css/evidence.css', 'css/ownership.css', 'css/cost.css', 'js/cost.js']);
    for (const ref of refs) expect((await fetch(`${base}/${ref}`)).status, ref).toBe(200);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/); // no inline script
    const js = readFileSync('frontend/js/cost.js', 'utf8');
    expect(js).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(/);
    expect(js).not.toMatch(/localStorage/);
    expect(js).not.toMatch(/https?:\/\//);
    const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]!));
    const looked = [...new Set([...js.matchAll(/\$\('([a-z-]+)'\)/g)].map((m) => m[1]!))];
    expect(looked.length).toBeGreaterThan(15);
    expect(looked.filter((id) => !ids.has(id))).toEqual([]);
    for (const button of [...html.matchAll(/<button[^>]*class="[^"]*\bicon\b[^"]*"[^>]*>/g)].map((m) => m[0])) expect(button).toMatch(/aria-label="[^"]+"/);
    // It only reads, from three routes, and does no arithmetic on amounts: they are shown as the server gave them.
    expect(js).not.toMatch(/method:/);
    expect(js).toContain("api('/operations/outcomes/cost' + (q.length ? '?' + q.join('&') : '')), api('/tenant/model-usage/cost')");
    expect(js).not.toMatch(/parseFloat|toFixed|Number\([^)]*[aA]mount|[aA]mount\s*[*\/]/);
    // No figure is written into the page itself, and every reason for "unavailable" has words.
    expect(html).not.toMatch(/\d+\.\d+\s*(USD|EUR|XTS)/);
    for (const reason of ['no_verified_outcomes', 'cost_unknown_for_some_usage', 'no_cost_recorded_in_period', 'several_currencies', 'no_rate_card_for_day', 'model_not_on_rate_card']) expect(js, reason).toContain(`${reason}:`);
    expect(js).toContain('That is not a cost of zero.');
    expect(js).toContain("'no, never'");
    // The single calls are a third read of their own: every way a call ended and every unknown cost has words,
    // a list cut at its limit says so, and a failed read leaves no earlier rows on the page.
    expect([...js.matchAll(/api\('(\/[a-z/-]+)/g)].map((m) => m[1])).toEqual(['/tenant/model-calls', '/operations/outcomes/cost', '/tenant/model-usage/cost']);
    for (const word of ['answered:', 'blocked:', 'no_answer:', 'tokens_not_reported:']) expect(js, word).toContain(word);
    expect(js).toContain('This list stopped at its limit of');
    expect(js).toContain("clear($('calls-body-rows')); $('calls-body').hidden = true;");
    expect(js).toContain("'none recorded'");
    expect(html).toContain('That does not by itself mean no call was made');
    expect(html).toContain('The prompt and the reply are not kept.');
    expect(html).toContain('A computed charge, not an invoice.');
    for (const page of ['index.html', 'releases.html', 'evidence.html', 'ownership.html']) expect(readFileSync(`frontend/${page}`, 'utf8'), page).toContain('href="cost.html"');
  });

  it('the main console shows one page at a time', () => {
    // A bare "#page-settings { display: flex }" once showed Settings under every page.
    for (const file of ['dashboard.css', 'ux-fixes.css', 'enhanced-features.css', 'styles.css']) {
      const css = readFileSync(`frontend/css/${file}`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
      const offenders = rules.filter(([, sel, body]) => /display\s*:\s*(?!none|\s)/.test(body!)
        && sel!.split(',').some((s) => /^(#page-[a-z-]+|\.page)$/.test(s.trim())));
      expect(offenders.map(([, sel]) => sel!.trim()), file).toEqual([]);
    }
    const html = readFileSync('frontend/index.html', 'utf8');
    expect([...html.matchAll(/class="page active"/g)].length).toBe(1);
  });
});
