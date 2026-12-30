/**
 * Compliance evidence page (Enterprise M5): what the caller's tenant's
 * ledger records for each mapped policy rule.
 *
 * A client of /api/v1 and nothing more: the server decides who the caller
 * is and which tenant they see. Coverage, test and recorded decisions are
 * shown as separate columns and never combined into one mark; nothing here
 * says a control is met. All values from the API are written with
 * textContent, never as HTML.
 */
(function () {
  'use strict';

  var TOKEN_KEY = 'aegis.apiToken'; // shared with the other consoles; this tab only
  var $ = function (id) { return document.getElementById(id); };
  var views = ['token', 'evidence'];
  var data = null; // the last answer of GET /tenant/compliance/evidence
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
    if (err.code === 'no_tenant' || err.code === 'unknown_principal') return 'You are signed in, but you are not registered as a member of a tenant, so there is no ledger of yours to show.';
    if (err.status === 403) return 'This page is for an assessor or administrator of a tenant. Your token does not carry either role.';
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
      if (view === 'evidence' && a.getAttribute('data-view') === 'evidence') a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    var who = subject();
    $('who-label').textContent = who.sub || 'Not signed in';
    $('who-label').title = who.sub ? 'Signed in as ' + who.sub : '';
    $('who-roles').textContent = who.roles.join(', ');
    $('who-avatar').textContent = who.sub ? who.sub.replace(/[^A-Za-z0-9]/g, '').slice(0, 2) || '?' : '?';
    $('sign-out').hidden = !token();
    $('side').classList.remove('open'); $('menu').setAttribute('aria-expanded', 'false');
    document.title = (view === 'token' ? 'Sign in' : 'Evidence') + ' | AEGIS-T2A';
  }

  // ---- What is shown --------------------------------------------------------
  function outcomes(evidence) {
    return Object.keys(evidence.byOutcome).sort().map(function (k) { return k + ' ' + evidence.byOutcome[k]; }).join(', ');
  }

  /** The rows left after the framework, search and "only recorded" choices. */
  function shownFrameworks() {
    var chosen = $('framework').value, words = $('search').value.trim().toLowerCase(), onlyRecorded = $('only-recorded').checked;
    return data.frameworks.filter(function (fw) { return !chosen || fw.id === chosen; }).map(function (fw) {
      var rows = [];
      fw.controls.forEach(function (control) {
        control.mappings.forEach(function (m) {
          if (onlyRecorded && m.evidence.events === 0) return;
          if (words && (control.id + ' ' + control.title + ' ' + m.policy_id + ' ' + m.rule_id).toLowerCase().indexOf(words) === -1) return;
          rows.push({ control: control, mapping: m });
        });
      });
      return { framework: fw, rows: rows };
    });
  }

  function tile(dl, label, value, iconName) {
    var div = el('div'); if (!value) div.className = 'zero';
    var mark = el('span', null, 'tile-icon'); mark.appendChild(icon(iconName));
    div.appendChild(mark); div.appendChild(el('dd', value)); div.appendChild(el('dt', label));
    dl.appendChild(div);
  }

  function renderTotals(shown) {
    var rules = {}, tested = 0, recorded = 0, decisions = 0;
    shown.forEach(function (s) { s.rows.forEach(function (r) { rules[r.mapping.policy_id + ' / ' + r.mapping.rule_id] = r.mapping; }); });
    Object.keys(rules).forEach(function (k) {
      if (rules[k].tested) tested += 1;
      if (rules[k].evidence.events > 0) { recorded += 1; decisions += rules[k].evidence.events; }
    });
    var dl = clear($('totals'));
    tile(dl, 'Mapped rules shown', Object.keys(rules).length, 'fa-diagram-project');
    tile(dl, 'Named in a test', tested, 'fa-vial');
    tile(dl, 'With decisions in your ledger', recorded, 'fa-book');
    tile(dl, 'Decisions recorded under them', decisions, 'fa-list-ol');
  }

  function renderFramework(s) {
    var fw = s.framework, section = el('section', null, 'framework');
    var heading = el('h2'); heading.id = 'fw-' + fw.id;
    heading.appendChild(icon('fa-book-open')); heading.appendChild(el('span', fw.name + ' ' + fw.version));
    section.setAttribute('aria-labelledby', heading.id);
    section.appendChild(heading);
    var source = fw.source || {};
    section.appendChild(el('p', 'Source: ' + [source.title, source.published ? 'published ' + source.published : '', source.retrieved ? 'retrieved ' + source.retrieved : '']
      .filter(Boolean).join(', '), 'source'));
    // A source that could not be checked against the publisher's own document keeps its label wherever it is shown.
    if (source.notes && /pending verification/i.test(source.notes)) {
      var pending = el('p', null, 'callout warn pending');
      pending.appendChild(el('strong', 'Source pending verification. '));
      pending.appendChild(el('span', source.notes));
      section.appendChild(pending);
    }
    var wrap = el('div', null, 'table-wrap'), table = el('table'), head = el('tr'), body = el('tbody');
    table.appendChild(el('caption', 'Mapped rules for ' + fw.name + ' ' + fw.version, 'sr-only'));
    ['Control', 'Policy rule', 'Coverage', 'Test', 'In your ledger', 'Latest decision'].forEach(function (h) { var th = el('th', h); th.scope = 'col'; head.appendChild(th); });
    var thead = el('thead'); thead.appendChild(head); table.appendChild(thead);
    s.rows.forEach(function (r) {
      var tr = el('tr'), m = r.mapping, c;
      c = el('td'); c.appendChild(el('span', r.control.id, 'control-id')); c.appendChild(el('span', r.control.title, 'sub')); tr.appendChild(c);
      c = el('td'); c.appendChild(el('span', m.rule_id, 'rule')); c.appendChild(el('span', m.policy_id, 'sub')); tr.appendChild(c);
      c = el('td'); c.appendChild(el('span', m.coverage, 'coverage')); tr.appendChild(c);
      c = el('td'); c.appendChild(m.tested ? fact('fa-vial', 'Named in a test') : fact('fa-minus', 'No test names it', true)); tr.appendChild(c);
      c = el('td');
      if (m.evidence.events > 0) { c.appendChild(el('span', m.evidence.events, 'count-n')); c.appendChild(el('span', outcomes(m.evidence), 'by-outcome')); }
      else c.appendChild(fact('fa-minus', 'None recorded', true));
      tr.appendChild(c);
      c = el('td'); if (m.evidence.latestAt) c.appendChild(timeNode(m.evidence.latestAt)); else c.appendChild(el('span', '\u2014', 'fact none')); tr.appendChild(c);
      body.appendChild(tr);
    });
    table.appendChild(body); wrap.appendChild(table); section.appendChild(wrap);
    return section;
  }

  function render() {
    if (!data) return;
    var shown = shownFrameworks(), list = clear($('frameworks')), rows = 0;
    shown.forEach(function (s) { rows += s.rows.length; if (s.rows.length > 0) list.appendChild(renderFramework(s)); });
    renderTotals(shown);
    // A framework in the catalog that no rule is mapped to is said so, with its source label, and not left out silently.
    var none = clear($('no-mappings')), chosen = $('framework').value;
    data.frameworks.forEach(function (fw) {
      if (fw.controls.length > 0 || (chosen && fw.id !== chosen)) return;
      none.appendChild(el('p', 'No policy rule is mapped to a control of ' + fw.name + ' ' + fw.version + '.', 'note'));
      if (fw.source && fw.source.notes && /pending verification/i.test(fw.source.notes)) {
        var pending = el('p', null, 'callout warn pending');
        pending.appendChild(el('strong', 'Source pending verification. ')); pending.appendChild(el('span', fw.source.notes));
        none.appendChild(pending);
      }
    });
    none.hidden = !none.firstChild;
    $('evidence-empty').hidden = rows > 0;
    $('evidence-empty-text').textContent = $('only-recorded').checked && !$('search').value.trim()
      ? 'Your tenant\u2019s ledger records no decision under a mapped rule yet. That is not a failing: no governed action has reached these rules.'
      : 'No mapped rule matches.';
    status(rows + ' mapped rule' + (rows === 1 ? '' : 's') + ' shown for tenant ' + data.tenantId + '.');
  }

  function renderOnce() {
    $('evidence-note').textContent = data.note;
    var select = clear($('framework')), all = el('option', 'All frameworks'); all.value = ''; select.appendChild(all);
    data.frameworks.forEach(function (fw) { var o = el('option', fw.name + ' ' + fw.version); o.value = fw.id; select.appendChild(o); });
    var body = clear($('unmapped-body'));
    data.unmappedDecisions.forEach(function (d) {
      var tr = el('tr'), c;
      tr.appendChild(el('td', d.policy_id, 'rule')); tr.appendChild(el('td', d.rule_id, 'rule'));
      c = el('td'); c.appendChild(el('span', d.events, 'count-n')); c.appendChild(el('span', outcomes(d), 'by-outcome')); tr.appendChild(c);
      c = el('td'); if (d.latestAt) c.appendChild(timeNode(d.latestAt)); tr.appendChild(c);
      body.appendChild(tr);
    });
    $('unmapped').hidden = data.unmappedDecisions.length === 0;
    $('unreadable').hidden = !data.unreadableDecisions;
    $('unreadable').textContent = data.unreadableDecisions
      ? data.unreadableDecisions + ' event' + (data.unreadableDecisions === 1 ? ' carries' : 's carry') + ' decision text that could not be read, and ' + (data.unreadableDecisions === 1 ? 'is' : 'are') + ' counted under no rule.'
      : '';
  }

  function load() {
    show('evidence');
    $('evidence-error').hidden = true;
    return api('/tenant/compliance/evidence').then(function (json) {
      data = json;
      $('evidence-body').hidden = false;
      renderOnce(); render();
    }, function (err) {
      data = null;
      $('evidence-body').hidden = true;
      $('evidence-error').textContent = explain(err); $('evidence-error').hidden = false;
      status('');
      if (err.status === 401) {
        try { window.sessionStorage.removeItem(TOKEN_KEY); } catch (e) { /* nothing stored */ }
        show('token'); status(explain(err), true); $('token-input').focus();
      }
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
  $('framework').addEventListener('change', render);
  $('only-recorded').addEventListener('change', render);
  $('search').addEventListener('input', render);
  route();
})();
