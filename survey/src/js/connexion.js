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
    if (r.data.mfa_required) { showMfa(r.data.mfa_token); return; }
    finish(r.data);
  });

  function finish(data) {
    window.SurveySession.save(data);
    location.replace(data.mfa_enrollment_required ? 'securite.html?obligatoire=1' : next(data.account));
  }

  // Second facteur : le jeton intermédiaire ne vit qu'en mémoire (jamais stocké).
  var mfaToken = null;
  function showMfa(token) {
    mfaToken = token;
    form.hidden = true;
    document.getElementById('mfa').hidden = false;
    document.getElementById('code').focus();
  }
  document.getElementById('mfa-form').addEventListener('submit', async function (e) {
    e.preventDefault();
    var m = document.getElementById('mfa-msg');
    m.textContent = '';
    var r = await window.SurveyApi.login2fa(mfaToken, document.getElementById('code').value);
    if (!r.ok) {
      m.textContent = r.status === 429 ? 'Trop de codes erronés. Réessayez dans 15 minutes ou utilisez un code de secours.'
        : r.status === 401 && /expired|verification/i.test(r.message || '') ? 'La vérification a expiré. Recommencez la connexion.'
        : 'Code incorrect.';
      if (r.status === 401 && /expired|verification/i.test(r.message || '')) setTimeout(function () { location.reload(); }, 1500);
      return;
    }
    finish(r.data);
  });
})();
