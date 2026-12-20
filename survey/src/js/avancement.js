/* Avancement de l'équipe d'un superviseur : une section par campagne où au moins un enquêteur de son équipe est affecté.
 * Le serveur ne renvoie QUE les enquêteurs rattachés au superviseur. Aucune identité de répondant. textContent uniquement. */
(function () {
  'use strict';
  var Api = window.SurveyApi;
  var box = document.getElementById('avancement');
  if (!box) return;
  var LABEL = { active: 'En cours', paused: 'En pause', closed: 'Terminée', draft: 'Brouillon' };

  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined && text !== null) e.textContent = text; return e; }
  function when(iso) {
    if (!iso) return 'aucune';
    var d = new Date(iso);
    return isNaN(d.getTime()) ? 'aucune' : d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' }) + ' ' + d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  }

  function campaignBlock(c) {
    var s = el('div', 'card-w');
    s.appendChild(el('h2', null, c.name + ' · ' + (LABEL[c.status] || c.status)));
    var holder = el('p', 'fnote', 'Chargement…');
    s.appendChild(holder);
    Api.campaignProgress(c.id).then(function (r) {
      if (!r.ok) { holder.textContent = r.message || 'Chargement impossible.'; return; }
      holder.remove();
      var rows = r.data.investigators.filter(function (x) { return x.status === 'active'; });
      if (!rows.length) { s.appendChild(el('p', 'fnote', 'Aucun enquêteur de votre équipe n\'est affecté.')); return; }
      var wrap = el('div', 'table-scroll');
      var t = el('table', 'teams');
      var h = el('tr');
      ['Enquêteur', 'Zone', 'Fait / objectif', 'Dernière activité'].forEach(function (x) { h.appendChild(el('th', null, x)); });
      t.appendChild(h);
      rows.forEach(function (x) {
        var tr = el('tr');
        tr.appendChild(el('td', null, x.full_name));
        tr.appendChild(el('td', null, x.zone_name || '—'));
        tr.appendChild(el('td', null, x.interviews + (x.target_interviews ? ' / ' + x.target_interviews : '')));
        tr.appendChild(el('td', null, when(x.last_activity)));
        t.appendChild(tr);
      });
      wrap.appendChild(t);
      s.appendChild(wrap);
      s.appendChild(el('p', 'fnote', 'Total de votre équipe : ' + r.data.interviews + ' entretien(s).'));
    });
    return s;
  }

  Api.myCampaigns().then(function (r) {
    if (!r.ok) { box.appendChild(el('p', 'fnote', r.message || 'Chargement impossible.')); return; }
    if (!r.data.length) { box.appendChild(el('p', 'fnote', "Aucune campagne n'est affectée à votre équipe pour le moment.")); return; }
    r.data.forEach(function (c) { box.appendChild(campaignBlock(c)); });
  });
})();
