/* Tableau de bord administrateur : chargement des comptes et des réponses (API existantes, périmètre administrateur),
 * puis affichage. Aucune donnée fabriquée : ce qui n'est pas disponible est annoncé comme tel. */
(function () {
  'use strict';
  var D = window.SurveyDashboard;
  var $ = function (id) { return document.getElementById(id); };

  var state = { accounts: null, responses: null, truncated: false, period: 'all' };

  // ---- Période ----
  var sel = $('period');
  D.PERIODS.forEach(function (p) {
    var o = document.createElement('option');
    o.value = p.key;
    o.textContent = p.label;
    sel.appendChild(o);
  });
  sel.addEventListener('change', function () { state.period = sel.value; render(); });

  // ---- Chargement ----
  function loadAllResponses() {
    return D.loadAll(function (limit, offset) { return window.SurveyApi.responses(limit, offset); });
  }

  var errors = [];
  function load() {
    $('loading').hidden = false;
    $('banner').hidden = true;
    errors = [];
    return Promise.all([window.SurveyApi.accounts(), loadAllResponses()]).then(function (res) {
      var a = res[0];
      var r = res[1];
      if (a.ok) { state.accounts = a.data || []; } else { state.accounts = null; errors.push('les comptes'); }
      if (r.ok) { state.responses = r.rows; state.truncated = r.partial; } else { state.responses = null; errors.push('les entretiens'); }
      $('loading').hidden = true;
      render();
    });
  }
  $('retry').addEventListener('click', function () { load(); });

  // ---- Affichage ----
  function text(id, value) { $(id).textContent = value; }
  function sub(id, value, cls) {
    var el = $(id);
    el.textContent = value || '';
    el.className = 'kpi-sub' + (cls ? ' ' + cls : '');
  }
  var NA = 'Données indisponibles';

  function cell(tr, value, cls) {
    var td = document.createElement('td');
    td.textContent = value;
    if (cls) td.className = cls;
    tr.appendChild(td);
    return td;
  }

  function render() {
    var p = D.periodByKey(state.period);
    var now = Date.now();

    if (errors.length) {
      text('banner-text', 'Impossible de charger ' + errors.join(' et ') + '.');
      $('banner').hidden = false;
    }

    // Données partielles : limite de lecture atteinte (voir dashboard.js)
    var partial = !!(state.responses && state.truncated);
    $('partial').hidden = !partial;
    if (partial) {
      var since = D.oldestDate(state.responses);
      text('partial-text', 'Seuls les ' + D.formatInt(D.PAGE * D.MAX_PAGES) + ' entretiens les plus récents ont été lus' +
        (since ? ' (le plus ancien date du ' + since + ')' : '') + '. Les indicateurs calculés à partir des entretiens (entretiens soumis, ' +
        'périodes, équipes, enquêteurs ayant réalisé des entretiens) sont des minimums et ne couvrent pas nécessairement toute la période. ' +
        'Aucune variation n’est affichée.');
    }

    // Entretiens soumis (et non personnes distinctes)
    $('period-note').textContent = D.describe(p.days, now);
    if (state.responses) {
      var r = D.interviews(state.responses, p.days, now, partial);
      var more = partial ? '+' : '';
      text('kpi-resp', (partial ? '≥ ' : '') + D.formatInt(r.count));
      var note = '';
      var cls = '';
      if (r.delta !== null) {
        note = (r.delta >= 0 ? '↑ +' : '↓ ') + r.delta + ' % vs. période préc.';
        cls = r.delta >= 0 ? 'is-up' : 'is-down';
      } else if (partial) {
        note = 'Données partielles : variation non calculée';
        cls = 'is-warn';
      } else if (!r.count && !r.ranged) {
        note = 'Aucun entretien pour l’instant';
      } else if (r.ranged) {
        note = r.previous === 0 ? 'Aucun entretien la période précédente' : 'Aucun entretien sur la période';
      }
      sub('kpi-resp-sub', note, cls);
      text('prog-count', (partial ? '≥ ' : '') + D.formatInt(r.count));
      text('prog-label', r.count > 1 ? ' entretiens soumis' : ' entretien soumis');
    } else {
      text('kpi-resp', '—');
      sub('kpi-resp-sub', NA, 'is-na');
      text('prog-count', '—');
      text('prog-label', ' entretiens soumis');
    }

    // Enquêteurs : comptes activés / total, puis ceux qui ont réellement travaillé sur la période
    if (state.accounts) {
      var inv = D.investigators(state.accounts, state.responses, p.days, now, partial);
      if (inv.total) {
        text('kpi-inv', inv.activated + ' / ' + inv.total);
        if (inv.withInterviews === null) {
          sub('kpi-inv-sub', 'Entretiens indisponibles', 'is-na');
        } else {
          var n = inv.withInterviews;
          sub('kpi-inv-sub', (inv.partial ? 'Au moins ' + n + ' ont réalisé un entretien' : n + (n > 1 ? ' ont' : ' a') + ' réalisé au moins un entretien') +
            (p.days ? ' sur la période' : '') + (inv.partial ? ' (données partielles)' : ''), inv.partial ? 'is-warn' : '');
        }
      } else {
        text('kpi-inv', '0');
        sub('kpi-inv-sub', 'Aucun enquêteur enregistré');
      }
    } else {
      text('kpi-inv', '—');
      sub('kpi-inv-sub', NA, 'is-na');
    }

    renderTeams(p, now, partial);
  }

  function renderTeams(p, now, partial) {
    var body = $('teams-body');
    while (body.firstChild) body.removeChild(body.firstChild);
    function note(msg) {
      var tr = document.createElement('tr');
      var td = cell(tr, msg, 'is-note');
      td.colSpan = 4;
      body.appendChild(tr);
    }
    if (!state.accounts) { note(NA); return; }
    var teams = D.teams(state.accounts, state.responses || [], p.days, now, partial);
    if (!teams.length) { note('Aucune équipe : aucun enquêteur enregistré.'); return; }
    teams.forEach(function (t) {
      var tr = document.createElement('tr');
      cell(tr, t.name, 'team-name');
      cell(tr, String(t.investigators), 'num');
      var ic = cell(tr, state.responses ? (t.partial ? '≥ ' : '') + D.formatInt(t.interviews) : '—', 'num');
      if (t.partial) ic.title = 'Données partielles : minimum, la limite de lecture est atteinte';
      var pr = cell(tr, '—', 'is-note');
      pr.title = 'Objectif non défini : progression indisponible';
      body.appendChild(tr);
    });
  }

  load();
})();
