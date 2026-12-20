/* Compteurs de l'enquêteur : totaux EXACTS fournis par le serveur (meta.total, meta.today), calculés en base dans son périmètre.
 * La liste affichée est paginée : on n'en déduit JAMAIS un total. Si le serveur ne fournit pas de total certain, un nombre égal à la taille
 * de la page est présenté « ≥ N » (borne basse), jamais comme un chiffre exact trompeur. */
(function (root, factory) {
  var lib = factory();
  if (typeof module === 'object' && module.exports) module.exports = lib;
  else root.SurveyCounters = lib;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  function isCount(n) { return typeof n === 'number' && Number.isInteger(n) && n >= 0; }

  /** @param rows liste affichée (au plus `limit` éléments) ; @param meta {total, today} du serveur, ou absent. */
  function counters(rows, meta, limit) {
    var list = Array.isArray(rows) ? rows : [];
    if (meta && isCount(meta.total) && isCount(meta.today)) {
      return { total: String(meta.total), today: String(meta.today), exact: true };
    }
    // Pas de total certain : borne basse déduite de la page, signalée.
    var partial = list.length >= limit;
    var start = new Date();
    start.setUTCHours(0, 0, 0, 0);
    var todayCount = list.filter(function (x) { return new Date(x.created_at) >= start; }).length;
    return {
      total: (partial ? '≥ ' : '') + list.length,
      today: (partial ? '≥ ' : '') + todayCount,
      exact: !partial,
    };
  }

  return { counters: counters };
});
