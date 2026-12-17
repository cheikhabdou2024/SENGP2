/* Nouvel enquêteur : formulaire (POST /investigators, réservé à l'administrateur). Le rôle n'est JAMAIS envoyé : le serveur l'impose.
 * Les superviseurs proposés viennent de GET /accounts (rôle supervisor ET statut actif) ; les zones, des enquêteurs existants.
 * Aucun mot de passe n'est conservé après la création ; aucun message n'est envoyé à l'enquêteur (aucun service d'envoi n'existe). */
(function () {
  'use strict';
  var I = window.SurveyInvestigators;
  var $ = function (id) { return document.getElementById(id); };
  var FIELDS = { first: 'f-first', last: 'f-last', email: 'f-email', zone: 'f-zone', supervisor_id: 'f-supervisor', 'password': 'f-password' };
  var saving = false;
  var created = null;

  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function opt(value, label, disabled) {
    var o = document.createElement('option');
    o.value = value;
    o.textContent = label;
    if (disabled) o.disabled = true;
    return o;
  }

  // ---- Erreurs ----
  function setError(field, msg) {
    var p = $('err-' + field);
    var input = $(FIELDS[field]);
    if (p) { p.textContent = msg || ''; p.hidden = !msg; }
    if (input) input.setAttribute('aria-invalid', msg ? 'true' : 'false');
  }
  function clearErrors() { Object.keys(FIELDS).forEach(function (f) { setError(f, ''); }); formError(''); }
  function formError(msg) {
    $('form-error-text').textContent = msg || '';
    $('form-error').hidden = !msg;
  }
  Object.keys(FIELDS).forEach(function (f) {
    var input = $(FIELDS[f]);
    input.addEventListener('input', function () { setError(f, ''); formError(''); });
    input.addEventListener('change', function () { setError(f, ''); });
  });

  // ---- Superviseurs actifs ----
  function loadSupervisors() {
    var sel = $('f-supervisor');
    sel.disabled = true;
    clear(sel);
    sel.appendChild(opt('', 'Chargement des superviseurs…'));
    $('sup-retry').hidden = true;
    return window.SurveyApi.accounts().then(function (r) {
      clear(sel);
      if (!r.ok) {
        sel.appendChild(opt('', 'Superviseurs indisponibles'));
        $('sup-help').textContent = 'La liste des superviseurs n’a pas pu être chargée. Le rattachement est facultatif : vous pouvez créer l’enquêteur et le rattacher plus tard depuis sa fiche.';
        $('sup-retry').hidden = false;
        return;
      }
      var sups = I.activeSupervisors(r.data);
      sel.appendChild(opt('', 'Aucun superviseur'));
      sups.forEach(function (s) { sel.appendChild(opt(s.id, s.full_name + ' — Actif')); });
      sel.disabled = false;
      $('sup-help').textContent = sups.length
        ? 'Vous pourrez rattacher cet enquêteur à un superviseur actif.'
        : 'Aucun superviseur actif pour l’instant : l’enquêteur sera créé sans superviseur.';
    });
  }
  $('sup-retry').addEventListener('click', loadSupervisors);

  // ---- Zones existantes (suggestions) ----
  function loadZones() {
    return window.SurveyApi.investigators({ limit: 1 }).then(function (r) {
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

  // ---- Soumission ----
  function values() {
    return {
      first: $('f-first').value, last: $('f-last').value, email: $('f-email').value, zone: $('f-zone').value,
      supervisor_id: $('f-supervisor').value, password: $('f-password').value,
    };
  }
  function setSaving(on) {
    saving = on;
    $('save').disabled = on;
    $('save-label').textContent = on ? 'Création en cours…' : 'Créer l’enquêteur';
    $('form').setAttribute('aria-busy', on ? 'true' : 'false');
  }

  $('form').addEventListener('submit', function (e) {
    e.preventDefault();
    if (saving) return;
    clearErrors();
    var v = I.validateCreate(values());
    if (!v.payload) {
      var order = ['first', 'last', 'email', 'zone', 'supervisor_id', 'password'];
      var firstBad = null;
      order.forEach(function (f) { if (v.errors[f]) { setError(f, v.errors[f]); if (!firstBad) firstBad = f; } });
      if (firstBad) $(FIELDS[firstBad]).focus();
      return;
    }
    setSaving(true);
    window.SurveyApi.createInvestigator(v.payload).then(function (r) {
      setSaving(false);
      if (!r.ok) {
        var err = I.saveError(r, 'create');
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
    $('done-text').textContent = 'Le compte de ' + created.full_name + ' (' + created.email + ') a été créé avec le rôle Enquêteur.';
    $('open-profile').href = 'profil-enqueteur.html?id=' + encodeURIComponent(created.id);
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
    $('f-first').focus();
  });

  loadSupervisors();
  loadZones();
})();
