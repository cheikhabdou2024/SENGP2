/* SEN GP Survey : adresse de l'API. Aucune valeur secrète ici. */
(function () {
  var host = location.hostname;
  var local = host === 'localhost' || host === '127.0.0.1';
  window.SURVEY_API_BASE = local
    ? 'http://localhost:5000/api/v1/survey'
    : 'https://2txjgdd3cj.us-east-1.awsapprunner.com/api/v1/survey';
})();
