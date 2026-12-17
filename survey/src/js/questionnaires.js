/* Liste des questionnaires et création d'un brouillon. Aucune donnée n'est injectée en HTML (textContent seulement). */
(function () {
  'use strict';
  var Api = window.SurveyApi;
  var $ = function (id) { return document.getElementById(id); };
  if (!window.SurveySession.load()) return;
  var STATUS = { draft: 'Brouillon', published: 'Publié', retired: 'Retiré' };
  var LANG = { fr: 'Français', wo: 'Wolof', en: 'Anglais', pt: 'Portugais', ar: 'Arabe' };

  function cell(tr, text) { var td = document.createElement('td'); td.textContent = text; tr.appendChild(td); return td; }

  function load() {
    Api.questionnairesList().then(function (r) {
      var body = $('rows');
      while (body.firstChild) body.removeChild(body.firstChild);
      if (!r.ok) { $('msg').textContent = r.message || 'Chargement impossible.'; return; }
      $('msg').textContent = r.data.length ? '' : 'Aucun questionnaire.';
      r.data.forEach(function (q) {
        var tr = document.createElement('tr');
        cell(tr, q.title || q.family_key || '—');
        cell(tr, 'V' + q.version);
        cell(tr, STATUS[q.status] || q.status);
        cell(tr, LANG[q.language] || q.language || 'Français');
        cell(tr, q.consent_version || '—');
        cell(tr, String(q.campaigns));
        var td = document.createElement('td');
        var a = document.createElement('a');
        a.className = 'btn secondary';
        a.href = 'editeur-questionnaire.html?id=' + encodeURIComponent(q.id);
        a.textContent = q.status === 'draft' ? 'Modifier' : 'Ouvrir';
        td.appendChild(a);
        tr.appendChild(td);
        body.appendChild(tr);
      });
    });
  }

  $('new-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var title = $('n-title').value.trim();
    if (title.length < 3) { $('msg').textContent = 'Saisissez un titre d\'au moins 3 caractères.'; return; }
    Api.questionnaireCreate({ title: title, language: $('n-lang').value }).then(function (r) {
      if (!r.ok) { $('msg').textContent = r.message || 'Création impossible.'; return; }
      location.href = 'editeur-questionnaire.html?id=' + encodeURIComponent(r.data.id);
    });
  });
  load();
})();
