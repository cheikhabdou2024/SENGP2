/* SEN GP Survey : session de l'utilisateur connecté.
 * Phase 1 : le jeton reste dans sessionStorage (propre à l'onglet), jamais dans le stockage local persistant du navigateur.
 * Le verrouillage par code PIN et le stockage chiffré hors-ligne arrivent avec la phase 4. */
(function (root, factory) {
  var lib = factory();
  if (typeof module === 'object' && module.exports) module.exports = lib;
  else root.SurveySession = lib;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';
  var KEY = 'survey.session';
  var HOME = { survey_admin: 'admin.html', supervisor: 'supervision.html', investigator: 'enqueteur.html' };
  var LABEL = { survey_admin: 'Administrateur', supervisor: 'Superviseur', investigator: 'Enquêteur' };

  function store() {
    try { return typeof sessionStorage !== 'undefined' ? sessionStorage : null; } catch (e) { return null; }
  }

  function save(data) {
    var s = store();
    if (s) s.setItem(KEY, JSON.stringify({ token: data.token, account: data.account, permissions: data.permissions || [] }));
  }
  function load() {
    var s = store();
    if (!s) return null;
    try {
      var v = JSON.parse(s.getItem(KEY) || 'null');
      return v && v.token && v.account ? v : null;
    } catch (e) { return null; }
  }
  function clear() { var s = store(); if (s) s.removeItem(KEY); }
  function homeFor(role) { return HOME[role] || 'connexion.html'; }
  function labelFor(role) { return LABEL[role] || 'Compte'; }

  return { save: save, load: load, clear: clear, homeFor: homeFor, labelFor: labelFor };
});
