/* Demande de lien de réinitialisation. Le message est TOUJOURS le même : on ne révèle jamais si une adresse correspond à un compte. */
(function () {
  'use strict';
  var form = document.getElementById('form');
  form.addEventListener('submit', async function (e) {
    e.preventDefault();
    var msg = document.getElementById('msg');
    var email = document.getElementById('email').value.trim();
    if (!email) { msg.className = 'msg'; msg.textContent = 'Saisissez votre adresse e-mail.'; return; }
    document.getElementById('submit').disabled = true;
    var r = await window.SurveyApi.forgotPassword(email);
    document.getElementById('submit').disabled = false;
    if (r.status === 429 || r.status === 0 || r.status >= 500) {
      msg.className = 'msg';
      msg.textContent = r.status === 429 ? 'Trop de demandes. Réessayez dans quelques minutes.' : (r.message || 'Service momentanément indisponible. Réessayez plus tard.');
      return;
    }
    msg.className = 'msg ok';
    msg.textContent = 'Si cette adresse correspond à un compte actif, un e-mail contenant un lien vient d\'être envoyé. Pensez à vérifier vos courriers indésirables.';
  });
})();
