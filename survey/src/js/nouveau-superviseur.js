/* Nouveau superviseur : formulaire (POST /supervisors, réservé à l'administrateur). Le rôle n'est JAMAIS envoyé : le serveur l'impose
 * (superviseur), et un superviseur n'a pas de superviseur : aucun champ de rattachement. Un seul champ « nom complet » (modèle réel).
 * Les zones proposées viennent des superviseurs existants. Aucun mot de passe n'est conservé après la création ; aucun message n'est
 * envoyé (aucun service d'envoi n'existe). */
(function () {
  'use strict';
  var I = window.SurveyInvestigators;
  var S = window.SurveySupervisors;
  var $ = function (id) { return document.getElementById(id); };
  var FIELDS = { name: 'f-name', email: 'f-email', zone: 'f-zone', 'password': 'f-password' };
  var saving = false;
  var created = null;

  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }

  function setError(field, msg) {
    var p = $('err-' + field);
    var input = $(FIELDS[field]);
    if (p) { p.textContent = msg || ''; p.hidden = !msg; }
    if (input) input.setAttribute('aria-invalid', msg ? 'true' : 'false');
  }
  function formError(msg) { $('form-error-text').textContent = msg || ''; $('form-error').hidden = !msg; }
  function clearErrors() { Object.keys(FIELDS).forEach(function (f) { setError(f, ''); }); formError(''); }
  Object.keys(FIELDS).forEach(function (f) {
    $(FIELDS[f]).addEventListener('input', function () { setError(f, ''); formError(''); });
  });

  // ---- Zones existantes (suggestions) ----
  function loadZones() {
    return window.SurveyApi.supervisors({ limit: 1 }).then(function (r) {
      if (!r.ok) return;
      var dl = $('zones');
      clear(dl);
      (r.data.zones || []).forEach(function (z) { var o = document.createElement('option'); o.value = z; dl.appendChild(o); });
    });
  }

  // ---- Mot de passe : afficher / masquer ----
  $('f-password-toggle').addEventListener('click', function () {
    var input = $('f-password');
    var show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    $('f-password-toggle').setAttribute('aria-pressed', show ? 'true' : 'false');
    $('f-password-toggle').setAttribute('aria-label', show ? 'Masquer le mot de passe' : 'Afficher le mot de passe');
  });

  function setSaving(on) {
    saving = on;
    $('save').disabled = on;
    $('save-label').textContent = on ? 'Création en cours…' : 'Créer le superviseur';
    $('form').setAttribute('aria-busy', on ? 'true' : 'false');
  }

  $('form').addEventListener('submit', function (e) {
    e.preventDefault();
    if (saving) return;
    clearErrors();
    var v = S.validateCreate({ name: $('f-name').value, email: $('f-email').value, zone: $('f-zone').value, password: $('f-password').value });
    if (!v.payload) {
      var firstBad = null;
      ['name', 'email', 'zone', 'password'].forEach(function (f) { if (v.errors[f]) { setError(f, v.errors[f]); if (!firstBad) firstBad = f; } });
      if (firstBad) $(FIELDS[firstBad]).focus();
      return;
    }
    setSaving(true);
    window.SurveyApi.createSupervisor(v.payload).then(function (r) {
      setSaving(false);
      if (!r.ok) {
        var err = S.saveError(r, 'create');
        if (err.field) { setError(err.field, err.message); $(FIELDS[err.field]).focus(); }
        else formError(err.message);
        return;
      }
      created = r.data;
      $('f-password').value = ''; // le mot de passe ne reste nulle part dans la page
      showDone();
    });
  });

  function showDone() {
    $('done-text').textContent = 'Le compte de ' + created.full_name + ' (' + created.email + ') a été créé avec le rôle Superviseur.';
    $('open-profile').href = 'profil-superviseur.html?id=' + encodeURIComponent(created.id);
    $('form').hidden = true;
    $('done').hidden = false;
    $('done').focus();
  }
  $('another').addEventListener('click', function () {
    created = null;
    $('form').reset();
    clearErrors();
    $('f-password').type = 'password';
    $('f-password-toggle').setAttribute('aria-pressed', 'false');
    $('done').hidden = true;
    $('form').hidden = false;
    loadZones();
    $('f-name').focus();
  });

  loadZones();
})();
