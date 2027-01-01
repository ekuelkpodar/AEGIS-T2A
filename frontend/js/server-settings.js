/**
 * The Settings page of index.html: what the server itself is running.
 *
 * The choices on the Settings page are kept in this browser and do not
 * reach the server, which is configured by its environment. This reads the
 * server's own answer (GET /api/v1/settings, administrators of the
 * installation only) and shows it, and asks the server to test a provider
 * (POST /api/v1/settings/test-llm). With no answer it says why in words.
 * Nothing is written as HTML, and no key is ever shown: the server answers
 * only whether one is set.
 */
/* global AegisAPI, window */
(function (root) {
  'use strict';

  var KEYS = [['hasAnthropicKey', 'Anthropic'], ['hasOpenaiKey', 'OpenAI'], ['hasGeminiKey', 'Gemini'], ['hasOpenrouterKey', 'OpenRouter']];

  /** What to show, from the HTTP status and body of the settings request (status 0: no answer). */
  function describe(status, body, hadToken) {
    var none = function (state, message) { return { state: state, message: message, rows: [] }; };
    if (status === 401) return none('signed-out', hadToken ? 'Not shown: the server did not accept this token. Sign in again on the Dashboard.' : 'Not shown: sign in on the Dashboard to see what this server is running.');
    if (status === 403) return none('denied', 'Not shown: only an administrator of the installation may read the server\'s configuration.');
    if (status !== 200 || !body || typeof body !== 'object' || !body.llm || typeof body.llm !== 'object') return none('unavailable', 'Unavailable: the server did not answer, so nothing is shown.');
    var llm = body.llm;
    var text = function (value) { return value === undefined || value === null || value === '' ? 'not set' : String(value); };
    var set = KEYS.filter(function (k) { return llm[k[0]] === true; }).map(function (k) { return k[1]; });
    var rows = [
      ['Provider in use', text(body.currentProvider)],
      ['Provider configured', text(llm.provider)],
      ['Model', llm.model ? String(llm.model) : 'the provider\'s default'],
      ['Ollama address', text(llm.ollamaUrl)],
      ['Provider keys set', set.length ? set.join(', ') : 'none'],
    ];
    if (body.server && typeof body.server === 'object') rows.push(['Environment', text(body.server.environment)]);
    return { state: 'loaded', message: 'Read from the server just now. It is set by the server\'s environment and cannot be changed from this page.', rows: rows };
  }

  /** What to say after asking the server to test a provider. */
  function testResult(status, body) {
    if (status === 200 && body && body.success === true) return { ok: true, message: 'The server reached ' + String(body.provider || 'the provider') + '.' };
    if (status === 200) return { ok: false, message: 'The server could not reach ' + String((body && body.provider) || 'the provider') + '.' };
    if (status === 401) return { ok: false, message: 'Not tested: sign in on the Dashboard first.' };
    if (status === 403) return { ok: false, message: 'Not tested: only an administrator of the installation may run this test.' };
    if (status === 400) return { ok: false, message: 'Not tested: the server does not know this provider.' };
    return { ok: false, message: 'Not tested: the server did not answer.' };
  }

  function show(doc, summary) {
    var state = doc.getElementById('server-config-state');
    var list = doc.getElementById('server-config-rows');
    if (!state || !list) return;
    state.textContent = summary.message;
    state.setAttribute('data-state', summary.state);
    while (list.firstChild) list.removeChild(list.firstChild);
    summary.rows.forEach(function (row) {
      var wrap = doc.createElement('div');
      var dt = doc.createElement('dt');
      var dd = doc.createElement('dd');
      dt.textContent = row[0];
      dd.textContent = row[1];
      wrap.appendChild(dt);
      wrap.appendChild(dd);
      list.appendChild(wrap);
    });
  }

  function request(method, path, body) {
    var api = typeof AegisAPI !== 'undefined' ? AegisAPI : {};
    var token = api.getStoredToken ? api.getStoredToken() : '';
    if (!token) return Promise.resolve({ status: 401, body: null, hadToken: false });
    var init = { method: method, headers: { Authorization: 'Bearer ' + token } };
    if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    return root.fetch((api.baseUrl || '') + path, init)
      .then(function (res) { return res.json().catch(function () { return null; }).then(function (json) { return { status: res.status, body: json, hadToken: true }; }); })
      .catch(function () { return { status: 0, body: null, hadToken: true }; });
  }

  function load() {
    show(root.document, { state: 'loading', message: 'Reading the server\'s configuration\u2026', rows: [] });
    return request('GET', '/api/v1/settings').then(function (r) { show(root.document, describe(r.status, r.body, r.hadToken)); });
  }

  /**
   * Ask the server to test a provider. A key typed on the page is sent for this one test and is not kept.
   * For Ollama no address is sent: the server tests the Ollama it is configured with.
   */
  function test(provider, apiKey, model) {
    var body = { provider: provider };
    if (apiKey && provider !== 'ollama') body.apiKey = apiKey;
    if (model) body.model = model;
    return request('POST', '/api/v1/settings/test-llm', body).then(function (r) { return testResult(r.status, r.body); });
  }

  // The third entry: whether the server's check contacts the provider. For AWS and Google Cloud it does not
  // (src/api/routes.ts, testAWSConnection and testGCPConnection, read 2027-01-01): it looks at the form of what
  // is configured and answers "connected". That is not reported here as a connection.
  var CLOUDS = { aws: ['aws', 'AWS', false], azure: ['azure', 'Azure', true], gcp: ['gcp', 'Google Cloud', false], local: ['onprem', 'the local computer', true] };

  /**
   * What to say of one cloud chosen in the setup wizard, from the server's answer to GET /api/v1/cloud/status.
   * The server reads cloud credentials from its own environment: what is typed in the wizard is not sent to it.
   */
  function cloudResult(status, body, cloud) {
    var known = Object.prototype.hasOwnProperty.call(CLOUDS, cloud) ? CLOUDS[cloud] : null;
    if (!known) return { state: 'not-checked', message: 'Not checked: the server has no check for this.' };
    if (status === 401) return { state: 'not-checked', message: 'Not checked: sign in on the Dashboard first.' };
    if (status === 403) return { state: 'not-checked', message: 'Not checked: only an administrator of the installation may ask.' };
    var entry = status === 200 && body && typeof body === 'object' && body.providers && typeof body.providers === 'object' ? body.providers[known[0]] : null;
    if (!entry || typeof entry !== 'object') return { state: 'not-checked', message: 'Not checked: the server did not answer.' };
    if (entry.configured !== true) return { state: 'failed', message: 'The server has nothing configured for ' + known[1] + '. Choosing it here does not connect it.' };
    if (entry.connected === true && !known[2]) return { state: 'not-checked', message: 'Not checked: the server has credentials for ' + known[1] + ', and its check looks at their form only. ' + known[1] + ' was not contacted.' };
    if (entry.connected === true) return { state: 'passed', message: 'The server connected to ' + known[1] + ' with its own credentials.' };
    return { state: 'failed', message: 'The server has credentials for ' + known[1] + ' and could not connect with them.' };
  }

  /** The line under the checks: how many passed, failed and were not made. "All passed" only when every one did. */
  function checkSummary(states) {
    var count = function (state) { return states.filter(function (s) { return s === state; }).length; };
    var passed = count('passed');
    var failed = count('failed');
    var skipped = states.length - passed - failed;
    var all = states.length > 0 && passed === states.length;
    var parts = [passed + ' of ' + states.length + ' passed'];
    if (failed) parts.push(failed + ' failed');
    if (skipped) parts.push(skipped + ' not checked');
    return {
      state: all ? 'passed' : failed ? 'failed' : 'not-checked',
      title: all ? 'Every check passed' : 'Checked: ' + parts.join(', '),
      message: all ? 'Each answer above is the server\'s own.' : 'You can still finish: these choices are kept in this browser and change nothing on the server.',
    };
  }

  function cloudStatus() { return request('GET', '/api/v1/cloud/status'); }

  root.AegisServerSettings = { describe: describe, testResult: testResult, cloudResult: cloudResult, checkSummary: checkSummary, show: show, load: load, test: test, cloudStatus: cloudStatus };

  if (root.document && root.document.addEventListener) {
    root.document.addEventListener('DOMContentLoaded', function () {
      // Asked only while Settings is the page in view, so the Dashboard makes no request it does not show.
      var open = function () { var el = root.document.getElementById('page-settings'); return !!el && el.classList.contains('active'); };
      if (root.location && root.location.hash === '#settings') load();
      var again = function () { root.setTimeout(function () { if (open()) load(); }, 0); };
      ['save-api-token-btn', 'clear-api-token-btn', 'sign-out', 'server-config-refresh'].forEach(function (id) {
        var el = root.document.getElementById(id);
        if (el) el.addEventListener('click', again);
      });
      var form = root.document.getElementById('home-signin-form');
      if (form) form.addEventListener('submit', again);
      var link = root.document.querySelector('[data-page="settings"]');
      if (link) link.addEventListener('click', again);
    });
  }
})(typeof window !== 'undefined' ? window : globalThis);
