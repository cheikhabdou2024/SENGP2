(function () {
  'use strict';
  var form = document.getElementById('login');
  var msg = document.getElementById('msg');
  var btn = document.getElementById('submit');
  if (/expired=1/.test(location.search)) msg.textContent = 'Votre session a expiré. Reconnectez-vous.';

  function next(account) {
    return account.must_change_password ? 'changer-mot-de-passe.html' : window.SurveySession.homeFor(account.role);
  }

  // Déjà connecté : on va directement à son espace.
  var s = window.SurveySession.load();
  if (s) { location.replace(next(s.account)); return; }

  form.addEventListener('submit', async function (e) {
    e.preventDefault();
    msg.textContent = '';
    btn.disabled = true;
    var r = await window.SurveyApi.login(form.email.value, form.password.value);
    btn.disabled = false;
    if (!r.ok) {
      msg.textContent = r.status === 401 ? 'E-mail ou mot de passe incorrect, ou compte non actif. Contactez votre administrateur si le problème persiste.'
        : r.status === 429 ? 'Compte verrouillé temporairement. Réessayez dans quelques minutes.'
        : r.status === 403 ? 'Ce compte est suspendu. Contactez votre administrateur.'
        : r.status === 503 ? "Le service d'enquête n'est pas encore disponible."
        : (r.message || 'Connexion impossible.');
      return;
    }
    window.SurveySession.save(r.data);
    location.replace(next(r.data.account));
  });
})();
