/* Profil de l'enquêteur : fiche (GET /investigators/:id), modification des informations (PATCH /investigators/:id : nom, e-mail, zone,
 * superviseur — jamais le rôle), suspension / réactivation avec confirmation, réinitialisation du mot de passe
 * (POST /accounts/:id/reset-password : l'administrateur saisit le mot de passe provisoire ; rien n'est généré ni envoyé).
 * Aucune donnée dynamique n'est injectée en HTML (textContent uniquement). */
(function () {
  'use strict';
  var I = window.SurveyInvestigators;
  var $ = function (id) { return document.getElementById(id); };
  var FIELDS = { first: 'f-first', last: 'f-last', email: 'f-email', zone: 'f-zone', supervisor_id: 'f-supervisor' };

  var id = new URLSearchParams(location.search).get('id') || '';
  var current = null;      // fiche chargée
  var supervisors = null;  // superviseurs actifs (null = non chargés)
  var seq = 0;
  var saving = false, statusBusy = false, resetBusy = false;
  var pendingStatus = null;

  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function icon(name) {
    var NS = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'ic');
    svg.setAttribute('aria-hidden', 'true');
    var use = document.createElementNS(NS, 'use');
    use.setAttribute('href', 'img/icons.svg#' + name);
    svg.appendChild(use);
    return svg;
  }
  function opt(value, label, disabled) {
    var o = document.createElement('option');
    o.value = value;
    o.textContent = label;
    if (disabled) o.disabled = true;
    return o;
  }
  function setStatusPill(node, status) {
    var st = I.statusInfo(status);
    clear(node);
    node.className = 'status ' + st.cls;
    var dot = document.createElement('span');
    dot.className = 'dot';
    node.appendChild(dot);
    var t = document.createElement('span');
    t.textContent = st.label;
    node.appendChild(t);
  }
  function setNotice(msg) { var n = $('notice'); n.textContent = msg || ''; n.hidden = !msg; }

  // ---- États : chargement, introuvable / erreur, données ----
  function showLoading() {
    $('contenu').setAttribute('aria-busy', 'true');
    $('load-state').hidden = false;
    $('load-error').hidden = true;
    $('detail').hidden = true;
  }
  function showFailure(res) {
    var f = I.loadError(res);
    $('contenu').setAttribute('aria-busy', 'false');
    $('load-state').hidden = true;
    $('detail').hidden = true;
    $('load-error-text').textContent = f.message;
    $('retry').hidden = f.kind === 'notfound';
    $('load-error').hidden = false;
    document.title = 'Enquêteur introuvable · SEN GP Enquête';
  }

  function load() {
    var mine = ++seq;
    if (!I.isUuid(id)) { showFailure({ status: 404 }); return Promise.resolve(); }
    showLoading();
    return window.SurveyApi.investigator(id).then(function (r) {
      if (mine !== seq) return;
      if (!r.ok) { showFailure(r); return; }
      current = r.data;
      render();
      loadChoices();
      if (location.hash === '#mot-de-passe') openReset();
    });
  }

  // ---- Choix : superviseurs actifs et zones existantes ----
  function loadChoices() {
    $('sup-retry').hidden = true;
    var sel = $('f-supervisor');
    sel.disabled = true;
    window.SurveyApi.accounts().then(function (r) {
      supervisors = r.ok ? I.activeSupervisors(r.data) : null;
      $('sup-retry').hidden = r.ok;
      renderSupervisorSelect(!r.ok);
    });
    window.SurveyApi.investigators({ limit: 1 }).then(function (r) {
      if (!r.ok) return;
      var dl = $('zones');
      clear(dl);
      (r.data.zones || []).forEach(function (z) { var o = document.createElement('option'); o.value = z; dl.appendChild(o); });
    });
  }
  $('sup-retry').addEventListener('click', loadChoices);

  function renderSupervisorSelect(failed) {
    var sel = $('f-supervisor');
    clear(sel);
    var cur = current && current.supervisor;
    sel.appendChild(opt('', 'Aucun superviseur'));
    var list = supervisors || [];
    var seen = false;
    list.forEach(function (s) {
      if (cur && s.id === cur.id) seen = true;
      sel.appendChild(opt(s.id, s.full_name + ' — Actif'));
    });
    // Rattachement actuel à un superviseur qui n'est plus actif : il reste visible (et peut être conservé), mais jamais proposé aux autres.
    if (cur && !seen) sel.appendChild(opt(cur.id, cur.full_name + ' — ' + I.statusInfo(cur.status).label + ' (rattachement actuel)'));
    sel.value = cur ? cur.id : '';
    sel.disabled = !!failed;
    if (failed) sel.title = 'Liste des superviseurs indisponible';
  }

  // ---- Affichage de la fiche ----
  function render() {
    $('contenu').setAttribute('aria-busy', 'false');
    $('load-state').hidden = true;
    $('load-error').hidden = true;
    $('detail').hidden = false;
    document.title = current.full_name + ' · Profil de l’enquêteur · SEN GP Enquête';
    $('p-name').textContent = current.full_name;
    $('p-email').textContent = current.email;
    setStatusPill($('p-status'), current.status);
    fillForm();
    renderSecurity();
  }
  function fillForm() {
    var n = I.splitName(current.full_name);
    $('f-first').value = n.first;
    $('f-last').value = n.last;
    $('f-email').value = current.email;
    $('f-zone').value = current.zone || '';
    renderSupervisorSelect(false);
    if (supervisors === null) $('f-supervisor').disabled = true;
    clearErrors();
  }
  function renderSecurity() {
    setStatusPill($('s-status'), current.status);
    var text = {
      active: 'Le compte est actif. L’enquêteur peut se connecter et participer aux opérations de collecte.',
      suspended: 'Le compte est suspendu. L’enquêteur ne peut plus se connecter tant qu’il n’est pas réactivé.',
      disabled: 'Le compte est désactivé. Il ne peut être ni suspendu ni réactivé depuis cet écran.',
    };
    $('s-text').textContent = text[current.status] || '';
    var btn = $('s-toggle');
    btn.hidden = current.status === 'disabled';
    var suspend = current.status === 'active';
    btn.className = 'btn-line wide' + (suspend ? ' warn' : '');
    $('s-toggle-label').textContent = suspend ? 'Suspendre le compte' : 'Réactiver le compte';
    closeStatusConfirm(true);
    $('s-error').hidden = true;
  }

  // ---- Formulaire d'informations ----
  function setError(field, msg) {
    var p = $('err-' + field);
    var input = $(FIELDS[field]);
    if (p) { p.textContent = msg || ''; p.hidden = !msg; }
    if (input) input.setAttribute('aria-invalid', msg ? 'true' : 'false');
  }
  function formError(msg) { $('form-error-text').textContent = msg || ''; $('form-error').hidden = !msg; }
  function clearErrors() { Object.keys(FIELDS).forEach(function (f) { setError(f, ''); }); formError(''); }
  Object.keys(FIELDS).forEach(function (f) { $(FIELDS[f]).addEventListener('input', function () { setError(f, ''); formError(''); }); });

  function setSaving(on) {
    saving = on;
    $('save').disabled = on;
    $('cancel').disabled = on;
    $('save-label').textContent = on ? 'Enregistrement…' : 'Enregistrer les modifications';
    $('form').setAttribute('aria-busy', on ? 'true' : 'false');
  }
  $('cancel').addEventListener('click', function () { if (!saving && current) { fillForm(); setNotice(''); } });

  $('form').addEventListener('submit', function (e) {
    e.preventDefault();
    if (saving || !current) return;
    clearErrors();
    setNotice('');
    var v = I.validateProfile({
      first: $('f-first').value, last: $('f-last').value, email: $('f-email').value, zone: $('f-zone').value, supervisor_id: $('f-supervisor').value,
    });
    if (!v.payload) {
      var firstBad = null;
      ['first', 'last', 'email', 'zone', 'supervisor_id'].forEach(function (f) { if (v.errors[f]) { setError(f, v.errors[f]); if (!firstBad) firstBad = f; } });
      if (firstBad) $(FIELDS[firstBad]).focus();
      return;
    }
    // Le serveur ne reçoit que ce qui a réellement changé (le rattachement inchangé n'est pas revalidé ni journalisé).
    var cur = { full_name: current.full_name, email: current.email, zone: current.zone, supervisor_id: current.supervisor_id };
    var diff = I.diffProfile(v.payload, cur);
    if (!diff) { setNotice('Aucune modification à enregistrer.'); return; }
    setSaving(true);
    window.SurveyApi.updateInvestigator(id, diff).then(function (r) {
      setSaving(false);
      if (!r.ok) {
        var err = I.saveError(r, 'update');
        if (err.field) { setError(err.field, err.message); $(FIELDS[err.field]).focus(); }
        else formError(err.message);
        if (r.status === 404) load();
        return;
      }
      current = r.data;
      render();
      setNotice('Modifications enregistrées.');
    });
  });

  // ---- Suspension / réactivation (avec confirmation) ----
  function closeStatusConfirm(silent) {
    if (statusBusy) return;
    pendingStatus = null;
    $('s-confirm').hidden = true;
    if (!silent) $('s-toggle').focus();
  }
  $('s-toggle').addEventListener('click', function () {
    if (!current || current.status === 'disabled') return;
    pendingStatus = current.status === 'active' ? 'suspended' : 'active';
    var suspend = pendingStatus === 'suspended';
    $('s-error').hidden = true;
    setNotice('');
    $('s-confirm-title').textContent = suspend
      ? 'Suspendre le compte de ' + current.full_name + ' ? Ses sessions seront fermées et il ne pourra plus se connecter.'
      : 'Réactiver le compte de ' + current.full_name + ' ? Il pourra se reconnecter avec son mot de passe actuel.';
    $('s-confirm-ok-label').textContent = suspend ? 'Suspendre' : 'Réactiver';
    $('s-confirm').hidden = false;
    $('s-confirm').focus();
  });
  $('s-confirm-cancel').addEventListener('click', function () { closeStatusConfirm(false); });
  $('s-confirm-ok').addEventListener('click', function () {
    if (statusBusy || !pendingStatus) return;
    var to = pendingStatus;
    statusBusy = true;
    $('s-confirm-ok').disabled = true;
    $('s-confirm-cancel').disabled = true;
    $('s-confirm-ok-label').textContent = 'En cours…';
    window.SurveyApi.setInvestigatorStatus(id, to).then(function (r) {
      statusBusy = false;
      $('s-confirm-ok').disabled = false;
      $('s-confirm-cancel').disabled = false;
      pendingStatus = null;
      $('s-confirm').hidden = true;
      if (!r.ok) {
        $('s-error').textContent = I.statusError(r);
        $('s-error').hidden = false;
        if (r.status === 404 || r.status === 409) load(); // état réel à l'écran
        return;
      }
      current = r.data;
      render();
      setNotice(to === 'suspended' ? 'Le compte est suspendu. Les sessions de l’enquêteur ont été fermées.' : 'Le compte est réactivé.');
    });
  });

  // ---- Réinitialisation du mot de passe ----
  function openReset() {
    if (!current) return;
    $('r-done').hidden = true;
    $('r-error').hidden = true;
    $('r-form').hidden = false;
    $('r-open').setAttribute('aria-expanded', 'true');
    $('r-password').focus();
  }
  function closeReset() {
    if (resetBusy) return;
    $('r-form').hidden = true;
    $('r-password').value = '';
    $('r-password').type = 'password';
    $('r-toggle').setAttribute('aria-pressed', 'false');
    $('r-error').hidden = true;
    $('r-open').setAttribute('aria-expanded', 'false');
  }
  $('r-open').addEventListener('click', openReset);
  $('r-cancel').addEventListener('click', function () { closeReset(); $('r-open').focus(); });
  $('r-form').addEventListener('keydown', function (e) { if (e.key === 'Escape') { e.stopPropagation(); closeReset(); $('r-open').focus(); } });
  $('r-password').addEventListener('input', function () { $('r-error').hidden = true; });
  $('r-toggle').addEventListener('click', function () {
    var input = $('r-password');
    var show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    $('r-toggle').setAttribute('aria-pressed', show ? 'true' : 'false');
    $('r-toggle').setAttribute('aria-label', show ? 'Masquer le mot de passe' : 'Afficher le mot de passe');
  });
  $('r-form').addEventListener('submit', function (e) {
    e.preventDefault();
    if (resetBusy || !current) return;
    var pw = $('r-password').value;
    var pe = I.passwordError(pw);
    if (pe) { $('r-error').textContent = pe; $('r-error').hidden = false; $('r-password').focus(); return; }
    resetBusy = true;
    $('r-save').disabled = true;
    $('r-cancel').disabled = true;
    $('r-save-label').textContent = 'Réinitialisation…';
    window.SurveyApi.resetPassword(id, pw).then(function (r) {
      resetBusy = false;
      $('r-save').disabled = false;
      $('r-cancel').disabled = false;
      $('r-save-label').textContent = 'Réinitialiser';
      if (!r.ok) {
        $('r-error').textContent = I.resetError(r);
        $('r-error').hidden = false;
        return;
      }
      closeReset();
      var d = $('r-done');
      d.textContent = 'Mot de passe réinitialisé. Les sessions de l’enquêteur ont été fermées ; il devra définir un nouveau mot de passe à sa prochaine connexion. Aucun message ne lui a été envoyé : communiquez-lui le mot de passe provisoire par un canal sûr.';
      d.hidden = false;
    });
  });

  $('retry').addEventListener('click', function () { load(); });
  load();
})();
