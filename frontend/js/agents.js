/**
 * Agent inventory page (Enterprise M8): the agents registered in the caller's
 * tenant, each with its record, whether it may act now and what is not
 * recorded about it.
 *
 * A client of /api/v1 and nothing more: one read and no write. The server
 * decides who the caller is and which tenant's agents they see, and works out
 * each agent's standing and gaps; this page only puts them in words. All
 * values from the API are written with textContent, never as HTML.
 */
(function () {
  'use strict';

  var TOKEN_KEY = 'aegis.apiToken'; // shared with the other consoles; this tab only
  var $ = function (id) { return document.getElementById(id); };
  var views = ['token', 'agents'];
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
    if (err.code === 'unknown_principal') return 'You are signed in, but you are not registered as a member of a tenant, so there is no tenant whose agents can be shown.';
    if (err.status === 403) return 'This page is for an administrator of a tenant. Your token does not carry that role, or the tenant has not given it to you.';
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
      if (view === 'agents' && a.getAttribute('data-view') === 'agents') a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    var who = subject();
    $('who-label').textContent = who.sub || 'Not signed in';
    $('who-label').title = who.sub ? 'Signed in as ' + who.sub : '';
    $('who-roles').textContent = who.roles.join(', ');
    $('who-avatar').textContent = who.sub ? who.sub.replace(/[^A-Za-z0-9]/g, '').slice(0, 2) || '?' : '?';
    $('sign-out').hidden = !token();
    $('side').classList.remove('open'); $('menu').setAttribute('aria-expanded', 'false');
    document.title = (view === 'token' ? 'Sign in' : 'Agent inventory') + ' | AEGIS-T2A';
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
  function day(iso) { var d = new Date(iso); return isNaN(d) ? String(iso) : d.toLocaleDateString(); }

  // What the server's words mean. A value this page does not know is shown as it came, never dropped.
  var GAPS = {
    no_owner: 'No owner is recorded.',
    owner_not_in_tenant: 'The recorded owner is not a member of this tenant.',
    owner_suspended: 'The owner is suspended.',
    owner_retired: 'The owner has been retired.',
    no_record: 'No record: purpose, accountable team, approval and review were never written for this agent.',
    purpose_not_stated: 'No purpose is stated.',
    accountable_team_not_stated: 'No accountable team is stated.',
    not_approved: 'Not approved yet.',
    not_activated: 'Approved but not activated.',
    review_date_not_set: 'No next review date is set.',
    review_overdue: 'Its review is overdue.'
  };
  var CEILING = {
    read_only: 'May only read',
    propose: 'May propose (simulate) a release, not carry one out',
    act_with_approval: 'May act once a person approves'
  };
  function standing(a) {
    if (a.retiredAt) return { label: 'Retired', text: 'Retired ' + when(a.retiredAt) + '. It cannot act.', bad: true };
    if (a.standingProblem) return { label: 'May not act now', text: a.standingProblem.detail + ' (' + a.standingProblem.code + ')', bad: true };
    if (!a.record) return { label: 'Not stopped by a record', text: 'Nothing recorded stops it: it has no record to check. A release request through it is still decided by policy and approval.', bad: false };
    return { label: 'May take part in a release', text: 'Its record does not stop it now. Each release request is still decided by policy and approval.', bad: false };
  }
  function pair(list, term, value, className) {
    var wrap = el('div'); wrap.appendChild(el('dt', term));
    var dd = el('dd', null, className);
    if (value && value.nodeType) dd.appendChild(value); else dd.textContent = value;
    wrap.appendChild(dd); list.appendChild(wrap);
  }
  function listOr(values, none) { return values && values.length ? values.join(', ') : none; }
  function credentials(a) {
    var c = a.credentials, parts = [c.usable + ' that can be used', c.expired + ' expired', c.revoked + ' revoked'];
    return (a.credentialRequired ? 'Required for a release request. ' : 'Not required for a release request. ') + parts.join(', ') + '.';
  }

  var latest = null;
  function render() {
    var list = clear($('agents-list')), onlyGaps = $('only-gaps').checked, shown = 0;
    latest.agents.forEach(function (a) {
      if (onlyGaps && a.gaps.length === 0) return;
      shown += 1;
      var card = el('article', null, 'agent'), s = standing(a);
      var head = el('header');
      var title = el('h2', a.displayName || a.agentId); head.appendChild(title);
      head.appendChild(el('span', a.agentId, 'mono note'));
      var badge = el('span', null, 'badge ' + (s.bad ? 'stopped' : 'ok'));
      badge.appendChild(icon(s.bad ? 'fa-circle-stop' : 'fa-circle-check')); badge.appendChild(el('span', s.label));
      head.appendChild(badge);
      card.appendChild(head);
      card.appendChild(el('p', s.text, 'standing'));

      var gaps = el('div', null, 'gaps');
      if (a.gaps.length === 0) gaps.appendChild(el('p', 'Nothing this page checks for is missing or due.', 'note'));
      else {
        gaps.appendChild(el('h3', 'Not recorded or due'));
        var ul = el('ul');
        a.gaps.forEach(function (g) {
          var li = el('li'); li.appendChild(icon('fa-triangle-exclamation'));
          li.appendChild(el('span', GAPS[g] || ('Reported by the server as: ' + g)));
          ul.appendChild(li);
        });
        gaps.appendChild(ul);
      }
      card.appendChild(gaps);

      var facts = el('dl', null, 'facts'), r = a.record;
      pair(facts, 'Owner', a.ownerId || 'not recorded', a.ownerId ? '' : 'none');
      pair(facts, 'Registration', a.status === 'active' ? 'Active' : 'Suspended');
      pair(facts, 'May act through it', listOr(a.delegators, 'nobody'), a.delegators.length ? '' : 'none');
      pair(facts, 'Scopes', listOr(a.scopes, 'none'), a.scopes.length ? 'mono' : 'none');
      pair(facts, 'Credentials', credentials(a));
      if (r) {
        pair(facts, 'Purpose', r.purpose || 'not stated', r.purpose ? '' : 'none');
        pair(facts, 'Accountable team', r.accountableTeam || 'not stated', r.accountableTeam ? '' : 'none');
        pair(facts, 'Lifecycle', r.lifecycle + (r.governance === 'governed' ? '' : ', listed for inventory only'));
        pair(facts, 'Most it may do', CEILING[r.autonomyCeiling] || r.autonomyCeiling);
        pair(facts, 'Approved models', listOr(r.approvedModels, 'none recorded'), r.approvedModels.length ? '' : 'none');
        pair(facts, 'Data classes', listOr(r.dataClasses, 'none recorded'), r.dataClasses.length ? '' : 'none');
        pair(facts, 'Cost limit per request', r.budgetMinor === null ? 'no agent limit' : r.budgetMinor + ' minor units', r.budgetMinor === null ? 'none' : '');
        pair(facts, 'Registered by', r.registeredBy);
        pair(facts, 'Approved', r.approvedBy ? 'by ' + r.approvedBy + ' on ' + day(r.approvedAt) : 'not approved', r.approvedBy ? '' : 'none');
        pair(facts, 'Last review', r.lastReviewAt ? day(r.lastReviewAt) : 'none recorded', r.lastReviewAt ? '' : 'none');
        pair(facts, 'Next review due', r.nextReviewAt ? day(r.nextReviewAt) : 'not set', r.nextReviewAt ? '' : 'none');
      }
      card.appendChild(facts);
      list.appendChild(card);
    });
    var total = latest.agents.length;
    $('agents-empty').hidden = total > 0;
    $('agents-none-match').hidden = !(total > 0 && shown === 0);
    document.querySelector('p.filter').hidden = total === 0;
    $('agents-count').textContent = total === 0 ? '' : (onlyGaps ? shown + ' of ' + total + ' agents shown.' : total + (total === 1 ? ' agent, by id.' : ' agents, by id.'));
  }

  function load() {
    status('');
    return api('/tenant/agents').then(function (answer) {
      latest = answer;
      show('agents');
      $('agents-error').hidden = true; $('agents-body').hidden = false;
      $('agents-note').textContent = answer.note;
      $('figure-agents').textContent = String(answer.counts.agents);
      $('figure-gaps').textContent = String(answer.counts.withGaps);
      $('figure-stopped').textContent = String(answer.counts.mayNotActNow);
      $('agents-read-at').textContent = 'Tenant ' + answer.tenantId + ', read ' + when(answer.readAt) + '. Nothing here updates by itself; use Refresh.';
      render();
    }, function (err) {
      latest = null;
      show('agents');
      status('');
      clear($('agents-list')); $('agents-count').textContent = '';
      $('agents-body').hidden = true;
      $('agents-error').textContent = explain(err); $('agents-error').hidden = false;
      if (err.status === 401) {
        try { window.sessionStorage.removeItem(TOKEN_KEY); } catch (e) { /* nothing stored */ }
        show('token'); status(explain(err), true); $('token-input').focus();
      }
      return undefined;
    });
  }
  $('only-gaps').addEventListener('change', function () { if (latest) render(); });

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
