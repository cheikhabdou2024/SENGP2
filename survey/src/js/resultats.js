/* Résultats (superviseur : son équipe ; administrateur : tout). Aucune identité ni aucun contact de répondant n'est reçu ni affiché.
 * Les effectifs de moins de 5 personnes sont masqués par le serveur ; ils sont affichés « masqué ». Aucune donnée de l'API n'est injectée en HTML (textContent seulement). */
(function () {
  'use strict';
  var Api = window.SurveyApi;
  var $ = function (id) { return document.getElementById(id); };
  var session = window.SurveySession.load();
  if (!session) return;
  var isAdmin = session.account.role === 'survey_admin';
  var state = { campaigns: [], questions: [], status: null };
  var SVG = 'http://www.w3.org/2000/svg';
  var STATUS = { active: 'en cours', paused: 'en pause', closed: 'terminée', draft: 'brouillon' };

  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined && text !== null) e.textContent = text; return e; }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function n(v) { return typeof v === 'number' ? v.toLocaleString('fr-FR') : v; }
  function say(id, msg, ok) { $(id).textContent = msg || ''; $(id).className = ok ? 'msg ok' : 'msg'; }

  $('back').setAttribute('href', window.SurveySession.homeFor(session.account.role));
  $('export').hidden = true;

  function params() {
    var p = { basis: $('f-basis').value };
    if ($('f-zone').value) p.zone_id = $('f-zone').value;
    return p;
  }

  /* ---------- campagnes ---------- */
  function loadCampaigns() {
    Api.reportingOverview().then(function (r) {
      if (!r.ok) { say('state', r.message || 'Chargement impossible.'); return; }
      state.campaigns = r.data.campaigns;
      var sel = $('f-campaign');
      clear(sel);
      state.campaigns.forEach(function (c) { var o = el('option', null, c.name + ' (' + (STATUS[c.status] || c.status) + ')'); o.value = c.id; sel.appendChild(o); });
      var wanted = new URLSearchParams(location.search).get('campaign');
      if (wanted && state.campaigns.some(function (c) { return c.id === wanted; })) sel.value = wanted;
      $('scope-note').textContent = r.data.scope === 'team' ? 'Vue de votre équipe : seuls les entretiens des enquêteurs qui vous sont rattachés sont comptés.' : 'Vue globale : tous les enquêteurs.';
      if (!state.campaigns.length) { say('state', 'Aucune campagne à analyser pour le moment.'); return; }
      loadResults();
    });
  }

  function loadZones() {
    if (!isAdmin) return;
    $('zone-wrap').hidden = false;
    Api.zones().then(function (r) {
      if (!r.ok) return;
      r.data.forEach(function (z) { var o = el('option', null, z.name); o.value = z.id; $('f-zone').appendChild(o); });
    });
  }

  /* ---------- résultats ---------- */
  function loadResults() {
    var id = $('f-campaign').value;
    if (!id) return;
    say('state', 'Chargement…', true);
    $('summary').hidden = true; $('questions').hidden = true; $('cross').hidden = true;
    Api.campaignResults(id, params()).then(function (r) {
      if (!r.ok) { say('state', r.message || 'Chargement impossible.'); return; }
      say('state', '');
      render(r.data);
    });
  }

  function stat(label, value, hint) {
    var li = el('li');
    li.appendChild(el('b', null, String(n(value))));
    li.appendChild(el('span', null, label));
    if (hint) li.title = hint;
    return li;
  }

  function renderTrend(rows) {
    var box = $('trend');
    clear(box);
    if (!rows.length) { box.appendChild(el('p', 'hint', 'Aucun entretien sur la période.')); return; }
    var w = Math.max(280, rows.length * 22), h = 120, max = Math.max.apply(null, rows.map(function (x) { return x.count; }));
    var svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + w + ' ' + (h + 22));
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Nombre d\'entretiens par jour');
    rows.forEach(function (x, i) {
      var bh = Math.max(2, Math.round((x.count / max) * (h - 16)));
      var rect = document.createElementNS(SVG, 'rect');
      rect.setAttribute('x', String(i * 22 + 4)); rect.setAttribute('y', String(h - bh)); rect.setAttribute('width', '16'); rect.setAttribute('height', String(bh));
      rect.setAttribute('class', 'bar');
      var t = document.createElementNS(SVG, 'title'); t.textContent = x.day.split('-').reverse().join('/') + ' : ' + x.count; rect.appendChild(t);
      svg.appendChild(rect);
      if (rows.length <= 14 || i % Math.ceil(rows.length / 10) === 0) {
        var lab = document.createElementNS(SVG, 'text');
        lab.setAttribute('x', String(i * 22 + 12)); lab.setAttribute('y', String(h + 14)); lab.setAttribute('text-anchor', 'middle'); lab.setAttribute('class', 'tick');
        lab.textContent = x.day.slice(8) + '/' + x.day.slice(5, 7);
        svg.appendChild(lab);
      }
    });
    box.appendChild(svg);
  }

  function renderQuestion(q) {
    var sec = el('section', 'qres');
    sec.appendChild(el('h3', null, 'Q' + q.number + '. ' + q.label));
    var sub = q.answered === null ? 'Moins de 5 réponses : résultats masqués pour protéger les répondants.'
      : n(q.answered) + (q.answered > 1 ? ' réponses' : ' réponse') + (q.type === 'multiple' ? ' (plusieurs choix possibles)' : '') + (q.sensitive ? ' · question sensible' : '');
    sec.appendChild(el('p', 'hint', sub));
    var ul = el('ul', 'dist');
    q.options.forEach(function (o) {
      var li = el('li');
      li.appendChild(el('span', 'lab', o.label));
      if (o.count === null) {
        li.appendChild(el('span', 'masked', 'masqué (moins de 5)'));
      } else {
        var m = document.createElement('meter');
        m.min = 0; m.max = Math.max(1, q.answered || 1); m.value = o.count;
        m.setAttribute('aria-label', o.label);
        li.appendChild(m);
        li.appendChild(el('span', 'val', n(o.count) + (o.percent !== null ? ' · ' + o.percent + ' %' : '')));
      }
      ul.appendChild(li);
    });
    sec.appendChild(ul);
    return sec;
  }

  function render(d) {
    state.status = d;
    $('summary').hidden = false;
    var st = $('stats'); clear(st);
    st.appendChild(stat('Soumis', d.population.submitted, 'Tous les entretiens envoyés'));
    st.appendChild(stat('Retenus', d.population.retained, 'Soumis moins les rejetés'));
    st.appendChild(stat('Validés', d.population.valid, 'Dernière décision humaine : valide'));
    st.appendChild(stat('Rejetés', d.population.rejected));
    st.appendChild(stat('À contrôler', d.population.to_review, 'Pas encore de décision humaine'));
    var note = 'Pris en compte ci-dessous : ' + n(d.in_basis) + ' entretien(s). Données arrêtées le ' + new Date(d.data_as_of).toLocaleString('fr-FR') + '.';
    if (d.campaign.status !== 'closed') note += ' La campagne est ' + (STATUS[d.campaign.status] || d.campaign.status) + ' : les chiffres peuvent encore évoluer.';
    if (d.other_versions) note += ' ' + d.other_versions + ' entretien(s) d\'une autre version du questionnaire ne sont pas comptés par question.';
    $('stats-note').textContent = note;
    renderTrend(d.timeline);

    $('questions').hidden = false;
    var list = $('question-list'); clear(list);
    if (!d.questions.length) list.appendChild(el('p', 'hint', 'Aucun questionnaire n\'est rattaché à cette campagne.'));
    d.questions.forEach(function (q) { list.appendChild(renderQuestion(q)); });

    state.questions = d.questions;
    $('cross').hidden = !d.questions.length;
    ['x-row', 'x-col'].forEach(function (id, k) {
      var sel = $(id), keep = sel.value; clear(sel);
      d.questions.forEach(function (q) { var o = el('option', null, 'Q' + q.number + '. ' + q.label); o.value = q.id; sel.appendChild(o); });
      if (keep && d.questions.some(function (q) { return q.id === keep; })) sel.value = keep;
      else if (d.questions.length > 1) sel.selectedIndex = k;
    });
    clear($('x-table')); say('x-msg', '');
    $('export').hidden = !(isAdmin && d.campaign.id);
  }

  /* ---------- croisement ---------- */
  function cell(tr, text, tag, cls) { var c = el(tag || 'td', cls, text); tr.appendChild(c); return c; }
  $('x-go').addEventListener('click', function () {
    var id = $('f-campaign').value, p = params();
    if ($('x-row').value === $('x-col').value) { say('x-msg', 'Choisissez deux questions différentes.'); return; }
    p.row = $('x-row').value; p.col = $('x-col').value;
    say('x-msg', 'Calcul…', true);
    Api.campaignCrosstab(id, p).then(function (r) {
      var t = $('x-table'); clear(t);
      if (!r.ok) { say('x-msg', r.message || 'Calcul impossible.'); return; }
      var d = r.data;
      say('x-msg', '');
      var head = el('tr');
      cell(head, 'Q' + d.row.number + ' \\ Q' + d.col.number, 'th');
      d.columns.forEach(function (c) { cell(head, c.label, 'th'); });
      cell(head, 'Total', 'th');
      var thead = el('thead'); thead.appendChild(head); t.appendChild(thead);
      var body = el('tbody');
      d.rows.forEach(function (row) {
        var tr = el('tr');
        cell(tr, row.label, 'th');
        row.cells.forEach(function (v) { cell(tr, v === null ? 'masqué' : String(n(v)), 'td', v === null ? 'masked' : 'num'); });
        cell(tr, row.total === null ? '—' : String(n(row.total)), 'td', 'num');
        body.appendChild(tr);
      });
      t.appendChild(body);
      var msg = (d.respondents === null ? 'Moins de 5 personnes ont répondu aux deux questions : tout est masqué.' : n(d.respondents) + ' personne(s) ont répondu aux deux questions.') +
        ' Les cases de moins de 5 personnes sont masquées ; un total de ligne n\'est affiché que si aucune case de la ligne n\'est masquée.' + (d.note ? ' ' + d.note : '');
      say('x-msg', msg, true);
    });
  });

  /* ---------- export (administrateur) ---------- */
  function save(file) {
    var id = $('f-campaign').value;
    say('e-msg', 'Préparation du fichier…', true);
    Api.exportCampaign(id, { file: file, basis: $('e-basis').value, sep: $('e-sep').value }).then(function (r) {
      if (!r.ok) { say('e-msg', r.message || 'Export impossible.'); return; }
      var blob = new Blob([r.text], { type: 'text/csv;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url; a.download = r.filename;
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
      say('e-msg', 'Fichier « ' + r.filename + ' » téléchargé' + (r.rows ? ' (' + r.rows + ' ligne(s))' : '') + '. Empreinte SHA-256 : ' + (r.sha256 || 'non communiquée') + '. Cet export est enregistré dans le journal d\'audit.', true);
    });
  }
  $('e-data').addEventListener('click', function () { save('data'); });
  $('e-codebook').addEventListener('click', function () { save('codebook'); });

  $('f-campaign').addEventListener('change', loadResults);
  $('f-basis').addEventListener('change', loadResults);
  $('f-zone').addEventListener('change', loadResults);
  loadZones();
  loadCampaigns();
})();
