/* Liste des comptes (administrateur : tous ; superviseur : son équipe). Lecture seule en phase 1. */
(function () {
  'use strict';
  var body = document.getElementById('rows');
  var msg = document.getElementById('msg');
  function cell(tr, text) {
    var td = document.createElement('td');
    td.textContent = text == null ? '' : String(text);
    tr.appendChild(td);
  }
  window.SurveyApi.accounts().then(function (r) {
    if (!r.ok) { msg.textContent = r.message || 'Chargement impossible.'; return; }
    if (!r.data.length) { msg.textContent = 'Aucun compte à afficher.'; return; }
    r.data.forEach(function (a) {
      var tr = document.createElement('tr');
      cell(tr, a.full_name);
      cell(tr, a.email);
      cell(tr, window.SurveySession.labelFor(a.role));
      cell(tr, a.status);
      cell(tr, a.zone || '');
      body.appendChild(tr);
    });
  });
})();
