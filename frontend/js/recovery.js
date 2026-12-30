/**
 * Recovery queue page (Enterprise M8): the caller's tenant's workflows that
 * are held for a person, and why.
 *
 * A client of /api/v1 and nothing more: one read, and one write that an
 * approver asks for and confirms: what happened to a step whose outcome is
 * not known. The server decides who the caller is, which workflows they see
 * and whether they may record anything. All values from the API are written
 * with textContent, never as HTML.
 */
(function () {
  'use strict';

  var TOKEN_KEY = 'aegis.apiToken'; // shared with the other consoles; this tab only
  var $ = function (id) { return document.getElementById(id); };
  var views = ['token', 'recovery'];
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

  function api(path, body) {
    busy(1);
    var options = { headers: { 'Authorization': 'Bearer ' + token() } };
    if (body !== undefined) { options.method = 'POST'; options.headers['Content-Type'] = 'application/json'; options.body = JSON.stringify(body); }
    return fetch('/api/v1' + path, options).then(function (res) {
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
    if (err.code === 'unknown_principal') return 'You are signed in, but you are not registered as a member of a tenant, so there are no held workflows of yours to show.';
    if (err.status === 403) return 'This page is for an approver of a tenant. Your token does not carry that role.';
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
      if (view === 'recovery' && a.getAttribute('data-view') === 'recovery') a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    var who = subject();
    $('who-label').textContent = who.sub || 'Not signed in';
    $('who-label').title = who.sub ? 'Signed in as ' + who.sub : '';
    $('who-roles').textContent = who.roles.join(', ');
    $('who-avatar').textContent = who.sub ? who.sub.replace(/[^A-Za-z0-9]/g, '').slice(0, 2) || '?' : '?';
    $('sign-out').hidden = !token();
    $('side').classList.remove('open'); $('menu').setAttribute('aria-expanded', 'false');
    document.title = (view === 'token' ? 'Sign in' : 'Recovery queue') + ' | AEGIS-T2A';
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

  function cell(row, text, className) { var td = el('td', text, className); row.appendChild(td); return td; }
  function when(iso) { var d = new Date(iso); return isNaN(d) ? String(iso) : d.toLocaleString(); }

  function render(answer) {
    var rows = clear($('recovery-rows'));
    answer.held.forEach(function (w) {
      var row = el('tr');
      var th = el('th'); th.scope = 'row'; row.appendChild(th);
      th.appendChild(el('div', w.workflowId, 'mono'));
      th.appendChild(el('div', 'Step ' + w.stepId, 'note mono'));
      th.appendChild(el('div', w.attempt === null ? 'Attempt not recorded' : 'Attempt ' + w.attempt, 'note'));
      var why = cell(row, null, 'why');
      why.appendChild(el('strong', w.explicitState === 'uncertain' ? 'Outcome not known' : w.explicitState === 'manual_review' ? 'Needs review' : String(w.explicitState)));
      why.appendChild(el('div', WHY[w.reason] || 'Held for a reason this page has no words for: ' + w.reason + '.'));
      if (ENDS[w.reason]) why.appendChild(el('div', ENDS[w.reason], 'note'));
      if (w.heldSince === null) cell(row, 'not recorded', 'none'); else { var t = el('time', when(w.heldSince)); t.dateTime = w.heldSince; cell(row, null).appendChild(t); }
      cell(row, w.error ? w.error : 'nothing', w.error ? 'recorded' : 'none');
      var act = cell(row, null);
      if (w.reason === 'unknown_outcome') {
        var open = el('button', 'Record outcome', 'quiet'); open.type = 'button';
        open.setAttribute('aria-label', 'Record what happened to step ' + w.stepId + ' of workflow ' + w.workflowId);
        open.addEventListener('click', function () { startResolve(w); });
        act.appendChild(open);
      } else {
        act.appendChild(el('span', 'Nothing from this page', 'none'));
      }
      rows.appendChild(row);
    });
    var n = answer.held.length;
    $('recovery-empty').hidden = n > 0;
    $('recovery-table').hidden = n === 0;
    $('recovery-limit').hidden = n < LIST_LIMIT;
    $('recovery-count').textContent = n === 0 ? '' : n + ' held workflow' + (n === 1 ? '' : 's') + ', newest first.';
  }

  // ---- Recording what happened to one step --------------------------------
  var resolving = null; // the held workflow the form is about
  var sending = false;

  function closeResolve() {
    resolving = null; sending = false;
    $('resolve').hidden = true; $('resolve-form').hidden = false; $('resolve-confirm').hidden = true; $('resolve-error').hidden = true;
    $('resolve-form').reset(); $('resolve-send').disabled = false;
  }
  function startResolve(w) {
    closeResolve();
    resolving = w;
    $('resolve-done').hidden = true;
    $('resolve-what').textContent = 'Workflow ' + w.workflowId + ', step ' + w.stepId + (w.attempt === null ? '' : ', attempt ' + w.attempt) + '.';
    $('resolve').hidden = false;
    $('resolve').focus();
  }
  function refusal(err) {
    if (err.status === 403 && /requester/.test(err.message)) return 'You requested this workflow, so someone else must record what happened. Nothing was recorded.';
    if (err.code === 'not_held') return 'This workflow is no longer held for an unknown outcome, so nothing was recorded. Refresh the list.';
    if (err.code === 'resume_instead') return 'This workflow is held for a missing audit record, not an unknown outcome. Nothing was recorded.';
    if (err.status === 404) return 'This workflow was not found for your tenant. Nothing was recorded.';
    if (err.status === undefined) return 'The server could not be reached, so it is not known whether your answer was recorded. Refresh the list before trying again.';
    return 'Nothing was recorded. ' + explain(err);
  }

  $('resolve-form').addEventListener('submit', function (e) {
    e.preventDefault();
    if (!resolving) return;
    var happened = $('resolve-yes').checked, note = $('resolve-note').value.trim();
    if (note.length < 3) { $('resolve-error').textContent = 'Say how you found out, in at least 3 characters.'; $('resolve-error').hidden = false; return; }
    $('resolve-error').hidden = true;
    $('resolve-summary').textContent = 'You are about to record, as ' + (subject().sub || 'yourself') + ', that step ' + resolving.stepId + ' of workflow ' + resolving.workflowId
      + (happened ? ' happened. The rest of its plan will then run.' : ' did not happen. Its earlier steps will then be undone.') + ' Your note: \u201c' + note + '\u201d';
    $('resolve-form').hidden = true; $('resolve-confirm').hidden = false;
    $('resolve-send').focus();
  });
  $('resolve-back').addEventListener('click', function () { $('resolve-confirm').hidden = true; $('resolve-form').hidden = false; $('resolve-error').hidden = true; });
  $('resolve-cancel').addEventListener('click', closeResolve);
  $('resolve-send').addEventListener('click', function () {
    if (!resolving || sending) return; // sent once
    sending = true; $('resolve-send').disabled = true;
    var w = resolving, happened = $('resolve-yes').checked;
    api('/workflows/' + encodeURIComponent(w.workflowId) + '/resolve-step', { happened: happened, note: $('resolve-note').value.trim() }).then(function (answer) {
      closeResolve();
      var state = answer.workflow && answer.workflow.status ? String(answer.workflow.status).replace(/_/g, ' ') : 'not stated';
      return load().then(function () {
        $('resolve-done').textContent = 'Recorded that step ' + w.stepId + ' of workflow ' + w.workflowId + (happened ? ' happened' : ' did not happen') + '. The workflow is now: ' + state + '.';
        $('resolve-done').hidden = false;
      });
    }, function (err) {
      sending = false;
      $('resolve-error').textContent = refusal(err); $('resolve-error').hidden = false;
      // After an answer from the server nothing was recorded and it may be sent again; with no answer it may have been.
      $('resolve-send').disabled = err.status === undefined;
    });
  });

  function load() {
    status('Loading\u2026');
    return api('/workflows/held').then(function (answer) {
      show('recovery');
      $('recovery-error').hidden = true; $('recovery-body').hidden = false;
      render(answer);
      status('');
    }, function (err) {
      show('recovery');
      status('');
      clear($('recovery-rows')); $('recovery-count').textContent = ''; closeResolve(); $('resolve-done').hidden = true;
      $('recovery-body').hidden = true;
      $('recovery-error').textContent = explain(err); $('recovery-error').hidden = false;
      if (err.status === 401) {
        try { window.sessionStorage.removeItem(TOKEN_KEY); } catch (e) { /* nothing stored */ }
        show('token'); status(explain(err), true); $('token-input').focus();
      }
      return undefined;
    });
  }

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
