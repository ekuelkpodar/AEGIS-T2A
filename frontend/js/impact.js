/**
 * Service impact page (Enterprise M8): what one service of the caller's
 * tenant relies on, or what relies on it, as far as the registry records.
 *
 * A client of /api/v1 and nothing more: one read per question and no write.
 * The server decides who the caller is and whose services they may ask
 * about, walks the recorded dependencies and lists what it could not see.
 * This page shows that list with every answer and never reads a short answer
 * as an all-clear. All values from the API are written with
 * textContent, never as HTML.
 */
(function () {
  'use strict';

  var TOKEN_KEY = 'aegis.apiToken'; // shared with the other consoles; this tab only
  var $ = function (id) { return document.getElementById(id); };
  var views = ['token', 'impact'];
  var inFlight = 0;

  function token() { try { return window.sessionStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; } }
  function subject() {
    try {
      var part = token().split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      var claims = JSON.parse(atob(part)); // display only; the server verifies the token
      return { sub: String(claims.sub || ''), roles: Array.isArray(claims.roles) ? claims.roles : [] };
    } catch (e) { return { sub: '', roles: [] }; }
  }

  function status(text, isError) {
    var node = $('status');
    node.textContent = text || '';
    node.className = isError ? 'status error' : 'status';
  }
  function busy(delta) { inFlight += delta; $('busy').hidden = inFlight <= 0; }

  function api(path) {
    busy(1);
    return fetch('/api/v1' + path, { headers: { 'Authorization': 'Bearer ' + token() } }).then(function (res) {
      return res.text().then(function (text) {
        var json = {};
        try { json = text ? JSON.parse(text) : {}; } catch (e) { json = {}; }
        if (!res.ok) {
          var err = new Error(json.error || ('The server answered ' + res.status));
          err.code = json.code; err.status = res.status;
          throw err;
        }
        return json;
      });
    }).then(function (v) { busy(-1); return v; }, function (e) { busy(-1); throw e; });
  }

  function explain(err) {
    if (err.status === 401) return 'Your token was not accepted. It may have expired; sign in again.';
    if (err.code === 'unknown_principal') return 'You are signed in, but you are not registered as a member of a tenant, so there is no tenant whose services can be shown.';
    if (err.status === 403) return 'This page is for an operator, approver or assessor of a tenant. Your token carries none of those roles, or the tenant has not given them to you.';
    if (err.status === 404) return 'No service of that name is registered in that environment of your tenant. Nothing can be said about what it touches.';
    if (err.status === undefined) return 'The server could not be reached, so nothing is listed. Treat what the service touches as unknown.';
    return err.message + (err.code ? ' (' + err.code + ')' : '');
  }

  function el(tag, text, className) {
    var node = document.createElement(tag);
    if (text !== undefined && text !== null) node.textContent = String(text);
    if (className) node.className = className;
    return node;
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); return node; }
  function icon(name) { var i = el('i', null, 'fas ' + name); i.setAttribute('aria-hidden', 'true'); return i; }

  function show(view) {
    views.forEach(function (v) { $('view-' + v).hidden = v !== view; });
    document.querySelectorAll('.side nav a').forEach(function (a) {
      if (view === 'impact' && a.getAttribute('data-view') === 'impact') a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    var who = subject();
    $('who-label').textContent = who.sub || 'Not signed in';
    $('who-label').title = who.sub ? 'Signed in as ' + who.sub : '';
    $('who-roles').textContent = who.roles.join(', ');
    $('who-avatar').textContent = who.sub ? who.sub.replace(/[^A-Za-z0-9]/g, '').slice(0, 2) || '?' : '?';
    $('sign-out').hidden = !token();
    $('side').classList.remove('open'); $('menu').setAttribute('aria-expanded', 'false');
    document.title = (view === 'token' ? 'Sign in' : 'Service impact') + ' | AEGIS-T2A';
  }

  var WHY = {
    unknown_outcome: 'A step that changes something was sent and how it ended is not known. It is not sent again.',
    audit_record_missing: 'A step ran and its audit record could not be written.'
  };
  var ENDS = {
    unknown_outcome: 'Held until someone records what happened to the step.',
    audit_record_missing: 'Held until the workflow is resumed.'
  };
  var LIST_LIMIT = 200; // the most the server lists

  function when(iso) { var d = new Date(iso); return isNaN(d) ? String(iso) : d.toLocaleString(); }
  var asked = 0; // only the newest question's answer is shown

  function render(reach, direction) {
    var dependents = direction === 'dependents';
    $('impact-heading').textContent = (dependents ? 'Recorded as relying on ' : 'Recorded as relied on by ') + reach.service + ' in ' + reach.environment;
    $('impact-when').textContent = 'Read from the registry of tenant ' + reach.tenantId + ' at ' + when(reach.readAt) + '. Nothing here updates by itself.';
    var list = clear($('impact-list'));
    reach.visited.forEach(function (v) {
      var freshness = v.freshness || (v.via && v.via.freshness), fresh = freshness === 'fresh';
      var source = v.source || (v.via && v.via.source) || '', outside = source.indexOf('import:') === 0 ? source.slice(7) : '';
      var li = el('li', null, fresh ? 'fresh' : 'stale');
      li.appendChild(icon(fresh ? 'fa-link' : 'fa-triangle-exclamation'));
      var text = el('span');
      text.appendChild(el('strong', v.service));
      text.appendChild(document.createTextNode(' \u00b7 ' + (v.depth === 1 ? 'directly' : v.depth + ' steps away')
        + ' \u00b7 ' + (v.owners && v.owners.length ? 'owner ' + v.owners.join(', ') : 'owner not recorded')
        + (v.registered ? '' : ' \u00b7 not registered here')
        + (v.registered && v.sensitivities ? ' \u00b7 sensitivity ' + (v.sensitivities.length ? v.sensitivities.join(', ') : 'not recorded') : '')
        + (v.businessServices && v.businessServices.length ? ' \u00b7 part of ' + v.businessServices.join(', ') : '')
        + ' \u00b7 link ' + (fresh ? 'observed within ' + reach.freshHours + ' h' : freshness === 'stale' ? 'observed more than ' + reach.freshHours + ' h before' : 'never observed')
        + (outside ? ' \u00b7 link recorded by an outside source (' + outside + ')' : '')
        + (v.reachedBy > 1 ? ' \u00b7 reached ' + v.reachedBy + ' ways' : '')));
      li.appendChild(text);
      list.appendChild(li);
    });
    if (reach.visited.length === 0) {
      list.appendChild(el('li', (dependents ? 'No service is recorded as relying on ' + reach.service : reach.service + ' is not recorded as relying on any service')
        + '. That is what the registry holds, not proof that none does.'));
    }
    var circles = $('impact-circles');
    circles.hidden = !(reach.cycles && reach.cycles.length > 0);
    if (!circles.hidden) {
      circles.textContent = 'Services that depend on each other in a circle: ' + reach.cycles.map(function (group) {
        return group.map(function (id) { return id.slice(id.indexOf('/') + 1); }).join(', ');
      }).join('; ') + '.';
    }
    var unknowns = clear($('impact-unknowns'));
    (reach.unknowns || []).forEach(function (u) { var li = el('li'); li.appendChild(icon('fa-circle-question')); li.appendChild(el('span', u)); unknowns.appendChild(li); });
    $('impact-unknowns-none').hidden = unknowns.childNodes.length > 0;
  }

  $('impact-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var service = $('impact-service').value.trim(), environment = $('impact-environment').value.trim();
    var direction = $('impact-dependencies').checked ? 'dependencies' : 'dependents';
    var mine = ++asked;
    // The earlier answer is taken away before the new one is asked for, so an old answer is never read as the new one.
    $('impact-body').hidden = true; $('impact-error').hidden = true; status('');
    api('/tenant/graph/services/' + encodeURIComponent(service) + '/reach?direction=' + direction + '&environment=' + encodeURIComponent(environment)).then(function (reach) {
      if (mine !== asked) return;
      render(reach, direction);
      $('impact-body').hidden = false; $('impact-body').focus({ preventScroll: true });
    }, function (err) {
      if (mine !== asked) return;
      if (err.status === 401) {
        try { window.sessionStorage.removeItem(TOKEN_KEY); } catch (e2) { /* nothing stored */ }
        show('token'); status(explain(err), true); $('token-input').focus();
        return;
      }
      $('impact-error').textContent = explain(err); $('impact-error').hidden = false;
    });
  });

  // ---- Token and routing ----------------------------------------------------
  function route() {
    if (!token()) { status(''); show('token'); $('token-input').focus(); return Promise.resolve(); }
    show('impact'); status(''); $('impact-service').focus();
    return Promise.resolve();
  }

  $('token-form').addEventListener('submit', function (e) {
    e.preventDefault();
    try { window.sessionStorage.setItem(TOKEN_KEY, $('token-input').value.trim()); } catch (err) { status('This browser will not store the token for this tab.', true); return; }
    $('token-input').value = ''; $('token-input').type = 'password';
    route();
  });
  $('sign-out').addEventListener('click', function () {
    try { window.sessionStorage.removeItem(TOKEN_KEY); } catch (e) { /* nothing stored */ }
    route();
  });
  $('token-show').addEventListener('click', function () {
    var input = $('token-input'), showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    this.textContent = showing ? 'Show' : 'Hide'; this.setAttribute('aria-pressed', String(!showing));
  });
  $('menu').addEventListener('click', function () {
    this.setAttribute('aria-expanded', String($('side').classList.toggle('open')));
  });
  document.querySelector('.content').addEventListener('click', function (e) {
    if (!e.target.closest('#menu')) { $('side').classList.remove('open'); $('menu').setAttribute('aria-expanded', 'false'); }
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') { $('side').classList.remove('open'); $('menu').setAttribute('aria-expanded', 'false'); } });
  route();
})();
