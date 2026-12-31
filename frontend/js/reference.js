/**
 * API reference page (Enterprise M8): the routes of this running server, as
 * the server's own generated document states them.
 *
 * A client of /api/v1 and nothing more: one read. No route, role or schema
 * is written in this file; a route the document does not describe is shown
 * as not described. All values from the API are written with textContent,
 * never as HTML.
 */
(function () {
  'use strict';

  var TOKEN_KEY = 'aegis.apiToken'; // shared with the other consoles; this tab only
  var $ = function (id) { return document.getElementById(id); };
  var views = ['token', 'reference'];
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
    if (err.code === 'unknown_principal') return 'You are signed in, but you are not registered on this server, so the reference is not shown to you.';
    if (err.status === 403) return 'The reference is shown to anyone with a role on this server. Your token carries none.';
    if (err.status === undefined) return 'The server could not be reached, so there is no reference to show. Nothing shown here is from an earlier visit.';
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
      if (view === 'reference' && a.getAttribute('data-view') === 'reference') a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    var who = subject();
    $('who-label').textContent = who.sub || 'Not signed in';
    $('who-label').title = who.sub ? 'Signed in as ' + who.sub : '';
    $('who-roles').textContent = who.roles.join(', ');
    $('who-avatar').textContent = who.sub ? who.sub.replace(/[^A-Za-z0-9]/g, '').slice(0, 2) || '?' : '?';
    $('sign-out').hidden = !token();
    $('side').classList.remove('open'); $('menu').setAttribute('aria-expanded', 'false');
    document.title = (view === 'token' ? 'Sign in' : 'API reference') + ' | AEGIS-T2A';
  }

  var ROLE_NAMES = { operator: 'operator', approver: 'approver', assessor: 'assessor', policy_author: 'policy author', admin: 'administrator' };
  var AREAS = {
    operations: 'Governed releases', approvals: 'Approvals', delegations: 'Delegation', tenant: 'Your tenant', intents: 'Intents', plans: 'Plans',
    workflows: 'Workflows', audit: 'Audit', compliance: 'Compliance', evidence: 'Evidence', health: 'Health', metrics: 'Metrics',
    build: 'Build', builds: 'Builds', channels: 'Channels', cloud: 'Cloud', 'feature-flags': 'Feature flags', integrations: 'Integrations',
    policy: 'Policy', registry: 'Registry', settings: 'Settings', simulations: 'Simulations', 'openapi.json': 'This reference'
  };
  var operations = []; // what the server sent, flattened; nothing here is written by hand

  /** The document as a flat list, in the order the server gave it. */
  function flatten(doc) {
    var list = [];
    Object.keys(doc.paths || {}).forEach(function (path) {
      Object.keys(doc.paths[path]).forEach(function (method) {
        var op = doc.paths[path][method] || {};
        var media = op.requestBody && op.requestBody.content && op.requestBody.content['application/json'];
        // The answer when it succeeds: the first 2xx response the document describes with a schema.
        var okStatus = Object.keys(op.responses || {}).filter(function (status) { return status.charAt(0) === '2' && op.responses[status].content; }).sort()[0];
        var okContent = okStatus ? op.responses[okStatus].content : null;
        // JSON when the answer is JSON; otherwise the one media type the document names, shown as text.
        var okType = okContent ? (okContent['application/json'] ? 'application/json' : Object.keys(okContent)[0]) : null;
        var ok = okType && okContent[okType];
        list.push({
          verb: method.toUpperCase(), path: path, area: (op.tags && op.tags[0]) || 'other',
          needsToken: Array.isArray(op.security) && op.security.length > 0,
          roles: Array.isArray(op['x-required-roles']) ? op['x-required-roles'] : null,
          body: media && media.schema ? media.schema : null,
          example: media && media.example !== undefined ? media.example : undefined,
          query: (op.parameters || []).filter(function (p) { return p['in'] === 'query'; }),
          nothing: op['x-request'] === 'none',
          refuses: Array.isArray(op['x-refuses']) ? op['x-refuses'] : [],
          answer: ok && ok.schema ? ok.schema : null,
          answerType: okType
        });
      });
    });
    return list;
  }

  function mayCall(op, role) {
    if (!role) return true;
    if (!op.needsToken) return true;
    if (role === 'admin') return true; // an administrator passes every role guard
    return op.roles === null || op.roles.indexOf(role) !== -1;
  }
  function who(op) {
    if (!op.needsToken) return 'Anyone: no token needed';
    if (op.roles === null) return 'Any signed-in caller';
    var names = op.roles.map(function (r) { return ROLE_NAMES[r] || r; });
    if (names.indexOf('administrator') === -1) names.push('administrator'); // an administrator passes every role guard
    return names.join(', ');
  }
  function described(op) {
    if (op.body && op.query.length) return 'Body and query';
    if (op.body) return 'Body';
    if (op.query.length) return 'Query';
    if (op.nothing) return 'Nothing to send';
    return 'Not described';
  }
  function limits(schema) {
    var parts = [schema.type || 'any'];
    if (Array.isArray(schema['enum'])) parts.push('one of ' + schema['enum'].join(', '));
    if (schema.pattern) parts.push('matching ' + schema.pattern);
    if (schema.minimum !== undefined || schema.maximum !== undefined) parts.push('from ' + (schema.minimum !== undefined ? schema.minimum : 'any') + ' to ' + (schema.maximum !== undefined ? schema.maximum : 'any'));
    if (schema.minLength !== undefined || schema.maxLength !== undefined) parts.push('length ' + (schema.minLength !== undefined ? schema.minLength : 0) + ' to ' + (schema.maxLength !== undefined ? schema.maxLength : 'any'));
    return parts.join(', ');
  }
  function fields(title, names, schemaOf, requiredOf) {
    var box = el('div', null, 'fields');
    box.appendChild(el('h4', title));
    if (!names.length) { box.appendChild(el('p', 'Takes an empty object and nothing else.', 'note')); return box; }
    var list = el('dl');
    names.forEach(function (name) {
      var dt = el('dt'); dt.appendChild(el('code', name)); dt.appendChild(el('span', requiredOf(name) ? ' required' : ' optional', requiredOf(name) ? 'req' : 'opt'));
      list.appendChild(dt); list.appendChild(el('dd', limits(schemaOf(name) || {})));
    });
    box.appendChild(list);
    return box;
  }
  function detail(op) {
    var d = el('details');
    d.appendChild(el('summary', described(op) + (op.example !== undefined ? ', with an example' : '')));
    if (op.query.length) d.appendChild(fields('Query', op.query.map(function (p) { return p.name; }),
      function (n) { return op.query.filter(function (p) { return p.name === n; })[0].schema; },
      function (n) { return !!op.query.filter(function (p) { return p.name === n; })[0].required; }));
    if (op.body) {
      var props = op.body.properties || {}, required = op.body.required || [];
      d.appendChild(fields('Body' + (op.body.additionalProperties === false ? ' (no other field is taken)' : ''), Object.keys(props),
        function (n) { return props[n]; }, function (n) { return required.indexOf(n) !== -1; }));
    }
    if (op.example !== undefined) {
      d.appendChild(el('h4', 'Example request (synthetic values)'));
      d.appendChild(el('pre', JSON.stringify(op.example, null, 2), 'example'));
    }
    return d;
  }

  function draw() {
    var role = $('filter-role').value, text = $('filter-text').value.trim().toLowerCase(), only = $('filter-described').checked;
    var shown = operations.filter(function (op) {
      return mayCall(op, role) && (!text || op.path.toLowerCase().indexOf(text) !== -1) && (!only || described(op) !== 'Not described');
    });
    var areas = clear($('areas')), order = [], byArea = {};
    shown.forEach(function (op) { if (!byArea[op.area]) { byArea[op.area] = []; order.push(op.area); } byArea[op.area].push(op); });
    order.forEach(function (area, index) {
      var section = el('article', null, 'extra'), id = 'area-' + index;
      section.setAttribute('aria-labelledby', id);
      var h = el('h2', AREAS[area] ? AREAS[area] + ' ' : ''); h.id = id; h.appendChild(el('span', '/' + area, AREAS[area] ? 'muted' : ''));
      section.appendChild(h);
      var wrap = el('div', null, 'table-wrap'), table = el('table'), head = el('tr'), tbody = el('tbody');
      table.appendChild(el('caption', 'Routes under /' + area, 'sr-only'));
      ['Method', 'Path', 'May be called by', 'Request', 'Answer'].forEach(function (t) { var th = el('th', t); th.scope = 'col'; head.appendChild(th); });
      var thead = el('thead'); thead.appendChild(head); table.appendChild(thead);
      byArea[area].forEach(function (op) {
        var row = el('tr');
        row.appendChild(el('td', op.verb, 'method'));
        var path = el('td', null, 'path'); path.appendChild(el('code', op.path)); row.appendChild(path);
        row.appendChild(el('td', who(op)));
        var req = el('td');
        if (described(op) === 'Not described') req.appendChild(el('span', 'Not described', 'none'));
        else if (op.nothing) req.appendChild(el('span', 'Nothing to send: no body and no query' + (op.refuses.length ? '. Refused if sent: ' + op.refuses.join(', ') : ''), 'muted'));
        else req.appendChild(detail(op));
        row.appendChild(req);
        var ans = el('td');
        if (!op.answer) ans.appendChild(el('span', 'Not described', 'none'));
        else if (op.answerType !== 'application/json') ans.appendChild(el('span', 'Described: text (' + op.answerType + '), not JSON', 'muted'));
        else {
          var shown = el('details'), aProps = op.answer.properties || {}, aRequired = op.answer.required || [];
          shown.appendChild(el('summary', 'Described: ' + Object.keys(aProps).length + ' fields'));
          shown.appendChild(fields('Answer when it succeeds' + (op.answer.additionalProperties === false ? ' (no other field is sent)' : ''), Object.keys(aProps),
            function (n) { return aProps[n]; }, function (n) { return aRequired.indexOf(n) !== -1; }));
          ans.appendChild(shown);
        }
        row.appendChild(ans);
        tbody.appendChild(row);
      });
      table.appendChild(tbody); wrap.appendChild(table); section.appendChild(wrap);
      areas.appendChild(section);
    });
    $('reference-empty').hidden = shown.length > 0;
    $('shown').textContent = 'Showing ' + shown.length + ' of ' + operations.length + ' routes';
  }

  // What a 400, a 401 and a 403 answer, where the document describes them. Each is shown once: the body the
  // most routes show, how many routes show it, and in words when some routes show another.
  var REFUSALS = { '400': 'The request does not fit', '401': 'No token, or one that was not accepted', '403': 'Not allowed' };
  function refusals(doc) {
    var box = clear($('refusals')), found = {};
    Object.keys(doc.paths || {}).forEach(function (path) {
      Object.keys(doc.paths[path]).forEach(function (method) {
        Object.keys(REFUSALS).forEach(function (code) {
          var answer = (doc.paths[path][method].responses || {})[code], body = answer && answer.content && answer.content['application/json'];
          if (!body || !body.schema) return;
          var key = JSON.stringify(body.schema), seen = found[code] || (found[code] = { routes: 0, byBody: {} });
          seen.routes += 1;
          (seen.byBody[key] || (seen.byBody[key] = { schema: body.schema, routes: 0 })).routes += 1;
        });
      });
    });
    var codes = Object.keys(found).sort();
    $('refusals-empty').hidden = codes.length > 0;
    codes.forEach(function (code) {
      var bodies = Object.keys(found[code].byBody).map(function (key) { return found[code].byBody[key]; }).sort(function (a, b) { return b.routes - a.routes; });
      var shapes = bodies[0].schema.anyOf || [bodies[0].schema], part = el('details');
      part.appendChild(el('summary', code + ': ' + REFUSALS[code] + '. Described on ' + found[code].routes + ' routes'));
      if (bodies.length > 1) part.appendChild(el('p', (found[code].routes - bodies[0].routes) + ' of those routes show a different body, which is not shown here.', 'note'));
      shapes.forEach(function (shape, index) {
        var props = shape.properties || {}, required = shape.required || [];
        part.appendChild(fields((shapes.length > 1 ? 'Body ' + (index + 1) + ' of ' + shapes.length : 'Body') + (shape.additionalProperties === false ? ' (no other field is sent)' : ' (other fields may be sent)'),
          Object.keys(props), function (n) { return props[n]; }, function (n) { return required.indexOf(n) !== -1; }));
      });
      box.appendChild(part);
    });
  }

  function load() {
    status('Loading\u2026');
    return api('/openapi.json').then(function (doc) {
      show('reference');
      operations = flatten(doc);
      $('reference-error').hidden = true; $('reference-body').hidden = false;
      $('reference-note').textContent = (doc.info && doc.info.description ? doc.info.description : '') + ' Version ' + (doc.info && doc.info.version ? doc.info.version : 'not stated') + '.';
      draw();
      refusals(doc);
      status('');
    }, function (err) {
      show('reference');
      status('');
      operations = []; clear($('areas')); clear($('refusals')); $('shown').textContent = '';
      $('reference-body').hidden = true;
      $('reference-error').textContent = explain(err); $('reference-error').hidden = false;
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
  $('filter-form').addEventListener('submit', function (e) { e.preventDefault(); });
  // The text filter redraws as it is typed, and not again when it loses focus: that would close a route just opened.
  $('filter-text').addEventListener('input', draw);
  $('filter-role').addEventListener('change', draw);
  $('filter-described').addEventListener('change', draw);
  route();
})();
