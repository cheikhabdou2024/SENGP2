/* Activation d'un compte (lien d'invitation) ou choix d'un nouveau mot de passe (lien « mot de passe oublié »).
 * Le jeton est dans le FRAGMENT de l'adresse (#t=…) : il n'est jamais envoyé au serveur web ; on le retire de la barre d'adresse dès la lecture. */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var m = /[#&]t=([A-Za-z0-9_-]{20,100})/.exec(location.hash);
  var token = m ? m[1] : null;
  var reset = /[?&]m=reset(&|$)/.test(location.search);
  if (token) history.replaceState(null, '', location.pathname + (reset ? '?m=reset' : ''));
  if (reset) {
    $('title').textContent = 'Nouveau mot de passe';
    $('intro').textContent = 'Choisissez un nouveau mot de passe d\'au moins 10 caractères. Toutes vos sessions ouvertes seront fermées.';
  }
  if (!token) {
    $('form').hidden = true;
    $('intro').textContent = 'Ce lien est incomplet. Ouvrez le lien reçu par e-mail, en entier, ou demandez-en un nouveau à votre administrateur.';
    return;
  }
  $('form').addEventListener('submit', async function (e) {
    e.preventDefault();
    var msg = $('msg');
    msg.textContent = '';
    var a = $('pw1').value, b = $('pw2').value;
    if (a.length < 10) { msg.textContent = 'Le mot de passe doit comporter au moins 10 caractères.'; return; }
    if (a !== b) { msg.textContent = 'Les deux mots de passe ne sont pas identiques.'; return; }
    $('submit').disabled = true;
    var r = reset ? await window.SurveyApi.resetPasswordWithToken(token, a) : await window.SurveyApi.acceptInvitation(token, a);
    $('submit').disabled = false;
    if (!r.ok) {
      msg.textContent = r.status === 400 && r.code === 'LINK_INVALID' ? 'Ce lien est invalide, expiré ou déjà utilisé. Demandez un nouveau lien.'
        : r.status === 429 ? 'Trop de tentatives. Réessayez dans quelques minutes.'
        : (r.message || 'Impossible de valider.');
      return;
    }
    if (reset || !r.data.token) { location.replace('connexion.html?ready=1'); return; }
    window.SurveySession.save(r.data);
    location.replace(r.data.mfa_enrollment_required ? 'securite.html?obligatoire=1' : window.SurveySession.homeFor(r.data.account.role));
  });
})();
