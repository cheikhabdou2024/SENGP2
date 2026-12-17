/* Sécurité du compte : activation / désactivation de la vérification en deux étapes (TOTP), affichage unique des codes de secours.
 * Aucune donnée de l'API n'est injectée en HTML (textContent seulement). */
(function () {
  'use strict';
  var Api = window.SurveyApi;
  var $ = function (id) { return document.getElementById(id); };
  var session = window.SurveySession.load();
  if (!session) return;
  var required = false;
  var codesShown = false;

  $('back').setAttribute('href', window.SurveySession.homeFor(session.account.role));
  if (/obligatoire=1/.test(location.search)) $('required-note').hidden = false;

  function show(which) { ['off', 'setup', 'codes', 'on'].forEach(function (id) { $(id).hidden = id !== which; }); }
  function say(t) { $('msg').textContent = t || ''; }

  function refresh() {
    Api.mfaStatus().then(function (r) {
      if (!r.ok) { $('state').textContent = r.message || 'Chargement impossible.'; return; }
      required = r.data.required;
      $('state').textContent = '';
      if (codesShown) return;
      if (r.data.enabled) {
        $('left').textContent = String(r.data.recovery_codes_left);
        $('disable-box').hidden = required;
        $('locked-note').hidden = !required;
        $('required-note').hidden = true;
        show('on');
        if (/obligatoire=1/.test(location.search)) location.replace(window.SurveySession.homeFor(session.account.role));
      } else {
        $('required-note').hidden = !required;
        show('off');
      }
    });
  }

  $('begin').addEventListener('click', function () {
    say('');
    Api.mfaBegin().then(function (r) {
      if (!r.ok) { say(r.message || 'Activation impossible.'); return; }
      $('secret').textContent = r.data.secret.replace(/(.{4})/g, '$1 ').trim();
      $('uri').setAttribute('href', r.data.otpauth_uri);
      show('setup');
      $('code').focus();
    });
  });

  $('confirm-form').addEventListener('submit', function (e) {
    e.preventDefault();
    say('');
    Api.mfaConfirm($('code').value.trim()).then(function (r) {
      if (!r.ok) { say(r.status === 429 ? 'Trop de codes erronés. Réessayez dans 15 minutes.' : 'Code incorrect. Vérifiez l\'heure de votre téléphone et réessayez.'); return; }
      codesShown = true;
      var ul = $('code-list');
      while (ul.firstChild) ul.removeChild(ul.firstChild);
      r.data.recovery_codes.forEach(function (c) { var li = document.createElement('li'); li.textContent = c; ul.appendChild(li); });
      $('secret').textContent = '';
      show('codes');
    });
  });

  $('done').addEventListener('click', function () {
    codesShown = false;
    var ul = $('code-list');
    while (ul.firstChild) ul.removeChild(ul.firstChild);
    // La session en cours reste valable ; la prochaine connexion demandera le code.
    location.replace(window.SurveySession.homeFor(session.account.role));
  });

  $('disable-form').addEventListener('submit', function (e) {
    e.preventDefault();
    say('');
    Api.mfaDisable($('d-pw').value, $('d-code').value.trim()).then(function (r) {
      if (!r.ok) { say(r.status === 401 ? 'Mot de passe ou code incorrect.' : (r.message || 'Désactivation impossible.')); return; }
      window.SurveySession.clear();
      location.replace('connexion.html');
    });
  });

  refresh();
})();
