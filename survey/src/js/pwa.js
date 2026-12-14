/* Enregistre le service worker (coquille de l'application seulement ; jamais de données). */
(function () {
  'use strict';
  if (!('serviceWorker' in navigator)) return;
  if (location.protocol !== 'https:' && location.hostname !== 'localhost') return;
  window.addEventListener('load', function () {
    navigator.serviceWorker.register('sw.js').catch(function () { /* l'application fonctionne sans */ });
  });
})();
