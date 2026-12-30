/**
 * Compliance gaps page (Enterprise M8): for each framework in the catalog,
 * the controls no AEGIS policy rule is mapped to.
 *
 * A client of /api/v1 and nothing more: two reads of the catalog and no
 * write. The gap report, the counts and the coverage words are the server's;
 * this page adds up nothing and claims nothing: a mapped control is not a met
 * control. Each catalog's source and its pending-verification label are shown
 * as the catalog states them. All values from the API are written with
 * textContent, never as HTML.
 */
(function () {
  'use strict';

  var TOKEN_KEY = 'aegis.apiToken'; // shared with the other consoles; this tab only
  var $ = function (id) { return document.getElementById(id); };
  var views = ['token', 'gaps'];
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
    if (err.code === 'unknown_principal') return 'You are signed in, but the registry of this server does not know you, so the catalog is not shown to you.';
    if (err.status === 403) return 'This page is for an assessor. Your token does not carry that role, or the tenant has not given it to you.';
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
      if (view === 'gaps' && a.getAttribute('data-view') === 'gaps') a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    var who = subject();
    $('who-label').textContent = who.sub || 'Not signed in';
    $('who-label').title = who.sub ? 'Signed in as ' + who.sub : '';
    $('who-roles').textContent = who.roles.join(', ');
    $('who-avatar').textContent = who.sub ? who.sub.replace(/[^A-Za-z0-9]/g, '').slice(0, 2) || '?' : '?';
    $('sign-out').hidden = !token();
    $('side').classList.remove('open'); $('menu').setAttribute('aria-expanded', 'false');
    document.title = (view === 'token' ? 'Sign in' : 'Compliance gaps') + ' | AEGIS-T2A';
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

  // What the catalog's coverage words mean, as the catalog defines them. An unknown word is shown as it came.
  var COVERAGE = {
    implements: 'Implements: a rule enforces the control for actions that pass through AEGIS',
    partial: 'Partial: a rule enforces part of the control',
    supports: 'Supports: a rule produces something the control needs, and enforces none of it'
  };
  var SHORT = { implements: 'Implements', partial: 'Partial', supports: 'Supports' };
  var PENDING = /^PENDING VERIFICATION/; // the label the catalog puts first in a source's notes

  function figure(list, term, value) { var d = el('div'); d.appendChild(el('dt', term)); d.appendChild(el('dd', String(value))); list.appendChild(d); }
  function controlRow(c, families, last) {
    var tr = el('tr'), th = el('th', c.id, 'mono'); th.scope = 'row'; tr.appendChild(th);
    tr.appendChild(el('td', c.title));
    if (families) tr.appendChild(el('td', c.family || 'none stated', c.family ? '' : 'none'));
    if (last) tr.appendChild(last);
    return tr;
  }
  function table(caption, headings) {
    var wrap = el('div', null, 'table-wrap'), t = el('table'), head = el('tr');
    t.appendChild(el('caption', caption, 'sr-only'));
    headings.forEach(function (h) { var th = el('th', h); th.scope = 'col'; head.appendChild(th); });
    t.appendChild(el('thead')).appendChild(head);
    var body = el('tbody'); t.appendChild(body); wrap.appendChild(t);
    return { wrap: wrap, body: body };
  }

  var latest = null;
  function render() {
    var list = clear($('gaps-list')), want = $('framework').value;
    latest.gaps.frameworks.forEach(function (f) {
      if (want && f.framework !== want) return;
      var about = latest.sources[f.framework] || null, src = about ? about.source : null;
      var card = el('article', null, 'framework');
      var head = el('header');
      head.appendChild(el('h2', f.name + ', ' + f.version));
      head.appendChild(el('span', f.framework, 'mono note'));
      if (src && src.notes && PENDING.test(src.notes)) {
        var badge = el('span', null, 'badge wait'); badge.appendChild(icon('fa-hourglass-half')); badge.appendChild(el('span', 'Source pending verification'));
        head.appendChild(badge);
      }
      card.appendChild(head);
      if (about) {
        card.appendChild(el('p', 'Published by ' + about.publisher + '. Source: ' + src.title + ', published ' + src.published + (src.retrieved ? ', retrieved ' + src.retrieved : '') + '.', 'note'));
        card.appendChild(el('p', src.url, 'note mono'));
        if (src.notes) { var notes = el('details'); notes.appendChild(el('summary', 'How this catalog was built from its source')); notes.appendChild(el('p', src.notes)); card.appendChild(notes); }
      } else card.appendChild(el('p', 'The source of this catalog could not be read, so it is not shown.', 'note'));

      var figures = el('dl', null, 'figures');
      figure(figures, 'Controls counted', f.leafControls);
      figure(figures, 'With no rule mapped', f.gaps.length);
      Object.keys(f.byCoverage).forEach(function (k) { figure(figures, SHORT[k] || k, f.byCoverage[k]); });
      card.appendChild(figures);
      card.appendChild(el('p', 'Counted are the controls with no sub-controls of their own. Each mapped control is counted once, under the strongest coverage any rule gives it.', 'note'));

      // The family column is shown only for a framework that groups its controls into families.
      var families = f.gaps.concat(f.covered.map(function (x) { return x.control; })).some(function (c) { return !!c.family; });
      var none = el('details'); none.open = f.gaps.length > 0 && f.gaps.length <= 12;
      none.appendChild(el('summary', f.gaps.length + (f.gaps.length === 1 ? ' control with no rule mapped' : ' controls with no rule mapped')));
      if (f.gaps.length === 0) none.appendChild(el('p', 'Every counted control has at least one rule mapped to it. That is not a statement that any control is met.', 'note'));
      else {
        var g = table('Controls of ' + f.name + ' with no rule mapped', families ? ['Control', 'Text', 'Family'] : ['Control', 'Text']);
        f.gaps.forEach(function (c) { g.body.appendChild(controlRow(c, families)); });
        none.appendChild(g.wrap);
      }
      card.appendChild(none);

      var some = el('details');
      some.appendChild(el('summary', f.covered.length + (f.covered.length === 1 ? ' control with a rule mapped' : ' controls with a rule mapped')));
      if (f.covered.length > 0) {
        var m = table('Controls of ' + f.name + ' with a rule mapped', families ? ['Control', 'Text', 'Family', 'Coverage and rules'] : ['Control', 'Text', 'Coverage and rules']);
        f.covered.forEach(function (x) {
          var td = el('td');
          td.appendChild(el('div', COVERAGE[x.coverage] || ('Reported by the server as: ' + x.coverage)));
          td.appendChild(el('div', x.rules.join(', '), 'note mono'));
          m.body.appendChild(controlRow(x.control, families, td));
        });
        some.appendChild(m.wrap);
      }
      card.appendChild(some);
      list.appendChild(card);
    });
  }

  function load() {
    status('');
    // Two reads of the same catalog: the gap report, and each framework's publisher and source.
    return Promise.all([api('/compliance/gaps'), api('/compliance/controls')]).then(function (answers) {
      var sources = {};
      answers[1].frameworks.forEach(function (f) { sources[f.id] = { publisher: f.publisher, source: f.source }; });
      latest = { gaps: answers[0], sources: sources };
      show('gaps');
      $('gaps-error').hidden = true; $('gaps-body').hidden = false;
      $('gaps-note').textContent = answers[0].note;
      var select = $('framework'), chosen = select.value;
      while (select.options.length > 1) select.remove(1);
      answers[0].frameworks.forEach(function (f) { var o = el('option', f.name + ', ' + f.version); o.value = f.framework; select.appendChild(o); });
      select.value = chosen; if (select.value !== chosen) select.value = '';
      var rules = clear($('unmapped-list'));
      answers[0].unmappedRules.forEach(function (r) { var li = el('li'); li.appendChild(el('div', r.rule, 'mono')); li.appendChild(el('div', r.reason, 'note')); rules.appendChild(li); });
      $('unmapped-empty').hidden = answers[0].unmappedRules.length > 0;
      $('gaps-read-at').textContent = 'Read ' + new Date().toLocaleString() + '. The catalog changes only when the server is updated.';
      render();
    }, function (err) {
      latest = null;
      show('gaps');
      status('');
      clear($('gaps-list')); clear($('unmapped-list'));
      $('gaps-body').hidden = true;
      $('gaps-error').textContent = explain(err); $('gaps-error').hidden = false;
      if (err.status === 401) {
        try { window.sessionStorage.removeItem(TOKEN_KEY); } catch (e) { /* nothing stored */ }
        show('token'); status(explain(err), true); $('token-input').focus();
      }
      return undefined;
    });
  }
  $('framework').addEventListener('change', function () { if (latest) render(); });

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
