(function () {
  'use strict';
  var form = document.getElementById('change');
  var msg = document.getElementById('msg');
  var btn = document.getElementById('submit');
  form.addEventListener('submit', async function (e) {
    e.preventDefault();
    msg.textContent = '';
    if (form.next.value !== form.again.value) { msg.textContent = 'Les deux nouveaux mots de passe sont différents.'; return; }
    if (form.next.value.length < 10) { msg.textContent = 'Le mot de passe doit contenir au moins 10 caractères.'; return; }
    btn.disabled = true;
    var r = await window.SurveyApi.changePassword(form.current.value, form.next.value);
    btn.disabled = false;
    if (!r.ok) { msg.textContent = r.message || 'Changement impossible.'; return; }
    // Les anciens jetons sont révoqués : on repart d'une connexion propre.
    window.SurveySession.clear();
    location.replace('connexion.html');
  });
})();
