/* Point d'entrée : vers l'espace de l'utilisateur connecté, sinon vers la connexion. */
(function () {
  'use strict';
  var s = window.SurveySession.load();
  if (!s) { location.replace('connexion.html'); return; }
  location.replace(s.account.must_change_password ? 'changer-mot-de-passe.html' : window.SurveySession.homeFor(s.account.role));
})();
