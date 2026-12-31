/**
 * The Dashboard page of index.html: what it says about recorded activity.
 *
 * Every figure here is counted from what GET /api/v1/audit/events answered
 * for the token in use, and says so. With no answer there is no figure: the
 * page shows a dash and says in words why (not signed in, the token has no
 * assessor role, the API did not answer, or nothing is recorded yet).
 * Nothing is written as HTML: event text goes in as text.
 */
/* global AegisAPI, window */
(function (root) {
  'use strict';

  var LATEST = 100; // how many of the latest events are asked for and counted

  /** A recorded action name in words: `enable_feature_flag` reads "Enable feature flag". Anything else is left as it is. */
  function readable(action) {
    if (!/^[a-z0-9]+(_[a-z0-9]+)*$/.test(action)) return action;
    var words = action.replace(/_/g, ' ');
    return words.charAt(0).toUpperCase() + words.slice(1);
  }

  /**
   * What the page should say, from the HTTP status and body of the events request (status 0: no answer).
   * `hadToken` tells a token the server did not accept from no token at all.
   */
  function summarize(status, body, hadToken) {
    var none = { intents: null, completed: null, items: [] };
    function say(state, message) { none.state = state; none.message = message; return none; }
    if (status === 401) return say('signed-out', hadToken ? 'Not signed in: the server did not accept this token. It may have expired; sign in again above.' : 'Not signed in: paste an API token above to see recorded activity.');
    if (status === 403) return say('denied', 'Not shown: this token does not have the assessor role, which reading the audit record needs.');
    if (status !== 200 || !body || !Array.isArray(body.events)) return say('unavailable', 'Unavailable: the API did not answer, so nothing is counted.');
    var events = body.events;
    var count = function (type) { return events.filter(function (e) { return e && e.eventType === type && e.success === true; }).length; };
    return {
      state: events.length === 0 ? 'empty' : 'loaded',
      message: events.length === 0
        ? 'Nothing is recorded yet for this token.'
        : 'Counted in the latest ' + events.length + ' recorded event' + (events.length === 1 ? '' : 's') + (events.length >= LATEST ? ' (older ones are not counted).' : '.'),
      intents: count('intent_created'),
      completed: count('workflow_completed'),
      items: events.slice(0, 5).map(function (e) {
        return { ok: e.success === true, what: readable(String(e.action || e.eventType || '')), who: String(e.actorId || ''), when: String(e.timestamp || '') };
      }),
    };
  }

  /** A recorded time as this browser's place writes it; the recorded text itself when it is not a time. */
  function when(text) {
    var at = new Date(text);
    return isNaN(at.getTime()) ? text : at.toLocaleString();
  }

  /** Put a summary on the page. */
  function show(doc, summary) {
    var set = function (id, text) { var el = doc.getElementById(id); if (el) el.textContent = text; };
    set('stat-intents', summary.intents === null ? '\u2014' : String(summary.intents));
    set('stat-completed', summary.completed === null ? '\u2014' : String(summary.completed));
    set('overview-state', summary.message);
    var state = doc.getElementById('overview-state');
    if (state) state.setAttribute('data-state', summary.state);
    if (root.AegisOverview && typeof root.AegisOverview.onShow === 'function') root.AegisOverview.onShow(summary);
    var list = doc.getElementById('recent-activity');
    if (!list) return;
    while (list.firstChild) list.removeChild(list.firstChild);
    if (summary.items.length === 0) {
      var empty = doc.createElement('p');
      empty.className = 'empty-state';
      empty.textContent = summary.state === 'empty' ? 'No recorded activity yet.' : summary.state === 'loading' ? 'Loading\u2026' : 'Recorded activity is not shown.';
      list.appendChild(empty);
      return;
    }
    summary.items.forEach(function (item) {
      var row = doc.createElement('div');
      row.className = 'activity-item';
      // The outcome is said in words, not by colour alone.
      var outcome = doc.createElement('span');
      outcome.className = item.ok ? 'outcome ok' : 'outcome no';
      outcome.textContent = item.ok ? 'Done' : 'Refused or failed';
      var what = doc.createElement('p');
      what.textContent = item.what;
      var meta = doc.createElement('small');
      meta.textContent = 'by ' + item.who + ', ' + when(item.when);
      row.appendChild(outcome);
      row.appendChild(what);
      row.appendChild(meta);
      list.appendChild(row);
    });
  }

  function load() {
    var doc = root.document;
    show(doc, { state: 'loading', message: 'Loading recorded activity\u2026', intents: null, completed: null, items: [] });
    // The API client is a top-level const of js/api.js, so it is not a property of window.
    var api = typeof AegisAPI !== 'undefined' ? AegisAPI : {};
    var token = api.getStoredToken ? api.getStoredToken() : '';
    if (!token) { show(doc, summarize(401, null, false)); return Promise.resolve(); }
    return root.fetch((api.baseUrl || '') + '/api/v1/audit/events?limit=' + LATEST, { headers: { Authorization: 'Bearer ' + token } })
      .then(function (res) { return res.status === 200 ? res.json().then(function (body) { return summarize(200, body, true); }) : summarize(res.status, null, true); })
      .catch(function () { return summarize(0, null, true); })
      .then(function (summary) { show(doc, summary); });
  }

  root.AegisOverview = { summarize: summarize, show: show, load: load, LATEST: LATEST };

  if (root.document && root.document.addEventListener) {
    root.document.addEventListener('DOMContentLoaded', function () {
      load();
      // Counted again when the token changes and when the Dashboard is opened.
      ['save-api-token-btn', 'clear-api-token-btn'].forEach(function (id) {
        var button = root.document.getElementById(id);
        if (button) button.addEventListener('click', function () { root.setTimeout(load, 0); });
      });
      var link = root.document.querySelector('[data-page="dashboard"]');
      if (link) link.addEventListener('click', function () { root.setTimeout(load, 0); });
    });
  }
})(typeof window !== 'undefined' ? window : globalThis);
