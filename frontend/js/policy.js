/**
 * Policy decisions page (Enterprise M8): what policy decided when each of the
 * caller's tenant's releases was requested.
 *
 * A client of /api/v1 and nothing more: one read and no write. The server
 * decides who the caller is and which tenant's requests they see; the
 * decision, rule, reason and policy revision are the stored ones. The page
 * counts the listed rows by decision and says that the counts cover only
 * what is listed. All values from the API are written with textContent,
 * never as HTML.
 */
(function () {
  'use strict';

  var TOKEN_KEY = 'aegis.apiToken'; // shared with the other consoles; this tab only
  var $ = function (id) { return document.getElementById(id); };
  var views = ['token', 'policy'];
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
    if (err.code === 'unknown_principal') return 'You are signed in, but you are not registered as a member of a tenant, so there is no tenant whose decisions can be shown.';
    if (err.status === 403) return 'This page is for an operator, approver or assessor of a tenant. Your token carries none of those roles, or the tenant has not given them to you.';
    if (err.status === undefined) return 'The server could not be reached, so nothing is listed. Nothing shown here is from an earlier visit.';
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
      if (view === 'policy' && a.getAttribute('data-view') === 'policy') a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    var who = subject();
    $('who-label').textContent = who.sub || 'Not signed in';
    $('who-label').title = who.sub ? 'Signed in as ' + who.sub : '';
    $('who-roles').textContent = who.roles.join(', ');
    $('who-avatar').textContent = who.sub ? who.sub.replace(/[^A-Za-z0-9]/g, '').slice(0, 2) || '?' : '?';
    $('sign-out').hidden = !token();
    $('side').classList.remove('open'); $('menu').setAttribute('aria-expanded', 'false');
    document.title = (view === 'token' ? 'Sign in' : 'Policy decisions') + ' | AEGIS-T2A';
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
  function cell(row, className) { var td = el('td', null, className); row.appendChild(td); return td; }

  var LIMIT = 200; // the most the list route returns
  // What the server's words mean. A value this page does not know is shown as it came.
  var OUTCOMES = {
    ALLOW: ['Allowed without review', 'fa-circle-check', 'ok'],
    AWAIT_APPROVAL: ['Allowed only with a reviewer', 'fa-user-check', 'wait'],
    DENY: ['Denied by policy', 'fa-circle-stop', 'stopped']
  };
  var STATES = {
    pending_review: 'Waiting for review', approved: 'Approved, not run', denied: 'Denied', simulated: 'Simulated only',
    running: 'Running', uncertain: 'Outcome not known', reconciling: 'Checking what happened', verifying: 'Verifying',
    verified: 'Verified', failed: 'Failed', recovering: 'Restoring', recovered: 'Restored',
    manual_review: 'Needs a person', canceled: 'Canceled'
  };

  var latest = null;
  function render() {
    var rows = clear($('policy-rows')), want = $('outcome').value, shown = 0;
    latest.forEach(function (op) {
      var p = op.policy || {};
      if (want && p.outcome !== want) return;
      shown += 1;
      var tr = el('tr');
      var th = el('th'); th.scope = 'row'; tr.appendChild(th);
      var link = el('a', op.operationId, 'mono'); link.href = 'releases.html#operation/' + encodeURIComponent(op.operationId);
      th.appendChild(el('div')).appendChild(link);
      var t = op.plan && op.plan.target ? op.plan.target : null;
      th.appendChild(el('div', t ? t.service + ' to ' + t.environment + (op.mode === 'simulated' ? ', simulation only' : ', live') : (op.mode === 'simulated' ? 'Simulation only' : 'Live'), 'note'));
      th.appendChild(el('div', 'Asked by ' + op.requesterId + ' through ' + op.agentId, 'note'));

      var o = OUTCOMES[p.outcome] || ['Reported by the server as: ' + p.outcome, 'fa-circle-question', 'wait'];
      var dec = cell(tr), badge = el('span', null, 'badge ' + o[2]);
      badge.appendChild(icon(o[1])); badge.appendChild(el('span', o[0]));
      dec.appendChild(badge);
      dec.appendChild(el('div', p.evaluatedAt ? when(p.evaluatedAt) : 'time not recorded', 'note'));

      var why = cell(tr, 'why');
      why.appendChild(el('div', p.ruleId || 'no rule recorded', 'mono'));
      why.appendChild(el('div', p.reason || 'No reason was recorded.'));
      var others = (p.ruleIds || []).filter(function (id) { return id !== p.ruleId; });
      if (others.length) why.appendChild(el('div', 'Also matched: ' + others.join(', '), 'note mono'));

      why.appendChild(el('div', 'Policy ' + (p.policyId || 'not recorded') + ', ' + (p.revision ? 'revision ' + p.revision : 'revision not recorded'), 'note'));

      var became = cell(tr);
      became.appendChild(el('div', STATES[op.state] || op.state));
      if (op.reasonCode) became.appendChild(el('div', op.reasonCode + (op.reasonDetail ? ': ' + op.reasonDetail : ''), 'note'));
      if (op.state === 'denied' && p.outcome !== 'DENY') became.appendChild(el('div', 'Policy did not deny this request; it was refused later, by a reviewer or a check.', 'note'));
      rows.appendChild(tr);
    });
    var total = latest.length;
    $('policy-empty').hidden = total > 0;
    $('policy-none-match').hidden = !(total > 0 && shown === 0);
    $('policy-table').hidden = shown === 0;
    document.querySelector('p.filter').hidden = total === 0;
    $('policy-figures').hidden = total === 0;
    $('policy-count').textContent = total === 0 ? '' : (want ? shown + ' of ' + total + ' listed requests shown, newest first.' : total + (total === 1 ? ' request, newest first.' : ' requests, newest first.'));
  }

  function load() {
    status('');
    return api('/operations?limit=' + LIMIT).then(function (answer) {
      latest = answer.operations || [];
      show('policy');
      $('policy-error').hidden = true; $('policy-body').hidden = false;
      $('policy-limit').hidden = latest.length < LIMIT;
      var count = function (outcome) { return String(latest.filter(function (op) { return op.policy && op.policy.outcome === outcome; }).length); };
      $('figure-all').textContent = String(latest.length);
      $('figure-allow').textContent = count('ALLOW');
      $('figure-await').textContent = count('AWAIT_APPROVAL');
      $('figure-deny').textContent = count('DENY');
      $('policy-read-at').textContent = 'Read ' + new Date().toLocaleString() + '. Nothing here updates by itself; use Refresh.';
      render();
    }, function (err) {
      latest = null;
      show('policy');
      status('');
      clear($('policy-rows')); $('policy-count').textContent = '';
      $('policy-body').hidden = true;
      $('policy-error').textContent = explain(err); $('policy-error').hidden = false;
      if (err.status === 401) {
        try { window.sessionStorage.removeItem(TOKEN_KEY); } catch (e) { /* nothing stored */ }
        show('token'); status(explain(err), true); $('token-input').focus();
      }
      return undefined;
    });
  }
  $('outcome').addEventListener('change', function () { if (latest) render(); });

  // ---- Token and routing ----------------------------------------------------
  function route() {
    if (!token()) { status(''); show('token'); $('token-input').focus(); return Promise.resolve(); }
    return load().then(function () { $('main').focus({ preventScroll: true }); });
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
  $('refresh').addEventListener('click', route);
  route();
})();
