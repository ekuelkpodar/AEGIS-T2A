/**
 * Usage and cost page (Enterprise M7): the caller's tenant's measured model
 * usage, its cost under the recorded rate cards, how its releases ended in
 * the same period, and cost per verified outcome or why there is none.
 *
 * A client of /api/v1 and nothing more: two reads, and the server decides
 * who the caller is and which tenant they see. Nothing is worked out here:
 * amounts are shown as the server gave them, an unknown cost is shown as
 * unknown and never as zero. All values from the API are written with
 * textContent, never as HTML.
 */
(function () {
  'use strict';

  var TOKEN_KEY = 'aegis.apiToken'; // shared with the other consoles; this tab only
  var $ = function (id) { return document.getElementById(id); };
  var views = ['token', 'cost'];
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
    if (err.code === 'no_tenant' || err.code === 'unknown_principal') return 'You are signed in, but you are not registered as a member of a tenant, so there is no usage of yours to show.';
    if (err.status === 403) return 'This page is for an operator, approver or assessor of a tenant. Your token carries none of those roles.';
    if (err.status === undefined) return 'The server could not be reached.';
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
  function when(iso) { var d = new Date(iso); return isNaN(d) ? String(iso) : d.toLocaleString(); }
  function timeNode(iso) { var t = el('time', when(iso)); t.dateTime = iso; return t; }
  function fact(iconName, text, none) { var s = el('span', null, none ? 'fact none' : 'fact'); s.appendChild(icon(iconName)); s.appendChild(el('span', text)); return s; }

  function show(view) {
    views.forEach(function (v) { $('view-' + v).hidden = v !== view; });
    document.querySelectorAll('.side nav a').forEach(function (a) {
      if (view === 'cost' && a.getAttribute('data-view') === 'cost') a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    var who = subject();
    $('who-label').textContent = who.sub || 'Not signed in';
    $('who-label').title = who.sub ? 'Signed in as ' + who.sub : '';
    $('who-roles').textContent = who.roles.join(', ');
    $('who-avatar').textContent = who.sub ? who.sub.replace(/[^A-Za-z0-9]/g, '').slice(0, 2) || '?' : '?';
    $('sign-out').hidden = !token();
    $('side').classList.remove('open'); $('menu').setAttribute('aria-expanded', 'false');
    document.title = (view === 'token' ? 'Sign in' : 'Usage and cost') + ' | AEGIS-T2A';
  }

  var WHY = {
    no_verified_outcomes: 'No live release ended verified in this period, so there is nothing to divide by.',
    cost_unknown_for_some_usage: 'The cost of some usage in this period is unknown (no price recorded, or a provider reported no token counts), so a total would be too low.',
    no_cost_recorded_in_period: 'No priced model usage is recorded for this period.',
    several_currencies: 'The period spans rate cards in more than one currency, and nothing is converted.'
  };
  var UNKNOWN = {
    no_rate_card_for_day: 'unknown: no rate card was in force that day',
    model_not_on_rate_card: 'unknown: the rate card has no price for this model',
    tokens_not_reported: 'unknown: the provider reported no token counts'
  };
  function count(n) { return Number(n).toLocaleString('en-US'); }
  function cell(row, text, className) { var td = el('td', text, className); row.appendChild(td); return td; }

  function render(report, usage) {
    var p = report.period;
    $('cost-note').textContent = usage.note;
    $('from').value = p.from; $('to').value = p.to;
    $('period-shown').textContent = 'Showing ' + p.from + ' to ' + p.to + ' (' + p.days + ' UTC day' + (p.days === 1 ? '' : 's') + ').';

    var per = report.costPerVerifiedOutcome, reasons = clear($('per-outcome-reasons'));
    if (per.available) {
      $('per-outcome').textContent = per.amount + ' ' + per.currency + ' per verified live release' + (per.exact ? '' : ' (cut to twelve decimals, not rounded)');
      $('per-outcome').className = 'figure';
      reasons.appendChild(el('li', per.totalCost + ' ' + per.currency + ' of priced model usage over ' + count(per.verifiedOutcomes) + ' verified live release' + (per.verifiedOutcomes === 1 ? '' : 's') + '.'));
    } else {
      $('per-outcome').textContent = 'Unavailable';
      $('per-outcome').className = 'figure unavailable';
      per.reasons.forEach(function (r) { reasons.appendChild(el('li', WHY[r] || r)); });
    }
    $('per-outcome-note').textContent = report.note;

    var o = report.outcomes, rows = clear($('outcomes-body'));
    [['Verified (live)', o.verifiedLive, 'yes'], ['Recovered: the previous release was restored (live)', o.recoveredLive, 'no'], ['Failed (live)', o.failedLive, 'no'],
      ['Ended another way: denied, canceled or left for a person (live)', o.otherEndedLive, 'no'], ['Not ended yet (live)', o.notEndedLive, 'no'],
      ['Simulation only, whatever its state', o.simulated, 'no, never']].forEach(function (line) {
      var tr = el('tr'); var th = el('th', line[0]); th.scope = 'row'; tr.appendChild(th);
      cell(tr, count(line[1])); cell(tr, line[2]);
      rows.appendChild(tr);
    });

    var c = report.cost, totals = clear($('totals'));
    c.totals.forEach(function (t) { totals.appendChild(el('li', t.amount + ' ' + t.currency + ' for ' + count(t.rows) + ' priced line' + (t.rows === 1 ? '' : 's') + ' of usage.')); });
    if (c.totals.length === 0) totals.appendChild(el('li', 'No usage in this period could be priced. That is not a cost of zero.'));
    if (c.unknown.rows > 0) totals.appendChild(el('li', 'Unknown, and in no total: ' + count(c.unknown.rows) + ' line' + (c.unknown.rows === 1 ? '' : 's') + ' of usage (' + count(c.unknown.calls) + ' call' + (c.unknown.calls === 1 ? '' : 's') + ', ' + count(c.unknown.inputTokens) + ' tokens in, ' + count(c.unknown.outputTokens) + ' tokens out).'));
    if (c.callsWithUnreportedTokens > 0) totals.appendChild(el('li', count(c.callsWithUnreportedTokens) + ' call' + (c.callsWithUnreportedTokens === 1 ? '' : 's') + ' reported no token counts; their cost is in no total.'));
    $('cards').textContent = c.cards.length
      ? 'Rate card' + (c.cards.length === 1 ? '' : 's') + ' used: ' + c.cards.map(function (k) { return k.cardId + ' version ' + k.version + ' (' + k.currency + ', from ' + k.effectiveFrom + ')'; }).join('; ') + '.'
      : 'No rate card priced anything in this period. The installation\'s operator records rate cards; none ships with AEGIS.';

    var body = clear($('usage-body')), shown = 0;
    usage.rows.forEach(function (r) {
      if (r.day < p.from || r.day > p.to) return;
      shown += 1;
      var tr = el('tr'); var th = el('th', r.day); th.scope = 'row'; tr.appendChild(th);
      var model = cell(tr, null); model.appendChild(el('span', r.model, 'mono')); model.appendChild(el('span', ' ' + r.provider, 'muted'));
      cell(tr, r.purpose);
      cell(tr, count(r.calls) + (r.unreportedCalls ? ' (' + count(r.unreportedCalls) + ' reported no tokens)' : ''));
      cell(tr, count(r.inputTokens)); cell(tr, count(r.outputTokens));
      if (r.cost.status === 'priced') cell(tr, r.cost.amount + ' ' + r.cost.currency);
      else cell(tr, UNKNOWN[r.cost.reason] || 'unknown', 'none');
      body.appendChild(tr);
    });
    $('usage-empty').hidden = shown > 0;

    var inc = clear($('included'));
    report.included.forEach(function (t) { inc.appendChild(el('li', 'Included: ' + t + '.')); });
    report.notIncluded.forEach(function (t) { inc.appendChild(el('li', 'Not included: ' + t + '.')); });
    status('Read ' + when(new Date().toISOString()) + '.');
  }

  var asked = { from: '', to: '' }; // the period last asked for; empty means the server's own thirty days
  var ENDED = { answered: 'Answered', blocked: 'Answered, and the reply was withheld by an output check', no_answer: 'Sent, and no answer came back' };

  /** The single calls of the period shown. Its own read, so that its failure leaves the figures above in place. */
  function loadCalls(period) {
    $('calls-error').hidden = true;
    return api('/tenant/model-calls?from=' + encodeURIComponent(period.from) + '&to=' + encodeURIComponent(period.to)).then(function (page) {
      var rows = clear($('calls-body-rows'));
      page.calls.forEach(function (c) {
        var row = el('tr');
        row.appendChild(el('td')).appendChild(timeNode(c.at));
        cell(row, c.provider + ' / ' + c.model);
        cell(row, c.purpose);
        cell(row, ENDED[c.outcome] || c.outcome);
        cell(row, c.inputTokens === null ? 'not reported' : count(c.inputTokens), c.inputTokens === null ? 'none' : '');
        cell(row, c.outputTokens === null ? 'not reported' : count(c.outputTokens), c.outputTokens === null ? 'none' : '');
        if (c.cost.status === 'priced') cell(row, c.cost.amount + ' ' + c.cost.currency); else cell(row, UNKNOWN[c.cost.reason] || 'unknown', 'none');
        cell(row, c.intentId === null ? 'none recorded' : c.intentId, c.intentId === null ? 'none' : '');
        rows.appendChild(row);
      });
      $('calls-empty').hidden = page.calls.length > 0;
      $('calls-limit').hidden = !page.limits.stoppedAtLimit;
      $('calls-limit').textContent = 'This list stopped at its limit of ' + count(page.limits.maxCalls) + ' calls. There may be earlier calls in the period that are not shown; choose a shorter period to see them.';
      $('calls-shown').textContent = count(page.limits.callsRead) + ' call' + (page.limits.callsRead === 1 ? '' : 's') + ' listed for ' + page.period.from + ' to ' + page.period.to + '.';
      var not = clear($('calls-not-here'));
      page.notHere.forEach(function (t) { not.appendChild(el('li', 'Not in this list: ' + t + '.')); });
      $('calls-body').hidden = false;
    }, function (err) {
      clear($('calls-body-rows')); $('calls-body').hidden = true; // nothing from an earlier read stays
      $('calls-error').textContent = 'The single calls could not be read, so none are shown. ' + explain(err);
      $('calls-error').hidden = false;
    });
  }

  function load() {
    var q = [];
    if (asked.from) q.push('from=' + encodeURIComponent(asked.from));
    if (asked.to) q.push('to=' + encodeURIComponent(asked.to));
    status('Loading\u2026');
    return Promise.all([api('/operations/outcomes/cost' + (q.length ? '?' + q.join('&') : '')), api('/tenant/model-usage/cost')]).then(function (answers) {
      show('cost');
      $('cost-error').hidden = true; $('period-error').hidden = true; $('cost-body').hidden = false;
      render(answers[0], answers[1]);
      return loadCalls(answers[0].period);
    }, function (err) {
      show('cost');
      status('');
      if (err.status === 400) { // the period was refused; what is on the page stays, marked as not what was asked for
        $('period-error').textContent = err.message + ' The figures below are for the period shown, not the one you asked for.'; $('period-error').hidden = false;
        if ($('cost-body').hidden) { asked = { from: '', to: '' }; return load().then(function () { $('period-error').hidden = false; }); }
        return undefined;
      }
      $('cost-body').hidden = true;
      $('cost-error').textContent = explain(err); $('cost-error').hidden = false;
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
  $('period-form').addEventListener('submit', function (e) {
    e.preventDefault();
    asked = { from: $('from').value, to: $('to').value };
    route();
  });
  route();
})();
