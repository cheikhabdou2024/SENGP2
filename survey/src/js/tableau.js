/* Tableau de bord de l'enquêteur : ses derniers entretiens (sans nom ni contact des répondants). */
(function () {
  'use strict';
  var list = document.getElementById('recent');
  var msg = document.getElementById('msg');
  var today = document.getElementById('count-today');
  var total = document.getElementById('count-total');

  function fmt(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' }) + ' à ' +
      d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  }

  // N'affiche « Nouvel entretien » comme utilisable que si un questionnaire est réellement ouvert (sinon, le bouton est désactivé et expliqué).
  var newBtn = document.getElementById('new-interview');
  var note = document.getElementById('interview-note');
  window.SurveyApi.activeQuestionnaire().then(function (q) {
    var closed = q.status === 404 || q.code === 'COLLECTION_DISABLED';
    if (q.ok || !closed || !newBtn) return;
    newBtn.removeAttribute('href');
    newBtn.setAttribute('aria-disabled', 'true');
    newBtn.classList.add('is-disabled');
    note.textContent = q.code === 'COLLECTION_DISABLED'
      ? "La collecte n'est pas encore ouverte. Les entretiens ne peuvent pas encore commencer."
      : "Aucun questionnaire n'est ouvert pour le moment. Les entretiens ne peuvent pas encore commencer.";
    note.hidden = false;
  });

  var LIMIT = 50;
  window.SurveyApi.responses(LIMIT).then(function (r) {
    if (!r.ok) { msg.textContent = r.message || 'Chargement impossible.'; return; }
    var rows = r.data || [];
    var counts = window.SurveyCounters.counters(rows, r.meta, LIMIT);
    total.textContent = counts.total;
    today.textContent = counts.today;
    if (!rows.length) { msg.textContent = "Aucun entretien pour l'instant. Touchez « Nouvel entretien » pour commencer."; return; }
    rows.slice(0, 10).forEach(function (x, i) {
      var li = document.createElement('li');
      var left = document.createElement('div');
      var when = document.createElement('div');
      when.className = 'when';
      when.textContent = 'Entretien du ' + fmt(x.submitted_at || x.created_at);
      var sub = document.createElement('div');
      sub.className = 'sub';
      sub.textContent = 'Questionnaire version ' + x.questionnaire_version;
      left.appendChild(when);
      left.appendChild(sub);
      var pill = document.createElement('span');
      pill.className = 'pill' + (x.status === 'submitted' ? '' : ' warn');
      pill.textContent = x.status === 'submitted' ? 'Envoyé' : 'Brouillon';
      li.appendChild(left);
      li.appendChild(pill);
      list.appendChild(li);
    });
  });
})();
