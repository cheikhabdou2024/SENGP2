/* Contrôle qualité (superviseur : son équipe ; administrateur : tout). Aucune identité ni aucun contact de répondant n'est affiché.
 * Les décisions s'ajoutent à l'historique (jamais de modification). Aucune donnée de l'API n'est injectée en HTML (textContent uniquement). */
(function () {
  'use strict';
  var Api = window.SurveyApi;
  var $ = function (id) { return document.getElementById(id); };
  var session = window.SurveySession.load();
  if (!session) return;
  var PAGE = 10;
  var state = { offset: 0, total: 0, selected: null };

  var REASONS = {
    too_fast: 'Entretien très court', straight_lining: 'Mêmes positions de réponse partout', many_skips: 'Toutes les questions facultatives passées',
    probable_duplicate: 'Doublon probable (même personne, moins de 24 h)', odd_hours: 'Envoyé la nuit (22 h – 5 h)',
    incoherent_answers: 'Réponses incohérentes', suspected_fabrication: "Entretien suspecté d'être inventé", confirmed_duplicate: 'Doublon confirmé',
    consent_doubt: 'Doute sur le consentement', other: 'Autre', checked: 'Contrôlé',
  };
  var DECISIONS = { valid: 'Validé', flagged: 'Signalé', rejected: 'Rejeté' };

  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined && text !== null) e.textContent = text; return e; }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function when(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    return isNaN(d.getTime()) ? '—' : d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' }) + ' ' + d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  }
  function duration(s) {
    if (s === null || s === undefined) return '—';
    return s < 60 ? s + ' s' : Math.floor(s / 60) + ' min ' + ('0' + (s % 60)).slice(-2) + ' s';
  }
  function reasonList(codes) { return (codes || []).map(function (c) { return REASONS[c] || c; }).join(' · '); }

  $('back').setAttribute('href', window.SurveySession.homeFor(session.account.role));

  /* ---------- indicateurs par enquêteur ---------- */
  function loadQuality() {
    Api.reviewQuality().then(function (r) {
      var body = $('quality-rows');
      clear(body);
      if (!r.ok) { $('quality-msg').textContent = r.message || 'Chargement impossible.'; return; }
      var rows = r.data.investigators;
      $('quality-msg').textContent = rows.length ? '' : "Aucun entretien à analyser pour le moment.";
      rows.forEach(function (x) {
        var tr = el('tr');
        [x.full_name, x.interviews, x.retained, x.to_review, x.auto_flagged, x.rejected, duration(x.avg_duration_seconds), when(x.last_activity)].forEach(function (v) { tr.appendChild(el('td', null, String(v))); });
        body.appendChild(tr);
      });
    });
  }

  /* ---------- file ---------- */
  function loadQueue() {
    var params = { state: $('f-state').value, limit: PAGE, offset: state.offset };
    if ($('f-flagged').checked) params.flagged = '1';
    Api.reviewQueue(params).then(function (r) {
      var ul = $('queue');
      clear(ul);
      if (!r.ok) { $('queue-msg').textContent = r.message || 'Chargement impossible.'; return; }
      state.total = r.data.total;
      $('queue-msg').textContent = r.data.items.length ? '' : (params.state === 'to_review' ? 'Aucun entretien à contrôler. Bravo !' : 'Aucun entretien.');
      r.data.items.forEach(function (x) {
        var li = el('li');
        var left = el('div');
        left.appendChild(el('div', 'when', x.investigator_name + ' · ' + when(x.submitted_at)));
        var sub = el('div', 'sub', x.campaign_name + ' · durée ' + duration(x.duration_seconds) + (x.flags.length ? ' · ' + reasonList(x.flags) : ''));
        left.appendChild(sub);
        li.appendChild(left);
        var right = el('div');
        if (x.decision) right.appendChild(el('span', 'pill' + (x.decision === 'valid' ? '' : ' warn'), DECISIONS[x.decision]));
        else if (x.flags.length) right.appendChild(el('span', 'pill warn', 'Signalé'));
        var open = el('button', 'secondary', 'Ouvrir');
        open.type = 'button';
        open.addEventListener('click', function () { openDetail(x.id); });
        right.appendChild(open);
        li.appendChild(right);
        ul.appendChild(li);
      });
      var from = state.total ? state.offset + 1 : 0;
      $('page-info').textContent = from + '–' + Math.min(state.offset + PAGE, state.total) + ' sur ' + state.total;
      $('prev').disabled = state.offset === 0;
      $('next').disabled = state.offset + PAGE >= state.total;
    });
  }

  /* ---------- détail et décision ---------- */
  function openDetail(id) {
    $('detail-msg').textContent = '';
    Api.reviewDetail(id).then(function (r) {
      if (!r.ok) { $('queue-msg').textContent = r.message || 'Entretien introuvable.'; return; }
      var d = r.data;
      state.selected = d.id;
      $('detail').hidden = false;
      $('detail-meta').textContent = d.investigator_name + ' · ' + d.campaign_name + ' · envoyé le ' + when(d.submitted_at) + ' · durée ' + duration(d.duration_seconds);
      $('detail-flags').textContent = d.flags.length ? 'Signalements automatiques : ' + reasonList(d.flags) : 'Aucun signalement automatique.';
      var ol = $('detail-answers');
      clear(ol);
      d.answers.forEach(function (a) {
        var li = el('li');
        li.appendChild(el('b', null, 'Q' + a.number + ' · ' + a.label));
        li.appendChild(el('div', null, a.selected.join(', ')));
        ol.appendChild(li);
      });
      var h = $('detail-history');
      clear(h);
      d.history.forEach(function (x) {
        var li = el('li');
        li.appendChild(el('div', null, (x.reviewer_name ? x.reviewer_name : 'Contrôle automatique') + ' · ' + (DECISIONS[x.decision] || x.decision) + ' · ' + (REASONS[x.reason_code] || x.reason_code)));
        li.appendChild(el('div', 'sub', when(x.created_at)));
        h.appendChild(li);
      });
      $('detail').scrollIntoView({ block: 'start' });
    });
  }

  function decide(decision) {
    if (!state.selected) return;
    var body = { decision: decision };
    if (decision !== 'valid') body.reason_code = $('d-reason').value;
    if (decision === 'rejected' && !window.confirm("Rejeter cet entretien ? Il ne sera plus compté (vous pourrez le rétablir en le validant).")) return;
    Api.reviewDecision(state.selected, body).then(function (r) {
      if (!r.ok) { $('detail-msg').textContent = r.message || 'Décision impossible.'; return; }
      $('detail-msg').textContent = 'Décision enregistrée : ' + DECISIONS[decision] + '.';
      var id = state.selected;
      loadQuality();
      loadQueue();
      openDetail(id);
    });
  }

  $('d-valid').addEventListener('click', function () { decide('valid'); });
  $('d-flag').addEventListener('click', function () { decide('flagged'); });
  $('d-reject').addEventListener('click', function () { decide('rejected'); });
  $('d-close').addEventListener('click', function () { $('detail').hidden = true; state.selected = null; });
  $('f-state').addEventListener('change', function () { state.offset = 0; loadQueue(); });
  $('f-flagged').addEventListener('change', function () { state.offset = 0; loadQueue(); });
  $('prev').addEventListener('click', function () { state.offset = Math.max(0, state.offset - PAGE); loadQueue(); });
  $('next').addEventListener('click', function () { state.offset += PAGE; loadQueue(); });

  loadQuality();
  loadQueue();
})();
