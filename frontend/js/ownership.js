/**
 * Ownership and governance page (Enterprise M6): who owns each service and
 * agent in the caller's tenant, who may act through an agent, and which
 * policy revision each service's releases were decided under.
 *
 * A client of /api/v1 and nothing more: two reads, and the server decides
 * who the caller is and which tenant they see. What is not recorded is shown
 * as "not recorded", never as none. All values from the API are written
 * with textContent, never as HTML.
 */
(function () {
  'use strict';

  var TOKEN_KEY = 'aegis.apiToken'; // shared with the other consoles; this tab only
  var $ = function (id) { return document.getElementById(id); };
  var views = ['token', 'ownership'];
  var data = null; // the last answers of the two graph routes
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
    if (err.code === 'no_tenant' || err.code === 'unknown_principal') return 'You are signed in, but you are not registered as a member of a tenant, so there is no registry of yours to show.';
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
      if (view === 'ownership' && a.getAttribute('data-view') === 'ownership') a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    var who = subject();
    $('who-label').textContent = who.sub || 'Not signed in';
    $('who-label').title = who.sub ? 'Signed in as ' + who.sub : '';
    $('who-roles').textContent = who.roles.join(', ');
    $('who-avatar').textContent = who.sub ? who.sub.replace(/[^A-Za-z0-9]/g, '').slice(0, 2) || '?' : '?';
    $('sign-out').hidden = !token();
    $('side').classList.remove('open'); $('menu').setAttribute('aria-expanded', 'false');
    document.title = (view === 'token' ? 'Sign in' : 'Ownership') + ' | AEGIS-T2A';
  }

  // ---- What is shown --------------------------------------------------------
  function cell(row, text, none) { var td = el('td', text, none ? 'none' : ''); row.appendChild(td); return td; }
  function names(list) { return list.length ? list.join(', ') : 'not recorded'; }
  function strip(id) { return id.slice(id.indexOf(':') + 1); }

  function render() {
    var own = data.ownership, gov = data.governance;
    // Services: the union of those the registry records and those a release was read for.
    var services = {};
    function service(node) { if (!services[node.id]) services[node.id] = { node: node, owners: [], accountable: [], policies: [], releases: [] }; return services[node.id]; }
    own.nodes.concat(gov.nodes).forEach(function (n) { if (n.kind === 'service') service(n); });
    own.edges.forEach(function (e) {
      if (e.kind === 'OWNS' && services[e.to]) services[e.to][e.role === 'owner' ? 'owners' : 'accountable'].push(strip(e.from));
    });
    var evidence = {};
    gov.nodes.forEach(function (n) { if (n.kind === 'evidence') evidence[n.id] = n; });
    gov.edges.forEach(function (e) {
      if (e.kind === 'GOVERNED_BY') services[e.from].policies.push(strip(e.to) + ' (' + e.releases + ' release' + (e.releases === 1 ? '' : 's') + ')');
      if (e.kind === 'EVIDENCES') services[e.to].releases.push(evidence[e.from]);
    });
    var body = clear($('services-body')), ids = Object.keys(services).sort();
    ids.forEach(function (id) {
      var s = services[id], row = el('tr');
      var th = el('th'); th.scope = 'row'; th.appendChild(el('strong', s.node.service)); th.appendChild(el('span', ' ' + s.node.environment, 'muted')); row.appendChild(th);
      cell(row, names(s.owners), !s.owners.length);
      cell(row, names(s.accountable), !s.accountable.length);
      cell(row, s.policies.length ? s.policies.join('; ') : 'no release read', !s.policies.length);
      var releases = cell(row, s.releases.length ? null : 'none read', !s.releases.length);
      s.releases.forEach(function (r) {
        var line = el('div', null, r.mode === 'simulated' ? 'release simulated' : 'release');
        line.appendChild(el('span', r.operationId, 'mono'));
        line.appendChild(el('span', ' ' + r.state.replace(/_/g, ' ') + (r.mode === 'simulated' ? ' (simulated: changed nothing)' : ' (live)')));
        releases.appendChild(line);
      });
      body.appendChild(row);
    });
    $('services-empty').hidden = ids.length > 0;
    $('releases-limit').textContent = gov.limits.stoppedAtLimit
      ? 'Only the newest ' + gov.limits.maxReleases + ' releases were read; older ones are not shown.'
      : gov.limits.releasesRead + ' release(s) read.';

    var agents = clear($('agents-body')), count = 0;
    own.nodes.forEach(function (n) {
      if (n.kind !== 'agent') return;
      count += 1;
      var owners = [], delegators = [];
      own.edges.forEach(function (e) {
        if (e.to !== n.id) return;
        if (e.kind === 'OWNS') owners.push(strip(e.from)); else delegators.push(strip(e.from));
      });
      var row = el('tr');
      var th = el('th', n.principalId, 'mono'); th.scope = 'row'; row.appendChild(th);
      cell(row, n.status, n.status !== 'active');
      cell(row, names(owners), !owners.length);
      cell(row, delegators.length ? delegators.join(', ') : 'nobody recorded', !delegators.length);
      agents.appendChild(row);
    });
    $('agents-empty').hidden = count > 0;

    var WINDOW = { in_window: 'inside its window', not_yet: 'not begun: not followed', ended: 'ended: not followed', no_window: 'no window given' };
    var observed = clear($('observations-body'));
    data.observations.observations.forEach(function (o) {
      var row = el('tr');
      var th = el('th'); th.scope = 'row'; th.appendChild(el('strong', o.from)); th.appendChild(el('span', ' ' + o.relation + ' ', 'muted')); th.appendChild(el('strong', o.to)); th.appendChild(el('span', ' ' + o.environment, 'muted')); row.appendChild(th);
      var source = cell(row, null); source.appendChild(el('div', o.source)); source.appendChild(el('div', o.externalId, 'mono release'));
      cell(row, when(o.observedAt));
      cell(row, WINDOW[o.validity] || o.validity, o.validity === 'not_yet' || o.validity === 'ended');
      cell(row, o.confidence ? '\u201c' + o.confidence + '\u201d' : 'nothing stated', !o.confidence);
      observed.appendChild(row);
    });
    $('observations-empty').hidden = data.observations.observations.length > 0;

    var flows = data.workflows, tools = {}, flowRows = clear($('workflows-body')), flowCount = 0;
    flows.nodes.forEach(function (n) { if (n.kind === 'tool') tools[n.id] = n; });
    flows.nodes.forEach(function (n) {
      if (n.kind !== 'workflow') return;
      flowCount += 1;
      var row = el('tr');
      var th = el('th', n.workflowId, 'mono'); th.scope = 'row'; row.appendChild(th);
      cell(row, n.status.replace(/_/g, ' '));
      cell(row, when(n.updatedAt));
      var used = flows.edges.filter(function (e) { return e.from === n.id; });
      var td = cell(row, used.length ? null : 'none could be read', !used.length);
      used.forEach(function (e) {
        var t = tools[e.to], parts = [];
        if (e.steps.write) parts.push(e.steps.write + ' write' + (e.steps.write === 1 ? '' : 's'));
        if (e.steps.read) parts.push(e.steps.read + ' read' + (e.steps.read === 1 ? '' : 's'));
        if (e.steps.unknown) parts.push(e.steps.unknown + ' of unknown effect');
        if (e.undoSteps) parts.push(e.undoSteps + ' undo');
        var line = el('div', null, t.known ? 'release' : 'release simulated');
        line.appendChild(el('span', t.name, 'mono'));
        line.appendChild(el('span', ' ' + parts.join(', ') + (t.known ? (t.generic ? ' \u00b7 can reach any allowed destination' : '') : ' \u00b7 not declared to the executor: what it would do is not known')));
        td.appendChild(line);
      });
      var costCell = cell(row, null);
      costCell.setAttribute('aria-live', 'polite');
      var ask = el('button', 'Show', 'quiet'); ask.type = 'button';
      ask.setAttribute('aria-label', 'Show the model cost of workflow ' + n.workflowId);
      ask.addEventListener('click', function () { showModelCost(n.workflowId, costCell); });
      costCell.appendChild(ask);
      flowRows.appendChild(row);
    });
    $('workflows-empty').hidden = flowCount > 0;
    $('workflows-limit').textContent = flows.limits.stoppedAtLimit
      ? 'Only the newest ' + flows.limits.maxWorkflows + ' workflows were read; older ones are not shown.'
      : flows.limits.workflowsRead + ' workflow(s) read.';

    var unknowns = clear($('unknowns'));
    own.unknowns.concat(gov.unknowns, flows.unknowns).forEach(function (u) { var li = el('li'); li.appendChild(icon('fa-circle-question')); li.appendChild(el('span', u)); unknowns.appendChild(li); });
    $('read-at').textContent = 'Read ' + when(own.readAt) + '.';
  }

  /** The model calls made for one workflow's intent, read when asked for. Amounts are shown as the server gave them. */
  function showModelCost(workflowId, target) {
    clear(target).appendChild(el('span', 'Reading\u2026', 'note'));
    return api('/workflows/' + encodeURIComponent(workflowId) + '/model-cost').then(function (c) {
      clear(target);
      if (!c.tied) { target.appendChild(el('div', 'No model call is tied to this workflow. That is not a cost of zero.', 'none')); return; }
      var k = c.calls, ended = [k.answered + ' answered'];
      if (k.blocked) ended.push(k.blocked + ' answered and withheld by an output check');
      if (k.noAnswer) ended.push(k.noAnswer + ' with no answer');
      target.appendChild(el('div', k.sent + ' call' + (k.sent === 1 ? '' : 's') + ' sent: ' + ended.join(', ') + '.'));
      target.appendChild(el('div', c.tokens.input + ' tokens in, ' + c.tokens.output + ' out' + (k.tokensNotReported ? '; ' + k.tokensNotReported + ' call' + (k.tokensNotReported === 1 ? '' : 's') + ' reported no tokens' : '') + '.'));
      c.cost.totals.forEach(function (t) { target.appendChild(el('div', t.amount + ' ' + t.currency)); });
      if (c.cost.unknownCalls) target.appendChild(el('div', 'Cost unknown for ' + c.cost.unknownCalls + ' call' + (c.cost.unknownCalls === 1 ? '' : 's') + (c.cost.totals.length ? ', so the amount above is not the whole cost.' : '. No amount can be given.'), 'none'));
    }, function (err) {
      clear(target).appendChild(el('div', err.status === 404 ? 'This workflow was not found for your tenant.' : 'Could not be read. ' + explain(err), 'none'));
    });
  }

  function load() {
    var query = $('environment').value ? '?environment=' + encodeURIComponent($('environment').value) : '';
    status('');
    return Promise.all([api('/tenant/graph/ownership' + query), api('/tenant/graph/governance' + query), api('/tenant/graph/observations' + query), api('/tenant/graph/workflows')]).then(function (answers) {
      data = { ownership: answers[0], governance: answers[1], observations: answers[2], workflows: answers[3] };
      show('ownership');
      $('ownership-error').hidden = true; $('ownership-body').hidden = false;
      render();
    }, function (err) {
      data = null;
      show('ownership');
      $('ownership-body').hidden = true;
      $('ownership-error').textContent = explain(err); $('ownership-error').hidden = false;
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
  $('environment').addEventListener('change', route);
  route();
})();
