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

  var STATE = {
    pending_review: ['Waiting for review', 'warn'], approved: ['Approved, not run', 'info'], denied: ['Denied', 'bad'],
    simulated: ['Simulation only', 'info'], running: ['Running', 'info'], uncertain: ['Outcome unknown', 'warn'],
    reconciling: ['Reconciling', 'info'], verifying: ['Verifying', 'info'], verified: ['Verified', 'ok'],
    failed: ['Failed', 'bad'], recovering: ['Restoring previous release', 'warn'], recovered: ['Recovered (previous release restored)', 'warn'],
    manual_review: ['Needs a person', 'bad'], canceled: ['Canceled', 'bad']
  };
  var EVENT = {
    release_requested: 'Release requested', plan_built: 'Plan built', policy_evaluated: 'Policy evaluated',
    simulation_completed: 'Simulation completed (no writes)', review_requested: 'Review requested', request_denied: 'Request denied',
    simulation_only: 'Simulation only', approval_granted: 'Approved', approval_rejected: 'Rejected', approval_refused: 'Decision refused',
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

  function api(method, path, body) {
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
    });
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
  function stateBadge(node, op) {
    var s = STATE[op.state] || [op.state, 'info'];
    node.textContent = s[0];
    node.className = 'state ' + s[1];
    return node;
  }
  function when(iso) { var d = new Date(iso); return isNaN(d) ? String(iso) : d.toLocaleString(); }
  function change(op) { return op.plan.preconditions.currentVersion + ' \u2192 ' + op.plan.artifact.version; }

  function show(view) {
    views.forEach(function (v) { $('view-' + v).hidden = v !== view; });
    document.querySelectorAll('nav a').forEach(function (a) {
      if (a.getAttribute('data-view') === view) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    var who = subject();
    $('who-label').textContent = who.sub ? 'Signed in as ' + who.sub + (who.roles.length ? ' (' + who.roles.join(', ') + ')' : '') : 'Not signed in';
    $('sign-out').hidden = !token();
  }

  // ---- Operations list ------------------------------------------------------
  function liveCount(outcomes, state) {
    return outcomes.byState.filter(function (r) { return r.mode === 'live' && r.state === state; })
      .reduce(function (n, r) { return n + r.count; }, 0);
  }

  function loadOperations() {
    show('operations');
    status('Loading operations\u2026');
    var filter = $('state-filter').value;
    return Promise.all([
      api('GET', '/operations' + (filter ? '?state=' + encodeURIComponent(filter) : '')),
      api('GET', '/operations/outcomes')
    ]).then(function (results) {
      var ops = results[0].operations, o = results[1].outcomes;
      var body = clear($('operations-body'));
      ops.forEach(function (op) {
        var tr = document.createElement('tr');
        var st = el('td'); st.appendChild(stateBadge(el('span'), op));
        if (op.mode === 'simulated') st.appendChild(el('div', 'no writes', 'more'));
        tr.appendChild(st);
        tr.appendChild(el('td', op.plan.target.service + ' / ' + op.plan.target.environment));
        tr.appendChild(el('td', change(op)));
        tr.appendChild(el('td', op.requesterId + ' via ' + op.agentId));
        tr.appendChild(el('td', when(op.updatedAt)));
        var open = el('td'); var a = el('a', 'Open'); a.href = '#operation/' + encodeURIComponent(op.operationId);
        a.setAttribute('aria-label', 'Open release of ' + op.plan.target.service + ' ' + change(op));
        open.appendChild(a); tr.appendChild(open);
        body.appendChild(tr);
      });
      var empty = $('operations-empty');
      empty.hidden = ops.length > 0;
      empty.textContent = filter ? 'No operations in this state.' : 'No operations yet. Request a release with the API or `aegis release request`.';
      var dl = clear($('outcomes'));
      [['Verified', o.verifiedLiveOutcomes], ['Recovered', o.recoveredLiveOutcomes], ['Failed', o.failedLiveOutcomes],
        ['Needs a person', liveCount(o, 'manual_review')], ['Outcome unknown', o.unknownOutcomes], ['Simulations (not counted)', o.simulatedOperations]
      ].forEach(function (row) {
        var box = el('div'); box.appendChild(el('dt', row[0])); box.appendChild(el('dd', row[1] === undefined ? '\u2013' : row[1])); dl.appendChild(box);
      });
      status(ops.length + ' operation' + (ops.length === 1 ? '' : 's') + ' shown.');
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
      empty.hidden = false; empty.textContent = 'Your token does not carry the approver role, so you cannot review plans.';
      status(''); return Promise.resolve();
    }
    status('Loading inbox\u2026');
    return api('GET', '/approvals/inbox').then(function (r) {
      r.reviewable.forEach(function (op) {
        var card = el('div', null, 'card');
        card.appendChild(el('h2', op.plan.target.service + ' / ' + op.plan.target.environment + ': ' + change(op)));
        var dl = el('dl');
        pair(dl, 'Requested by', op.requesterId + ' via agent ' + op.agentId);
        pair(dl, 'Why review', op.simulation.reviewRequired.reason);
        pair(dl, 'If unhealthy', op.plan.recovery.authorized ? 'Restore ' + op.plan.recovery.restoreArtifact.version : 'No automatic restore');
        pair(dl, 'Not known', op.simulation.unknowns.join('; '));
        pair(dl, 'Plan expires', when(op.plan.expiresAt));
        pair(dl, 'Plan digest', op.planDigest);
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
      empty.textContent = 'Nothing is waiting for your review.';
      $('inbox-count').hidden = r.reviewable.length === 0; $('inbox-count').textContent = r.reviewable.length;
      status(r.reviewable.length + ' plan' + (r.reviewable.length === 1 ? '' : 's') + ' waiting for your decision.');
    }).catch(function (err) { status(explain(err), true); if (err.status === 401) askToken(); });
  }

  function decisionButton(op, decision) {
    var b = el('button', decision === 'approved' ? 'Approve\u2026' : 'Reject\u2026', decision === 'approved' ? '' : 'danger');
    b.type = 'button';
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
  function loadDetail(id) {
    show('detail');
    status('Loading release\u2026');
    return Promise.all([
      api('GET', '/operations/' + encodeURIComponent(id)),
      api('GET', '/operations/' + encodeURIComponent(id) + '/evidence')
    ]).then(function (results) {
      var op = results[0].operation, ev = results[1].evidence;
      current = { op: op, evidence: ev };
      $('detail-title').textContent = op.plan.target.service + ' / ' + op.plan.target.environment + ': ' + change(op);
      stateBadge($('detail-state'), op);
      var reason = $('detail-reason');
      reason.hidden = !op.reasonDetail; reason.textContent = op.reasonDetail || '';
      var note = $('detail-fixture');
      note.hidden = false;
      note.textContent = (op.mode === 'simulated' ? 'Simulation: nothing was sent to the provider. ' : '')
        + 'Connector maturity: ' + String(ev.summary.connectorMaturity).replace(/_/g, ' ') + '. ' + ev.limitations[0];

      var diff = clear($('detail-diff'));
      op.diff.forEach(function (line) { diff.appendChild(el('li', line, /^Change /.test(line) ? 'change' : '')); });
      var plan = clear($('detail-plan'));
      pair(plan, 'Plan digest', op.planDigest);
      pair(plan, 'Operation', op.operationId);
      pair(plan, 'Expires', when(op.plan.expiresAt));
      pair(plan, 'Risk factors', op.plan.riskFactors.join('; '));

      var sim = clear($('detail-sim'));
      pair(sim, 'Provider writes', op.simulation.providerWrites);
      pair(sim, 'Observed', op.simulation.observed.version + ', ' + op.simulation.observed.health + ', revision ' + op.simulation.observed.revision);
      pair(sim, 'Restore', (op.simulation.recoveryFeasibility.feasible ? 'Possible. ' : 'Not possible. ') + op.simulation.recoveryFeasibility.reason);
      pair(sim, 'Review', op.simulation.reviewRequired.reason);
      var unknowns = clear($('detail-unknowns'));
      op.simulation.unknowns.forEach(function (u) { unknowns.appendChild(el('li', u)); });
      var deps = clear($('detail-deps'));
      op.simulation.dependencies.forEach(function (d) {
        deps.appendChild(el('li', d.relation + ' ' + d.service + ' (owner ' + d.owner + '): '
          + (d.freshness === 'fresh' ? 'observed ' + d.ageHours + ' h ago' : d.freshness === 'stale' ? 'stale, last observed ' + d.ageHours + ' h ago' : 'never observed')));
      });
      if (op.simulation.dependencies.length === 0) deps.appendChild(el('li', 'None recorded.'));

      var dec = clear($('detail-decision'));
      pair(dec, 'Policy', op.policy.policyId + ', revision ' + op.policy.revision);
      pair(dec, 'Decision', op.policy.outcome + ' by rule ' + op.policy.ruleId);
      pair(dec, 'Reason', op.policy.reason);
      pair(dec, 'Requested by', op.requesterId + ' via agent ' + op.agentId);
      if (op.approval) {
        pair(dec, 'Review', op.approval.decision + ' by ' + op.approval.reviewerId + ' on ' + when(op.approval.decidedAt));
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
      op.nextSteps.forEach(function (n) { next.appendChild(el('li', 'Next: ' + n)); });

      var actions = clear($('detail-actions'));
      var me = subject().sub;
      if (op.state === 'pending_review' && can('approver') && me !== op.requesterId) {
        actions.appendChild(decisionButton(op, 'approved')); actions.appendChild(decisionButton(op, 'rejected'));
      }
      if (op.state === 'approved' && can('operator') && me === op.requesterId) actions.appendChild(actionButton('Run the approved release', 'execute', op));
      if (['uncertain', 'running', 'reconciling', 'verifying', 'recovering'].indexOf(op.state) !== -1 && can('operator')) {
        actions.appendChild(actionButton('Ask the provider what happened', 'reconcile', op));
      }

      var tl = clear($('detail-timeline'));
      ev.timeline.forEach(function (e) {
        var li = el('li');
        li.appendChild(el('span', e.seq, 'seq'));
        var t = el('time', when(e.occurredAt)); t.dateTime = e.occurredAt; li.appendChild(t);
        var body = el('div', null, 'body');
        body.appendChild(el('div', EVENT[e.type] || e.type, 'what'));
        body.appendChild(el('div', 'by ' + e.actor.id + ' (' + e.actor.type + ')', 'by'));
        var detail = e.payload.detail || e.payload.reason || e.payload.reasonCode;
        if (detail) body.appendChild(el('div', String(detail), 'more'));
        li.appendChild(body);
        tl.appendChild(li);
      });
      status('Showing ' + ev.timeline.length + ' timeline records.');
    }).catch(function (err) { status(explain(err), true); if (err.status === 401) askToken(); });
  }

  function actionButton(label, action, op) {
    var b = el('button', label); b.type = 'button';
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
  function askToken() { show('token'); $('token-input').focus(); }

  function route() {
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
    $('token-input').value = '';
    route();
  });
  $('sign-out').addEventListener('click', function () {
    try { window.sessionStorage.removeItem(TOKEN_KEY); } catch (e) { /* nothing stored */ }
    route();
  });
  $('state-filter').addEventListener('change', loadOperations);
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
