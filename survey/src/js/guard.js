/* Protège une page : sans session, retour à la connexion ; sinon, affiche le nom et le rôle. */
(function () {
  'use strict';
  var s = window.SurveySession.load();
  if (!s) { location.replace('connexion.html'); return; }
  var allowed = document.documentElement.getAttribute('data-roles');
  if (allowed && allowed.split(' ').indexOf(s.account.role) === -1) {
    location.replace(window.SurveySession.homeFor(s.account.role));
    return;
  }
  document.addEventListener('DOMContentLoaded', function () {
    var who = document.getElementById('who');
    if (who) who.textContent = s.account.full_name + ' · ' + window.SurveySession.labelFor(s.account.role);
    var out = document.getElementById('logout');
    if (out) out.addEventListener('click', function () { window.SurveySession.clear(); location.replace('connexion.html'); });
  });
})();
