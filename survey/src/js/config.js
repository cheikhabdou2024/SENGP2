/* SEN GP Survey : adresse de l'API pour le DÉVELOPPEMENT LOCAL uniquement (API Survey sur le port 8080).
 * En déploiement, ce fichier est REMPLACÉ par scripts/prepare-deploy.js, à partir de la seule variable SURVEY_API_ORIGIN.
 * Aucune adresse d'API de production n'est écrite dans le dépôt. Aucune valeur secrète ici. */
(function () {
  var host = location.hostname;
  var local = host === 'localhost' || host === '127.0.0.1';
  // Hors localhost, un fichier non généré ne peut pas joindre une API : l'application refuse plutôt que de viser une adresse inconnue.
  window.SURVEY_API_BASE = local ? 'http://localhost:8080/api/v1/survey' : 'about:blank#api-origin-not-configured';
})();
