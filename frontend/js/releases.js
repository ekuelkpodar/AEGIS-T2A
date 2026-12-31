/**
 * Governed releases console (Enterprise M1): operations list, release
 * detail and approval inbox.
 *
 * A client of /api/v1 and nothing more: the server decides who the caller
 * is, which tenant they see and whether a button's action is allowed. All
 * values from the API are written with textContent, never as HTML.
 */
(function () {
  'use strict';

  var TOKEN_KEY = 'aegis.apiToken'; // shared with the main console; this tab only
  var $ = function (id) { return document.getElementById(id); };
  var views = ['token', 'operations', 'inbox', 'detail'];
  var current = null; // the operation shown in the detail view
  var pendingDecision = null;
  var filter = '';
  var inFlight = 0;
  var pollTimer = null;

  var LIVE = ['running', 'reconciling', 'verifying', 'recovering'];
  var FILTERS = [
    ['', 'All'], ['pending_review', 'Needs review'], ['approved', 'Ready to run'],
    ['running,verifying,reconciling,recovering', 'In progress'], ['uncertain,manual_review', 'Needs attention'],
    ['verified,recovered', 'Completed'], ['failed,denied,canceled', 'Failed or denied'], ['simulated', 'Simulations']
  ];
  var TONE_ICON = { ok: 'fa-check', bad: 'fa-xmark', warn: 'fa-exclamation', info: 'fa-circle' };
  var EVENT_TONE = {
    approval_granted: 'ok', pre_dispatch_checks_passed: 'ok', provider_accepted: 'ok', reconciled_applied: 'ok',
    verification_passed: 'ok', recovery_verified: 'ok', recovery_accepted: 'ok',
    request_denied: 'bad', approval_rejected: 'bad', approval_refused: 'bad', execution_refused: 'bad', reconcile_refused: 'bad', plan_expired: 'bad', dispatch_blocked: 'bad',
    provider_refused: 'bad', verification_failed: 'bad', release_failed: 'bad', escalated_to_manual_review: 'bad',
    outcome_unknown: 'warn', reconciliation_unavailable: 'warn', verification_unavailable: 'warn', dispatch_deferred: 'warn',
    dispatch_not_sent: 'warn', reconciled_not_applied: 'warn', recovery_intent: 'warn'
  };

  var STATE = {
    pending_review: ['Waiting for review', 'warn'], approved: ['Approved, not run', 'info'], denied: ['Denied', 'bad'],
    simulated: ['Simulation only', 'info'], running: ['Running', 'info'], uncertain: ['Outcome unknown', 'warn'],
    reconciling: ['Reconciling', 'info'], verifying: ['Verifying', 'info'], verified: ['Verified', 'ok'],
    failed: ['Failed', 'bad'], recovering: ['Restoring', 'warn'], recovered: ['Recovered', 'warn'],
    manual_review: ['Needs a person', 'bad'], canceled: ['Canceled', 'bad']
  };
  var EVENT = {
    release_requested: 'Release requested', plan_built: 'Plan built', policy_evaluated: 'Policy evaluated',
    simulation_completed: 'Simulation completed (no writes)', review_requested: 'Review requested', request_denied: 'Request denied',
    simulation_only: 'Simulation only', approval_granted: 'Approved', approval_rejected: 'Rejected', approval_refused: 'Decision refused', execution_refused: 'Execution refused', reconcile_refused: 'Reconcile refused',
    plan_expired: 'Plan expired', pre_dispatch_checks_passed: 'Pre-dispatch checks passed', dispatch_blocked: 'Stopped before dispatch',
    dispatch_deferred: 'Dispatch deferred', dispatch_intent: 'Intent to write recorded', dispatch_not_sent: 'Not sent',
    provider_accepted: 'Provider accepted the write', provider_refused: 'Provider refused the write', outcome_unknown: 'Outcome unknown',
    reconciliation_started: 'Asking the provider what happened', reconciled_applied: 'Reconciled: the write was applied',
    reconciled_not_applied: 'Reconciled: the write was not applied', reconciliation_unavailable: 'Provider could not be asked',
    verification_passed: 'Verified: expected version, healthy', verification_failed: 'Verification failed', verification_unavailable: 'Could not verify',
    recovery_intent: 'Intent to restore recorded', recovery_accepted: 'Provider accepted the restore', recovery_verified: 'Previous release restored and verified',
    release_failed: 'Release failed', escalated_to_manual_review: 'Escalated to a person'
  };

  function token() { try { return window.sessionStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; } }
  function subject() {
    try {
      var part = token().split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      var claims = JSON.parse(atob(part)); // display only; the server verifies the token
      return { sub: String(claims.sub || ''), roles: Array.isArray(claims.roles) ? claims.roles : [] };
    } catch (e) { return { sub: '', roles: [] }; }
  }
  function can(role) { var r = subject().roles; return r.indexOf(role) !== -1 || r.indexOf('admin') !== -1; }

  function status(text, isError) {
    var el = $('status');
    el.textContent = text || '';
    el.className = isError ? 'status error' : 'status';
  }

  function busy(delta) { inFlight += delta; $('busy').hidden = inFlight <= 0; }

  function api(method, path, body) {
    busy(1);
    return fetch('/api/v1' + path, {
      method: method,
      headers: { 'Authorization': 'Bearer ' + token(), 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    }).then(function (res) {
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
    if (err.code === 'capability_unavailable') return 'Governed release is not enabled on this server.';
    if (err.code === 'unknown_principal') return 'You are signed in, but you are not registered in any tenant, so there is nothing you can see here.';
    return err.message + (err.code ? ' (' + err.code + ')' : '');
  }

  function el(tag, text, className) {
    var node = document.createElement(tag);
    if (text !== undefined && text !== null) node.textContent = String(text);
    if (className) node.className = className;
    return node;
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); return node; }
  function pair(dl, term, value) {
    if (value === undefined || value === null || value === '') return;
    dl.appendChild(el('dt', term));
    dl.appendChild(el('dd', value));
  }
  function icon(name) { var i = el('i', null, 'fas ' + name); i.setAttribute('aria-hidden', 'true'); return i; }
  function pairNode(dl, term, node) { dl.appendChild(el('dt', term)); var dd = el('dd'); dd.appendChild(node); dl.appendChild(dd); return dd; }
  function stateBadge(node, op) {
    var s = STATE[op.state] || [op.state, 'info'];
    node.textContent = s[0];
    node.className = 'state ' + s[1] + (LIVE.indexOf(op.state) !== -1 ? ' live' : '');
    return node;
  }
  function when(iso) { var d = new Date(iso); return isNaN(d) ? String(iso) : d.toLocaleString(); }
  /** "5 min ago" / "in 12 min", falling back to the date after a week. */
  function relative(iso) {
    var d = new Date(iso); if (isNaN(d)) return String(iso);
    var s = Math.round((d.getTime() - Date.now()) / 1000), a = Math.abs(s);
    if (a < 45) return s <= 0 ? 'just now' : 'in a moment';
    var text = a < 3600 ? Math.round(a / 60) + ' min' : a < 86400 ? Math.round(a / 3600) + ' h' : a < 604800 ? Math.round(a / 86400) + ' d' : null;
    if (text === null) return d.toLocaleDateString();
    return s < 0 ? text + ' ago' : 'in ' + text;
  }
  function timeNode(iso, absolute) {
    var t = el('time', absolute ? when(iso) : relative(iso)); t.dateTime = iso; t.title = when(iso); return t;
  }
  function change(op) { return op.plan.preconditions.currentVersion + ' \u2192 ' + op.plan.artifact.version; }
  function versionNode(op) {
    var v = el('span', null, 'ver');
    v.appendChild(el('span', op.plan.preconditions.currentVersion, 'from'));
    v.appendChild(el('span', '\u2192', 'arrow'));
    v.appendChild(el('span', op.plan.artifact.version, 'to'));
    v.setAttribute('aria-label', 'from ' + op.plan.preconditions.currentVersion + ' to ' + op.plan.artifact.version);
    return v;
  }
  function envNode(op) { return el('span', op.plan.target.environment, 'env ' + op.plan.target.environment); }
  function shorten(value) { var v = String(value); return v.length > 30 ? v.slice(0, 15) + '\u2026' + v.slice(-6) : v; }
  function copyButton(text, what) {
    var b = el('button', null, 'copy'); b.type = 'button'; b.appendChild(icon('fa-copy'));
    b.setAttribute('aria-label', 'Copy ' + what); b.title = 'Copy ' + what;
    b.addEventListener('click', function (e) {
      e.stopPropagation();
      if (!navigator.clipboard) { status('Copying is not available here; select the text instead.', true); return; }
      navigator.clipboard.writeText(text).then(function () { status('Copied ' + what + '.'); },
        function () { status('The browser did not allow copying; select the text instead.', true); });
    });
    return b;
  }
  function copyable(text, what, short) {
    var wrap = el('span'); var code = el('span', short ? shorten(text) : text, 'mono'); if (short) code.title = text;
    wrap.appendChild(code); wrap.appendChild(copyButton(text, what)); return wrap;
  }
  function age(hours) { return hours < 1 ? 'less than an hour ago' : hours < 48 ? Math.round(hours) + ' h ago' : Math.round(hours / 24) + ' days ago'; }
  function stopPolling() { if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; } }

  function show(view) {
    views.forEach(function (v) { $('view-' + v).hidden = v !== view; });
    document.querySelectorAll('.side nav a').forEach(function (a) {
      if (a.getAttribute('data-view') === view) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    var who = subject();
    $('who-label').textContent = who.sub || 'Not signed in';
    $('who-label').title = who.sub ? 'Signed in as ' + who.sub : '';
    $('who-roles').textContent = who.roles.join(', ');
    $('who-avatar').textContent = who.sub ? who.sub.replace(/[^A-Za-z0-9]/g, '').slice(0, 2) || '?' : '?';
    $('sign-out').hidden = !token();
    $('side').classList.remove('open'); $('menu').setAttribute('aria-expanded', 'false');
    document.title = ({ operations: 'Operations', inbox: 'Approval inbox', detail: 'Release', token: 'Sign in' })[view] + ' | AEGIS-T2A';
  }

  // ---- Operations list ------------------------------------------------------
  function liveCount(outcomes, state) {
    return outcomes.byState.filter(function (r) { return r.mode === 'live' && r.state === state; })
      .reduce(function (n, r) { return n + r.count; }, 0);
  }

  function countFor(outcomes, states) {
    return outcomes.byState.filter(function (r) { return states === '' || states.split(',').indexOf(r.state) !== -1; })
      .reduce(function (n, r) { return n + r.count; }, 0);
  }

  function renderFilters(outcomes) {
    var group = clear($('state-filter'));
    FILTERS.forEach(function (f) {
      var b = el('button', f[1]); b.type = 'button';
      b.setAttribute('aria-pressed', String(f[0] === filter));
      if (outcomes) b.appendChild(el('span', countFor(outcomes, f[0]), 'n'));
      b.addEventListener('click', function () { filter = f[0]; loadOperations(); });
      group.appendChild(b);
    });
  }

  function applySearch() {
    var q = $('search').value.trim().toLowerCase(), shown = 0, rows = $('operations-body').children;
    for (var i = 0; i < rows.length; i++) {
      var match = q === '' || rows[i].getAttribute('data-text').indexOf(q) !== -1;
      rows[i].hidden = !match; if (match) shown++;
    }
    var empty = $('operations-empty'), none = shown === 0;
    empty.hidden = !none;
    document.querySelector('#view-operations .table-wrap').hidden = none;
    $('operations-empty-hint').hidden = !(none && rows.length === 0 && filter === '');
    $('operations-empty-text').textContent = rows.length > 0 ? 'No operation matches your search.'
      : filter ? 'Nothing is in this state right now.' : 'No releases have been requested yet. Request the first one from the command line:';
    return shown;
  }

  function loadOperations() {
    show('operations');
    return Promise.all([
      api('GET', '/operations' + (filter ? '?state=' + encodeURIComponent(filter) : '')),
      api('GET', '/operations/outcomes')
    ]).then(function (results) {
      var ops = results[0].operations, o = results[1].outcomes;
      renderFilters(o);
      var body = clear($('operations-body'));
      ops.forEach(function (op) {
        var tr = document.createElement('tr'), href = '#operation/' + encodeURIComponent(op.operationId);
        tr.setAttribute('data-text', [op.plan.target.service, op.plan.target.environment, op.plan.project, change(op), op.requesterId, op.agentId,
          (STATE[op.state] || [op.state])[0]].join(' ').toLowerCase());
        var svc = el('td'); var a = el('a', op.plan.target.service); a.href = href;
        a.setAttribute('aria-label', 'Open release of ' + op.plan.target.service + ' ' + change(op));
        svc.appendChild(a); svc.appendChild(envNode(op)); svc.appendChild(el('span', op.plan.project, 'sub'));
        tr.appendChild(svc);
        var ch = el('td'); ch.appendChild(versionNode(op)); tr.appendChild(ch);
        var st = el('td'); st.appendChild(stateBadge(el('span'), op));
        if (op.mode === 'simulated') st.appendChild(el('span', 'no writes', 'sub'));
        tr.appendChild(st);
        var by = el('td', op.requesterId); by.appendChild(el('span', 'via ' + op.agentId, 'sub')); tr.appendChild(by);
        var up = el('td'); up.appendChild(timeNode(op.updatedAt)); tr.appendChild(up);
        var chev = el('td', null, 'chev'); chev.appendChild(icon('fa-chevron-right')); tr.appendChild(chev);
        tr.addEventListener('click', function (e) { if (!e.target.closest('a, button')) window.location.hash = href; });
        body.appendChild(tr);
      });
      var dl = clear($('outcomes'));
      [['Verified', o.verifiedLiveOutcomes, 'ok', 'fa-circle-check'], ['Recovered', o.recoveredLiveOutcomes, 'warn', 'fa-rotate-left'],
        ['Failed', o.failedLiveOutcomes, 'bad', 'fa-circle-xmark'], ['Needs a person', liveCount(o, 'manual_review'), 'bad', 'fa-user-clock'],
        ['Outcome unknown', o.unknownOutcomes, 'warn', 'fa-circle-question'], ['Simulations (not counted)', o.simulatedOperations, 'info', 'fa-flask']
      ].forEach(function (row) {
        var box = el('div', null, 'tone-' + row[2] + (row[1] ? '' : ' zero'));
        var ic = el('span', null, 'tile-icon'); ic.appendChild(icon(row[3])); box.appendChild(ic);
        box.appendChild(el('dt', row[0])); box.appendChild(el('dd', row[1] === undefined ? '\u2013' : row[1])); dl.appendChild(box);
      });
      var shown = applySearch();
      status(shown + ' operation' + (shown === 1 ? '' : 's') + ' shown.');
    }).catch(function (err) { status(explain(err), true); if (err.status === 401) askToken(); });
  }

  // ---- Approval inbox -------------------------------------------------------
  function refreshInboxCount() {
    if (!can('approver')) { $('inbox-count').hidden = true; return Promise.resolve(); }
    return api('GET', '/approvals/inbox').then(function (r) {
      var badge = $('inbox-count');
      badge.hidden = r.reviewable.length === 0;
      badge.textContent = r.reviewable.length;
      badge.setAttribute('aria-label', r.reviewable.length + ' waiting');
      return r;
    }).catch(function () { $('inbox-count').hidden = true; });
  }

  function loadInbox() {
    show('inbox');
    var list = clear($('inbox-list')), empty = $('inbox-empty');
    if (!can('approver')) {
      empty.hidden = false; $('inbox-empty-text').textContent = 'Your token does not carry the approver role, so you cannot review plans.';
      status(''); return Promise.resolve();
    }
    return api('GET', '/approvals/inbox').then(function (r) {
      r.reviewable.forEach(function (op) {
        var card = el('div', null, 'card');
        var head = el('div', null, 'card-head');
        var h = el('h2', op.plan.target.service); h.appendChild(envNode(op)); h.appendChild(versionNode(op)); head.appendChild(h);
        var left = (new Date(op.plan.expiresAt).getTime() - Date.now()) / 60000;
        var exp = el('span', null, 'expires' + (left < 10 ? ' soon' : '')); exp.appendChild(icon('fa-clock'));
        exp.appendChild(document.createTextNode(' Plan expires ' + relative(op.plan.expiresAt))); exp.title = when(op.plan.expiresAt);
        head.appendChild(exp); card.appendChild(head);
        var dl = el('dl');
        pair(dl, 'Requested by', op.requesterId + ' via agent ' + op.agentId);
        pair(dl, 'Why review', op.simulation.reviewRequired.reason);
        pair(dl, 'If unhealthy', op.plan.recovery.authorized ? 'Restore ' + op.plan.recovery.restoreArtifact.version : 'No automatic restore');
        pair(dl, 'Not known', op.simulation.unknowns.join('; '));
        pairNode(dl, 'Plan digest', copyable(op.planDigest, 'plan digest', true));
        card.appendChild(dl);
        var actions = el('div', null, 'actions');
        var open = el('a', 'Read the full plan'); open.href = '#operation/' + encodeURIComponent(op.operationId);
        actions.appendChild(open);
        actions.appendChild(decisionButton(op, 'approved'));
        actions.appendChild(decisionButton(op, 'rejected'));
        card.appendChild(actions);
        list.appendChild(card);
      });
      r.ownRequests.forEach(function (own) {
        var card = el('div', null, 'card');
        var a = el('a', own.operationId); a.href = '#operation/' + encodeURIComponent(own.operationId);
        card.appendChild(a); card.appendChild(el('p', own.reason, 'lede'));
        list.appendChild(card);
      });
      empty.hidden = r.reviewable.length + r.ownRequests.length > 0;
      $('inbox-empty-text').textContent = 'You are all caught up. Nothing is waiting for your review.';
      $('inbox-count').hidden = r.reviewable.length === 0; $('inbox-count').textContent = r.reviewable.length;
      status(r.reviewable.length + ' plan' + (r.reviewable.length === 1 ? '' : 's') + ' waiting for your decision.');
    }).catch(function (err) { status(explain(err), true); if (err.status === 401) askToken(); });
  }

  function decisionButton(op, decision) {
    var b = el('button', null, decision === 'approved' ? '' : 'danger');
    b.type = 'button'; b.appendChild(icon(decision === 'approved' ? 'fa-check' : 'fa-xmark'));
    b.appendChild(document.createTextNode(decision === 'approved' ? 'Approve\u2026' : 'Reject\u2026'));
    b.addEventListener('click', function () { openDecision(op, decision, b); });
    return b;
  }

  function openDecision(op, decision, opener) {
    pendingDecision = { op: op, decision: decision, opener: opener };
    $('decision-title').textContent = decision === 'approved' ? 'Approve this plan?' : 'Reject this plan?';
    $('decision-summary').textContent = (decision === 'approved'
      ? 'You are approving exactly this: deploy ' : 'You are rejecting: deploy ')
      + op.plan.target.service + ' ' + change(op) + ' to ' + op.plan.target.environment + ', requested by ' + op.requesterId
      + '. Your decision is recorded under your name and applies only to this plan digest.';
    $('decision-digest').textContent = op.planDigest;
    $('decision-reason').value = '';
    $('decision-error').hidden = true;
    $('decision-confirm').textContent = decision === 'approved' ? 'Approve' : 'Reject';
    $('decision-confirm').className = decision === 'approved' ? '' : 'danger';
    $('decision-dialog').showModal();
    $('decision-reason').focus();
  }

  function submitDecision(event) {
    event.preventDefault();
    var p = pendingDecision; if (!p) return;
    var confirm = $('decision-confirm'); confirm.disabled = true;
    api('POST', '/operations/' + encodeURIComponent(p.op.operationId) + '/decision', {
      decision: p.decision, planDigest: p.op.planDigest, reason: $('decision-reason').value || undefined
    }).then(function () {
      $('decision-dialog').close();
      status(p.decision === 'approved' ? 'Approved. The requester can now run it.' : 'Rejected.');
      return route();
    }).catch(function (err) {
      var box = $('decision-error'); box.textContent = explain(err); box.hidden = false;
    }).then(function () { confirm.disabled = false; });
  }

  // ---- Release detail -------------------------------------------------------
  /** Five steps, each done, current, bad, warn or todo, worked out from the state the server reports. */
  function stepsFor(op) {
    var s = ['done', 'done', 'todo', 'todo', 'todo'];
    var hint = ['by ' + op.requesterId, op.policy.outcome === 'DENY' ? 'Policy refused it' : 'No provider writes', '', '', ''];
    var sent = !!(op.receipt || op.verification);
    var reviewed = function () { s[2] = 'done'; hint[2] = op.approval ? 'Approved by ' + op.approval.reviewerId : 'Not required'; };
    switch (op.state) {
      case 'pending_review': s[2] = 'current'; hint[2] = 'Waiting for a reviewer'; break;
      case 'simulated': hint[1] = 'Simulation only'; hint[2] = 'Not applicable'; break;
      case 'canceled': s[2] = 'bad'; hint[2] = 'Canceled'; break;
      case 'denied':
        if (!op.approval) { if (op.policy.outcome === 'DENY') s[1] = 'bad'; else { s[2] = 'bad'; hint[2] = 'Not approved in time'; } }
        else if (op.approval.decision === 'rejected') { s[2] = 'bad'; hint[2] = 'Rejected by ' + op.approval.reviewerId; }
        else { reviewed(); s[3] = 'bad'; hint[3] = 'Stopped before sending'; }
        break;
      case 'approved': reviewed(); s[3] = 'current'; hint[3] = 'Ready to run'; break;
      case 'running': case 'reconciling': reviewed(); s[3] = 'current'; hint[3] = op.state === 'running' ? 'Sending' : 'Asking the provider'; break;
      case 'uncertain': reviewed(); s[3] = 'warn'; hint[3] = 'Outcome unknown'; break;
      case 'verifying': reviewed(); s[3] = 'done'; s[4] = 'current'; hint[4] = 'Checking health'; break;
      case 'verified': reviewed(); s[3] = 'done'; s[4] = 'done'; hint[4] = 'Healthy'; break;
      case 'recovering': case 'recovered': reviewed(); s[3] = 'done'; s[4] = 'warn'; hint[4] = op.state === 'recovered' ? 'Previous release restored' : 'Restoring previous release'; break;
      case 'failed': case 'manual_review':
        reviewed();
        if (sent) { s[3] = 'done'; s[4] = 'bad'; hint[4] = op.state === 'failed' ? 'Failed' : 'Needs a person'; }
        else { s[3] = 'bad'; hint[3] = op.state === 'failed' ? 'Provider refused' : 'Needs a person'; }
        break;
      default: break;
    }
    return ['Requested', 'Planned and simulated', 'Review', 'Sent to provider', 'Verified'].map(function (label, i) {
      return { label: label, status: s[i], hint: hint[i] };
    });
  }

  function renderSteps(op) {
    var ol = clear($('detail-steps'));
    var mark = { done: 'fa-check', bad: 'fa-xmark', warn: 'fa-exclamation', current: 'fa-circle', todo: '' };
    var word = { done: 'done', bad: 'stopped here', warn: 'needs attention', current: 'in progress', todo: 'not reached' };
    stepsFor(op).forEach(function (step) {
      var li = el('li', null, step.status);
      if (step.status === 'current') li.setAttribute('aria-current', 'step');
      var dot = el('span', null, 'dot'); if (mark[step.status]) dot.appendChild(icon(mark[step.status])); li.appendChild(dot);
      li.appendChild(el('span', step.label, 'label'));
      li.appendChild(el('span', word[step.status], 'sr-only'));
      if (step.hint) li.appendChild(el('span', step.hint, 'hint'));
      ol.appendChild(li);
    });
  }

  // What relies on the release's service, several steps out (docs/enterprise/operational-graph.md). A release
  // carries the reading taken when it was requested, and that is what is shown: the same for everyone who looks.
  // A release from before that was recorded gets a reading taken now, and the page says which it is.
  function renderReach(reach, service, recorded) {
    var list = clear($('detail-reach')), unknowns = clear($('detail-reach-unknowns')), circles = $('detail-reach-circles');
    circles.hidden = true; $('detail-reach-error').hidden = true;
    $('detail-reach-when').textContent = recorded
      ? 'As your tenant\u2019s registry recorded it when this release was requested (' + when(reach.readAt) + ').'
      : 'This release carries no reading from when it was requested; this one was read from your tenant\u2019s registry just now.';
    reach.visited.forEach(function (v) {
      var freshness = v.freshness || v.via.freshness, fresh = freshness === 'fresh';
      var source = v.source || (v.via && v.via.source) || '', outside = source.indexOf('import:') === 0 ? source.slice(7) : '';
      var li = el('li', null, fresh ? 'fresh' : 'stale');
      li.appendChild(icon(fresh ? 'fa-link' : 'fa-triangle-exclamation'));
      var text = el('span');
      text.appendChild(el('strong', v.service));
      text.appendChild(document.createTextNode(' \u00b7 ' + (v.depth === 1 ? 'directly' : v.depth + ' steps away')
        + ' \u00b7 ' + (v.owners.length ? 'owner ' + v.owners.join(', ') : 'owner not recorded')
        + (v.registered ? '' : ' \u00b7 not registered here')
        + (v.registered && v.sensitivities ? ' \u00b7 sensitivity ' + (v.sensitivities.length ? v.sensitivities.join(', ') : 'not recorded') : '')
        + (v.businessServices && v.businessServices.length ? ' \u00b7 part of ' + v.businessServices.join(', ') : '')
        + ' \u00b7 link ' + (fresh ? 'observed within ' + reach.freshHours + ' h' : freshness === 'stale' ? 'observed more than ' + reach.freshHours + ' h before' : 'never observed')
        + (outside ? ' \u00b7 link recorded by an outside source (' + outside + ')' : '')
        + (v.reachedBy > 1 ? ' \u00b7 reached ' + v.reachedBy + ' ways' : '')));
      li.appendChild(text);
      list.appendChild(li);
    });
    if (reach.visited.length === 0) list.appendChild(el('li', 'No service is recorded as relying on ' + service + '. That is what the registry holds, not proof that none does.'));
    if (reach.cycles.length > 0) {
      circles.hidden = false;
      circles.textContent = 'Services that depend on each other in a circle: ' + reach.cycles.map(function (group) {
        return group.map(function (id) { return id.slice(id.indexOf('/') + 1); }).join(', ');
      }).join('; ') + '.';
    }
    reach.unknowns.forEach(function (u) { var li = el('li'); li.appendChild(icon('fa-circle-question')); li.appendChild(el('span', u)); unknowns.appendChild(li); });
    if (recorded) $('detail-reach-digest').textContent = 'Graph digest ' + reach.graphDigest;
    $('detail-reach-digest').hidden = !recorded;
  }

  // Release, defer and staged rollout, as the server sets them out from the reading recorded with the release.
  var OPTION_TITLES = { release: 'Release now', defer: 'Wait', staged: 'Roll out in stages' };
  function loadOptions(op) {
    var box = clear($('detail-options')), reasons = clear($('detail-options-reasons')), error = $('detail-options-error');
    error.hidden = true; $('detail-options-review').hidden = true;
    return api('GET', '/operations/' + encodeURIComponent(op.operationId) + '/options').then(function (res) {
      if (!current || current.op.operationId !== op.operationId) return;
      var c = res.comparison;
      $('detail-options-review').hidden = !c.needsReview;
      c.reviewReasons.forEach(function (r) { reasons.appendChild(el('li', r)); });
      c.options.forEach(function (o) {
        var section = el('section', null, 'option' + (o.describable ? '' : ' undescribed'));
        section.appendChild(el('h3', OPTION_TITLES[o.option] || o.option));
        if (!o.describable) section.appendChild(el('p', 'Cannot be described from the record.', 'note'));
        var statements = el('ul', null, 'statements');
        o.statements.forEach(function (s) { statements.appendChild(el('li', s)); });
        section.appendChild(statements);
        section.appendChild(el('h4', 'Not known'));
        var unknowns = el('ul', null, 'unknowns');
        o.unknowns.forEach(function (u) { var li = el('li'); li.appendChild(icon('fa-circle-question')); li.appendChild(el('span', u)); unknowns.appendChild(li); });
        section.appendChild(unknowns);
        box.appendChild(section);
      });
    }, function (err) {
      error.hidden = false;
      error.textContent = 'The options could not be set out: ' + explain(err) + ' Nothing should be read into their absence.';
    });
  }

  function loadReach(op) {
    var service = op.plan.target.service;
    if (op.simulation.reach) { renderReach(op.simulation.reach, service, true); return Promise.resolve(); }
    return api('GET', '/tenant/graph/services/' + encodeURIComponent(service) + '/reach?direction=dependents&environment=' + encodeURIComponent(op.plan.target.environment))
      .then(function (reach) {
        if (!current || current.op.operationId !== op.operationId) return; // another release is shown by now
        renderReach(reach, service, false);
      }, function (err) {
        clear($('detail-reach')); $('detail-reach-circles').hidden = true; $('detail-reach-digest').hidden = true; $('detail-reach-when').textContent = '';
        $('detail-reach-error').hidden = false;
        $('detail-reach-error').textContent = 'What relies on this service could not be read: ' + explain(err) + ' Treat it as unknown.';
        clear($('detail-reach-unknowns')).appendChild(el('li', 'Everything: the list could not be read.'));
      });
  }

  function loadDetail(id, quiet) {
    show('detail');
    stopPolling();
    return Promise.all([
      api('GET', '/operations/' + encodeURIComponent(id)),
      api('GET', '/operations/' + encodeURIComponent(id) + '/evidence')
    ]).then(function (results) {
      var op = results[0].operation, ev = results[1].evidence;
      current = { op: op, evidence: ev };
      var tone = (STATE[op.state] || ['', 'info'])[1];
      var title = clear($('detail-title')); title.appendChild(document.createTextNode(op.plan.target.service)); title.appendChild(envNode(op));
      $('detail-crumb').textContent = op.plan.target.service + ' ' + change(op);
      var sub = clear($('detail-sub')); sub.appendChild(versionNode(op));
      sub.appendChild(document.createTextNode(' \u00b7 requested by ' + op.requesterId + ' \u00b7 updated ' + relative(op.updatedAt)));
      document.title = op.plan.target.service + ' ' + change(op) + ' | AEGIS-T2A';
      stateBadge($('detail-state'), op);
      renderSteps(op);
      var reason = $('detail-reason');
      reason.hidden = !op.reasonDetail; reason.textContent = op.reasonDetail || ''; reason.className = 'callout ' + tone;
      var note = $('detail-fixture');
      note.hidden = false;
      note.textContent = (op.mode === 'simulated' ? 'Simulation: nothing was sent to the provider. ' : '')
        + 'Connector maturity: ' + String(ev.summary.connectorMaturity).replace(/_/g, ' ') + '. ' + ev.limitations[0];

      var effects = clear($('detail-effects'));
      op.plan.expectedEffects.forEach(function (e) {
        var tr = document.createElement('tr');
        tr.appendChild(el('td', e.field.charAt(0).toUpperCase() + e.field.slice(1).replace(/([A-Z])/g, ' $1').toLowerCase()));
        var b = el('td', shorten(e.before), 'before'); b.title = e.before; tr.appendChild(b);
        var a = el('td', shorten(e.after), 'after'); a.title = e.after; tr.appendChild(a);
        effects.appendChild(tr);
      });
      var diff = clear($('detail-diff'));
      op.diff.forEach(function (line) { diff.appendChild(el('li', line, /^Change /.test(line) ? 'change' : '')); });
      var plan = clear($('detail-plan'));
      pair(plan, 'Target', op.plan.target.service + ' in ' + op.plan.target.environment + ', project ' + op.plan.project);
      pair(plan, 'Owner', op.plan.target.owner + ' (accountable: ' + op.plan.target.accountableTeam + ')');
      pair(plan, 'Acting agent', op.agentId + ', adapter ' + op.plan.adapter.id + '@' + op.plan.adapter.version);
      pair(plan, 'Success means', 'Version ' + op.plan.verification.expectedVersion + ' is running and healthy within ' + op.plan.verification.windowMs + ' ms');
      pair(plan, 'If unhealthy', op.plan.recovery.authorized ? 'Restore ' + op.plan.recovery.restoreArtifact.version + '. ' + op.plan.recovery.limitations.join('. ') : 'No automatic restore was authorized');
      pair(plan, 'Estimated cost', op.plan.estimatedCost.amountMinor + ' ' + op.plan.estimatedCost.currency + ' minor units (' + op.plan.estimatedCost.basis + ')');
      pair(plan, 'Risk factors', op.plan.riskFactors.join('; '));
      pair(plan, 'Plan expires', when(op.plan.expiresAt) + ' (' + relative(op.plan.expiresAt) + ')');
      pairNode(plan, 'Plan digest', copyable(op.planDigest, 'plan digest'));
      pairNode(plan, 'Operation', copyable(op.operationId, 'operation id'));

      var sim = clear($('detail-sim'));
      pair(sim, 'Provider writes', op.simulation.providerWrites);
      pair(sim, 'Observed', op.simulation.observed.version + ', ' + op.simulation.observed.health + ', revision ' + op.simulation.observed.revision);
      pair(sim, 'Restore', (op.simulation.recoveryFeasibility.feasible ? 'Possible. ' : 'Not possible. ') + op.simulation.recoveryFeasibility.reason);
      pair(sim, 'Review', op.simulation.reviewRequired.reason);
      var unknowns = clear($('detail-unknowns'));
      op.simulation.unknowns.forEach(function (u) { var li = el('li'); li.appendChild(icon('fa-circle-question')); li.appendChild(el('span', u)); unknowns.appendChild(li); });
      if (op.simulation.unknowns.length === 0) unknowns.appendChild(el('li', 'Nothing flagged.'));
      var deps = clear($('detail-deps'));
      op.simulation.dependencies.forEach(function (d) {
        var li = el('li', null, d.freshness === 'fresh' ? 'fresh' : 'stale');
        li.appendChild(icon(d.freshness === 'fresh' ? 'fa-link' : 'fa-triangle-exclamation'));
        li.appendChild(el('span', d.relation + ' ' + d.service + ' (owner ' + d.owner + '): '
          + (d.freshness === 'fresh' ? 'observed ' + age(d.ageHours) : d.freshness === 'stale' ? 'stale, last observed ' + age(d.ageHours) : 'never observed')));
        deps.appendChild(li);
      });
      if (op.simulation.dependencies.length === 0) deps.appendChild(el('li', 'None recorded.'));
      if (!quiet) { loadReach(op); loadOptions(op); }

      var dec = clear($('detail-decision'));
      pair(dec, 'Policy', op.policy.policyId + ', revision ' + op.policy.revision);
      pair(dec, 'Decision', ({ ALLOW: 'Allowed', AWAIT_APPROVAL: 'Needs approval', DENY: 'Denied' })[op.policy.outcome] + ' by rule ' + op.policy.ruleId);
      pair(dec, 'Reason', op.policy.reason);
      pair(dec, 'Requested by', op.requesterId + ' via agent ' + op.agentId);
      if (op.approval) {
        pair(dec, 'Review', (op.approval.decision === 'approved' ? 'Approved' : 'Rejected') + ' by ' + op.approval.reviewerId + ' on ' + when(op.approval.decidedAt));
        pair(dec, 'Reviewer note', op.approval.reason);
        pair(dec, 'Approval expires', when(op.approval.expiresAt));
        pair(dec, 'Bound to', 'digest ' + op.approval.planDigest.slice(0, 19) + '\u2026, ' + op.approval.target + ', adapter ' + op.approval.adapterId + '@' + op.approval.adapterVersion + ', policy ' + op.approval.policyRevision);
      } else if (op.state === 'pending_review') pair(dec, 'Review', 'Waiting for someone other than ' + op.requesterId);

      var res = clear($('detail-result'));
      if (op.receipt) pair(res, 'Provider receipt', op.receipt.providerKey + ', revision ' + op.receipt.resultingRevision + (op.receipt.source === 'reconciliation' ? ' (learned by asking the provider afterwards)' : ''));
      if (op.verification) pair(res, 'Verification', op.verification.result.replace(/_/g, ' ') + ': saw version ' + op.verification.observedVersion + ', ' + op.verification.observedHealth + ' after ' + op.verification.checks + ' check(s)');
      if (op.recovery) pair(res, 'Recovery', op.recovery.detail);
      if (!op.receipt && !op.verification && !op.recovery) pair(res, 'Provider', 'Nothing has been sent to the provider.');
      var next = clear($('detail-next'));
      op.nextSteps.forEach(function (n) { next.appendChild(el('li', n)); });
      next.hidden = op.nextSteps.length === 0;

      var actions = clear($('detail-actions'));
      var me = subject().sub;
      if (op.state === 'pending_review' && can('approver') && me !== op.requesterId) {
        actions.appendChild(decisionButton(op, 'approved')); actions.appendChild(decisionButton(op, 'rejected'));
      }
      if (op.state === 'approved' && can('operator') && me === op.requesterId) actions.appendChild(actionButton('Run the approved release', 'execute', op, 'fa-play'));
      if (['uncertain', 'running', 'reconciling', 'verifying', 'recovering'].indexOf(op.state) !== -1 && can('operator')) {
        actions.appendChild(actionButton('Ask the provider what happened', 'reconcile', op, 'fa-satellite-dish'));
      }

      var tl = clear($('detail-timeline'));
      ev.timeline.forEach(function (e) {
        var kind = EVENT_TONE[e.type] || 'info';
        var li = el('li', null, kind);
        var dot = el('span', null, 'dot'); dot.appendChild(icon(TONE_ICON[kind])); li.appendChild(dot);
        var body = el('div', null, 'body');
        body.appendChild(el('div', EVENT[e.type] || e.type, 'what'));
        body.appendChild(el('div', 'Record ' + e.seq + ' \u00b7 by ' + e.actor.id + ' (' + e.actor.type + ')', 'by'));
        var detail = e.payload.detail || e.payload.reason || e.payload.reasonCode;
        if (detail) body.appendChild(el('div', String(detail), 'more'));
        li.appendChild(body);
        li.appendChild(timeNode(e.occurredAt, true));
        tl.appendChild(li);
      });
      if (!quiet) status(ev.timeline.length + ' timeline records.');
      // While the server is still working on it, look again shortly.
      if (LIVE.indexOf(op.state) !== -1) {
        pollTimer = setTimeout(function () {
          if (current && current.op.operationId === id && !$('view-detail').hidden && !$('decision-dialog').open) loadDetail(id, true);
        }, 3000);
      }
    }).catch(function (err) { status(explain(err), true); if (err.status === 401) askToken(); });
  }

  function actionButton(label, action, op, iconName) {
    var b = el('button'); b.type = 'button'; b.appendChild(icon(iconName)); b.appendChild(document.createTextNode(label));
    b.addEventListener('click', function () {
      b.disabled = true; status(label + '\u2026');
      api('POST', '/operations/' + encodeURIComponent(op.operationId) + '/' + action, {})
        .then(function () { return loadDetail(op.operationId); })
        .catch(function (err) { return loadDetail(op.operationId).then(function () { status(explain(err), true); }); });
    });
    return b;
  }

  function downloadEvidence() {
    if (!current) return;
    var blob = new Blob([JSON.stringify(current.evidence, null, 2) + '\n'], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'aegis-release-evidence-' + current.op.operationId + '.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
    status('Evidence downloaded. Verify it offline with: aegis release verify-evidence <file> --keys <keys.json>');
  }

  // ---- Token and routing ----------------------------------------------------
  function askToken() { stopPolling(); show('token'); $('token-input').focus(); }

  function route() {
    stopPolling();
    if (!token()) { status(''); askToken(); return Promise.resolve(); }
    var hash = window.location.hash.replace(/^#/, '') || 'operations';
    var done;
    if (hash.indexOf('operation/') === 0) done = loadDetail(decodeURIComponent(hash.slice('operation/'.length)));
    else if (hash === 'inbox') done = loadInbox();
    else done = loadOperations();
    refreshInboxCount();
    return done.then(function () { $('main').focus({ preventScroll: true }); });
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
  $('search').addEventListener('input', function () {
    var shown = applySearch(); status(shown + ' operation' + (shown === 1 ? '' : 's') + ' shown.');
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
  $('download-evidence').addEventListener('click', downloadEvidence);
  $('decision-form').addEventListener('submit', submitDecision);
  $('decision-cancel').addEventListener('click', function () { $('decision-dialog').close(); });
  $('decision-dialog').addEventListener('close', function () {
    if (pendingDecision && pendingDecision.opener && document.contains(pendingDecision.opener)) pendingDecision.opener.focus();
    pendingDecision = null;
  });
  window.addEventListener('hashchange', route);
  route();
})();
