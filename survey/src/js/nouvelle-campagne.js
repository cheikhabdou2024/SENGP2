/* Création d'une campagne (formulaire) : charge les versions de questionnaire publiées, valide la saisie, envoie au serveur.
 * Le serveur revalide TOUTES les règles : les contrôles de cette page ne sont qu'une aide. La campagne est toujours créée en
 * brouillon ; son activation est une opération distincte. Aucune affectation d'équipe ici. */
(function () {
  'use strict';
  var C = window.SurveyCampaigns;
  var $ = function (id) { return document.getElementById(id); };

  var FIELDS = {
    name: 'f-name', description: 'f-description', starts_on: 'f-start', ends_on: 'f-end',
    questionnaire_id: 'f-questionnaire', target_interviews: 'f-target',
  };
  var state = { versions: null, load: 'loading', submitting: false, done: false, key: null };

  // ---- Clé d'idempotence : UNE par intention de création ----
  // Générée à l'ouverture du formulaire et conservée dans sessionStorage (propre à l'onglet, jamais de donnée personnelle) :
  // un nouvel essai après une réponse perdue — même après rechargement de la page — renvoie la MÊME clé, donc le serveur
  // restitue la campagne déjà créée au lieu de répondre « nom déjà utilisé ». Elle est renouvelée après un succès, et
  // après un refus du serveur qui la déclare inutilisable. Les erreurs de validation et les pannes la conservent.
  var KEY_STORE = 'survey.idem.campaign';
  function readKey() {
    try { var v = sessionStorage.getItem(KEY_STORE); return C.isIdempotencyKey(v) ? v : null; } catch (e) { return null; }
  }
  function freshKey() {
    var k = C.newIdempotencyKey();
    try { sessionStorage.setItem(KEY_STORE, k); } catch (e) { /* sans stockage : la clé reste en mémoire pour cette page */ }
    return k;
  }
  function dropKey() { try { sessionStorage.removeItem(KEY_STORE); } catch (e) { /* ignoré */ } }
  state.key = readKey() || freshKey();

  function show(el, on) { el.hidden = !on; }

  // ---- Erreurs de champ ----
  function setError(field, message) {
    var input = $(FIELDS[field]);
    var p = $('err-' + field);
    if (!input || !p) return;
    p.textContent = message || '';
    show(p, !!message);
    if (message) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid');
  }
  function clearErrors() {
    Object.keys(FIELDS).forEach(function (f) { setError(f, ''); });
    show($('form-error'), false);
  }
  function showGlobal(message) {
    $('form-error-text').textContent = message;
    show($('form-error'), true);
  }
  function focusFirst(errors) {
    var order = ['name', 'description', 'starts_on', 'ends_on', 'questionnaire_id', 'target_interviews'];
    for (var i = 0; i < order.length; i++) {
      if (errors[order[i]]) { $(FIELDS[order[i]]).focus(); return; }
    }
  }
  Object.keys(FIELDS).forEach(function (f) {
    var el = $(FIELDS[f]);
    var clear = function () { if (!state.submitting) { setError(f, ''); show($('form-error'), false); } };
    el.addEventListener('input', clear);
    el.addEventListener('change', clear);
  });

  // ---- Versions de questionnaire publiées ----
  function updateBadge() {
    var sel = $('f-questionnaire');
    var v = (state.versions || []).filter(function (x) { return x.id === sel.value; })[0];
    var badge = $('ver-badge');
    badge.textContent = v ? 'V' + v.version : '';
    show(badge, !!v);
  }
  $('f-questionnaire').addEventListener('change', updateBadge);

  function updateSave() {
    var ready = state.load === 'ready' && !state.submitting && !state.done;
    $('save').disabled = !ready;
  }

  function renderVersions() {
    var sel = $('f-questionnaire');
    while (sel.firstChild) sel.removeChild(sel.firstChild);
    var note = $('q-state');
    show($('q-retry'), false);
    if (state.load === 'loading') {
      sel.appendChild(new Option('Chargement des versions…', ''));
      sel.disabled = true;
    } else if (state.load === 'error') {
      sel.appendChild(new Option('Versions indisponibles', ''));
      sel.disabled = true;
      note.textContent = 'Impossible de charger les versions publiées. L’enregistrement est impossible tant qu’une version n’est pas sélectionnée.';
      show($('q-retry'), true);
    } else if (state.load === 'empty') {
      sel.appendChild(new Option('Aucun questionnaire publié disponible', ''));
      sel.disabled = true;
      note.textContent = 'Aucun questionnaire publié n’est disponible : une campagne ne peut pas être créée sans version publiée à associer.';
    } else {
      var list = state.versions;
      // Plusieurs versions : aucune n'est présélectionnée (jamais la plus récente à la place de l'utilisateur).
      // Une seule : elle est sélectionnée, visiblement, comme sur la maquette.
      if (list.length > 1) sel.appendChild(new Option('Sélectionnez une version publiée', ''));
      list.forEach(function (v) { sel.appendChild(new Option(C.versionLabel(v), v.id)); });
      sel.disabled = false;
      if (list.length === 1) sel.value = list[0].id;
      note.textContent = 'Seules les versions publiées sont proposées. La version choisie sera verrouillée dès que la campagne démarrera.';
    }
    updateBadge();
    updateSave();
  }

  function loadVersions() {
    state.load = 'loading';
    renderVersions();
    return window.SurveyApi.publishedQuestionnaires().then(function (r) {
      if (!r.ok) { state.versions = null; state.load = 'error'; }
      else if (!r.data || !r.data.length) { state.versions = []; state.load = 'empty'; }
      else { state.versions = r.data; state.load = 'ready'; }
      renderVersions();
    });
  }
  $('q-retry').addEventListener('click', function () { loadVersions(); });

  // ---- Soumission ----
  function values() {
    var t = $('f-target');
    return {
      name: $('f-name').value,
      description: $('f-description').value,
      starts_on: $('f-start').value,
      ends_on: $('f-end').value,
      questionnaire_id: $('f-questionnaire').value,
      target: t.value,
      targetBadInput: !!(t.validity && t.validity.badInput),
    };
  }

  function setBusy(on) {
    state.submitting = on;
    $('form').setAttribute('aria-busy', on ? 'true' : 'false');
    $('save-label').textContent = on ? 'Enregistrement…' : 'Enregistrer comme brouillon';
    updateSave();
  }

  $('form').addEventListener('submit', function (e) {
    e.preventDefault();
    // Double clic, touche Entrée répétée, campagne déjà créée : une seule requête part.
    if (state.submitting || state.done) return;
    clearErrors();
    var check = C.validateForm(values(), state.versions);
    if (!check.payload) {
      Object.keys(check.errors).forEach(function (f) { setError(f, check.errors[f]); });
      showGlobal('Corrigez les champs signalés avant d’enregistrer.');
      focusFirst(check.errors);
      return;
    }
    setBusy(true);
    window.SurveyApi.createCampaign(check.payload, state.key).then(function (r) {
      setBusy(false);
      if (r.ok) { dropKey(); success(r.data); return; }
      var err = C.serverError(r);
      if (err.renewKey) state.key = freshKey(); // le serveur ne l'acceptera plus pour ce contenu : une nouvelle demande, une nouvelle clé
      if (err.field) { setError(err.field, err.message); showGlobal('La campagne n’a pas été créée. Corrigez le champ signalé.'); $(FIELDS[err.field]).focus(); }
      else showGlobal(err.message);
      if (err.field === 'questionnaire_id') loadVersions(); // la liste a peut-être changé : on la rafraîchit sans rien présélectionner
    });
  });

  function success(c) {
    state.done = true;
    updateSave();
    var ver = c.questionnaire_version ? ' avec le questionnaire en version ' + c.questionnaire_version : '';
    $('done-text').textContent = '« ' + c.name + ' » a été enregistrée en brouillon' + ver + '.';
    show($('form'), false);
    show($('done'), true);
    $('done').focus();
  }

  $('another').addEventListener('click', function () {
    state.done = false;
    state.key = freshKey(); // nouvelle intention de création : nouvelle clé
    ['f-name', 'f-description', 'f-start', 'f-end', 'f-target'].forEach(function (id) { $(id).value = ''; });
    clearErrors();
    show($('done'), false);
    show($('form'), true);
    renderVersions();
    $('f-name').focus();
  });

  loadVersions();
})();
