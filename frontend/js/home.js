/**
 * The shell of index.html: who this tab is signed in as, signing in and
 * out from the Dashboard, whether the API answered just now, and the menu
 * on narrow screens. It reads; the only thing it changes is the token kept
 * for this tab. Nothing is written as HTML.
 */
/* global AegisAPI, AegisOverview, window */
(function (root) {
  'use strict';
  var doc = root.document;
  var $ = function (id) { return doc.getElementById(id); };

  function token() { return typeof AegisAPI !== 'undefined' && AegisAPI.getStoredToken ? AegisAPI.getStoredToken() : ''; }

  /** Who the token says it is. For display only: the server verifies the token on every call. */
  function subject(value) {
    try {
      var part = String(value).split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      var claims = JSON.parse(root.atob(part));
      if (!claims || typeof claims !== 'object') return { sub: '', roles: [] };
      return { sub: typeof claims.sub === 'string' ? claims.sub : '', roles: Array.isArray(claims.roles) ? claims.roles.map(String) : [] };
    } catch (_e) { return { sub: '', roles: [] }; }
  }

  function showWho() {
    var value = token();
    var who = subject(value);
    $('who-label').textContent = value ? (who.sub || 'Signed in') : 'Not signed in';
    $('who-roles').textContent = value ? (who.roles.length ? who.roles.join(', ') : 'no roles in the token') : '';
    $('who-avatar').textContent = value && who.sub ? who.sub.slice(0, 2) : '?';
    $('sign-out').hidden = !value;
  }

  /** The sign-in card is on the page while no token is held, or the server did not accept the one held. */
  function showSignIn(state) { $('home-signin').hidden = !!token() && state !== 'signed-out'; }

  function useToken(value) {
    if (typeof AegisAPI !== 'undefined') AegisAPI.saveToken(value);
    var field = $('settings-api-token');
    if (field) field.value = value;
    showWho();
    showSignIn('');
    return refresh();
  }

  /** Ask the API whether it answers. What is shown is what was answered just now, never a stored state. */
  function checkApi() {
    var set = function (state, text, short) {
      $('api-state').setAttribute('data-state', state);
      $('api-state-text').textContent = text;
      $('stat-api').textContent = short;
    };
    set('checking', 'Checking the API\u2026', '\u2014');
    var base = typeof AegisAPI !== 'undefined' && AegisAPI.baseUrl ? AegisAPI.baseUrl : '';
    return root.fetch(base + '/api/v1/health')
      .then(function (res) { if (res.status === 200) set('reachable', 'API reachable', 'Reachable'); else set('unreachable', 'API answered ' + res.status, 'Not healthy'); })
      .catch(function () { set('unreachable', 'API not reachable', 'Not reachable'); });
  }

  function refresh() {
    return Promise.all([checkApi(), typeof AegisOverview !== 'undefined' ? AegisOverview.load() : null]);
  }

  function menu(open) {
    $('side').classList.toggle('open', open);
    $('side-backdrop').hidden = !open;
    $('menu').setAttribute('aria-expanded', open ? 'true' : 'false');
    $('menu').setAttribute('aria-label', open ? 'Close navigation' : 'Open navigation');
  }

  function start() {
    if (typeof AegisOverview !== 'undefined') AegisOverview.onShow = function (summary) { showSignIn(summary.state); };
    showWho();
    showSignIn('');
    checkApi();

    $('home-signin-form').addEventListener('submit', function (event) {
      event.preventDefault();
      var value = $('home-token').value.trim();
      if (!value) return;
      $('home-token').value = '';
      useToken(value);
    });
    $('sign-out').addEventListener('click', function () { useToken(''); });
    $('home-refresh').addEventListener('click', refresh);
    // The token can also be set or cleared in Settings; the chip follows it.
    ['save-api-token-btn', 'clear-api-token-btn'].forEach(function (id) {
      var button = $(id);
      if (button) button.addEventListener('click', function () { root.setTimeout(function () { showWho(); showSignIn(''); }, 0); });
    });

    // The cog in the top bar opens the Settings page, the one place for settings.
    var cog = doc.querySelector('[data-action="open-settings"]');
    var settingsLink = doc.querySelector('[data-page="settings"]');
    if (cog && settingsLink) cog.addEventListener('click', function () { settingsLink.click(); });

    $('menu').addEventListener('click', function () { menu(!$('side').classList.contains('open')); });
    $('side-backdrop').addEventListener('click', function () { menu(false); });
    $('side').addEventListener('click', function (event) { if (event.target.closest && event.target.closest('a')) menu(false); });
    doc.addEventListener('keydown', function (event) { if (event.key === 'Escape') menu(false); });
  }

  root.AegisHome = { subject: subject, refresh: refresh };
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', start); else start();
})(window);
