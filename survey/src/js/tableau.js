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

  window.SurveyApi.responses(50).then(function (r) {
    if (!r.ok) { msg.textContent = r.message || 'Chargement impossible.'; return; }
    var rows = r.data || [];
    var start = new Date();
    start.setHours(0, 0, 0, 0);
    total.textContent = String(rows.length);
    today.textContent = String(rows.filter(function (x) { return new Date(x.created_at) >= start; }).length);
    if (!rows.length) { msg.textContent = "Aucun entretien pour l'instant. Touchez « Nouvel entretien » pour commencer."; return; }
    rows.slice(0, 10).forEach(function (x, i) {
      var li = document.createElement('li');
      var left = document.createElement('div');
      var when = document.createElement('div');
      when.className = 'when';
      when.textContent = 'Entretien du ' + fmt(x.submitted_at || x.created_at);
      var sub = document.createElement('div');
      sub.className = 'sub';
      sub.textContent = x.questionnaire_version ? 'Questionnaire version ' + x.questionnaire_version : 'Consentement seul';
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
