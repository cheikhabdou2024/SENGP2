/* Profil du superviseur : fiche (GET /supervisors/:id) avec l'équipe rattachée en lecture seule, modification des informations
 * (PATCH /supervisors/:id : nom complet, e-mail, zone — jamais le rôle, le statut ni un rattachement), suspension / réactivation avec
 * confirmation (les enquêteurs rattachés ne sont jamais modifiés), réinitialisation du mot de passe (POST /accounts/:id/reset-password :
 * l'administrateur saisit le mot de passe provisoire ; rien n'est généré ni envoyé).
 * Aucune donnée dynamique n'est injectée en HTML (textContent uniquement). */
(function () {
  'use strict';
  var I = window.SurveyInvestigators;   // règles communes
  var S = window.SurveySupervisors;     // propre aux superviseurs
  var $ = function (id) { return document.getElementById(id); };
  var FIELDS = { name: 'f-name', email: 'f-email', zone: 'f-zone' };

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
    var f = S.loadError(res);
    $('contenu').setAttribute('aria-busy', 'false');
    $('load-state').hidden = true;
    $('detail').hidden = true;
    $('load-error-text').textContent = f.message;
    $('retry').hidden = f.kind === 'notfound';
    $('load-error').hidden = false;
    document.title = 'Superviseur introuvable · SEN GP Enquête';
  }

  function load() {
    var mine = ++seq;
    if (!I.isUuid(id)) { showFailure({ status: 404 }); return Promise.resolve(); }
    showLoading();
    return window.SurveyApi.supervisor(id).then(function (r) {
      if (mine !== seq) return;
      if (!r.ok) { showFailure(r); return; }
      current = r.data;
      render();
      loadZones();
      if (location.hash === '#mot-de-passe') openReset();
    });
  }

  // ---- Zones existantes (suggestions) ----
  function loadZones() {
    window.SurveyApi.supervisors({ limit: 1 }).then(function (r) {
      if (!r.ok) return;
      var dl = $('zones');
      clear(dl);
      (r.data.zones || []).forEach(function (z) { var o = document.createElement('option'); o.value = z; dl.appendChild(o); });
    });
  }

  // ---- Affichage de la fiche ----
  function render() {
    $('contenu').setAttribute('aria-busy', 'false');
    $('load-state').hidden = true;
    $('load-error').hidden = true;
    $('detail').hidden = false;
    document.title = current.full_name + ' · Profil du superviseur · SEN GP Enquête';
    $('p-name').textContent = current.full_name;
    $('p-email').textContent = current.email;
    setStatusPill($('p-status'), current.status);
    fillForm();
    renderTeam();
    renderSecurity();
  }
  function fillForm() {
    $('f-name').value = current.full_name;
    $('f-email').value = current.email;
    $('f-zone').value = current.zone || '';
    clearErrors();
  }

  // ---- Équipe rattachée (lecture seule : nom, zone, statut) ----
  function renderTeam() {
    var team = current.team;
    $('team-badge').textContent = S.teamLabel(team);
    $('team-breakdown').textContent = S.teamBreakdown(team);
    $('team-breakdown').hidden = !team.total;
    $('team-empty').hidden = team.total > 0;
    $('team-wrap').hidden = !team.total;
    var body = $('team-rows');
    clear(body);
    team.members.forEach(function (m) {
      var tr = document.createElement('tr');
      var who = document.createElement('td');
      who.setAttribute('data-label', 'Enquêteur');
      var av = document.createElement('span');
      av.className = 'inv-avatar sm';
      av.appendChild(icon('i-user'));
      who.appendChild(av);
      var link = document.createElement('a');
      link.className = 'inv-name';
      link.href = 'profil-enqueteur.html?id=' + encodeURIComponent(m.id);
      link.textContent = m.full_name;
      who.appendChild(link);
      tr.appendChild(who);
      var zone = document.createElement('td');
      zone.setAttribute('data-label', 'Zone');
      if (m.zone) { zone.appendChild(icon('i-pin')); var z = document.createElement('span'); z.textContent = m.zone; zone.appendChild(z); }
      else zone.textContent = '—';
      tr.appendChild(zone);
      var st = document.createElement('td');
      st.setAttribute('data-label', 'Statut');
      var pill = document.createElement('span');
      setStatusPill(pill, m.status);
      st.appendChild(pill);
      tr.appendChild(st);
      body.appendChild(tr);
    });
    var more = $('team-more');
    more.hidden = !team.truncated;
    more.textContent = team.truncated
      ? 'Affichage des ' + team.members.length + ' premiers enquêteurs sur ' + I.formatInt(team.total) + '. La liste complète se consulte dans la rubrique Enquêteurs.'
      : '';
  }
  function renderSecurity() {
    setStatusPill($('s-status'), current.status);
    var text = {
      active: 'Le compte est actif. Le superviseur peut se connecter, encadrer son équipe et suivre la collecte.',
      suspended: 'Le compte est suspendu. Le superviseur ne peut plus se connecter tant qu’il n’est pas réactivé. Ses enquêteurs restent rattachés.',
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
    var v = S.validateProfile({ name: $('f-name').value, email: $('f-email').value, zone: $('f-zone').value });
    if (!v.payload) {
      var firstBad = null;
      ['name', 'email', 'zone'].forEach(function (f) { if (v.errors[f]) { setError(f, v.errors[f]); if (!firstBad) firstBad = f; } });
      if (firstBad) $(FIELDS[firstBad]).focus();
      return;
    }
    // Le serveur ne reçoit que ce qui a réellement changé.
    var cur = { full_name: current.full_name, email: current.email, zone: current.zone };
    var diff = S.diffProfile(v.payload, cur);
    if (!diff) { setNotice('Aucune modification à enregistrer.'); return; }
    setSaving(true);
    window.SurveyApi.updateSupervisor(id, diff).then(function (r) {
      setSaving(false);
      if (!r.ok) {
        var err = S.saveError(r, 'update');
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
      ? 'Suspendre le compte de ' + current.full_name + ' ? Ses sessions seront fermées et il ne pourra plus se connecter. Ses enquêteurs restent rattachés et ne sont pas modifiés.'
      : 'Réactiver le compte de ' + current.full_name + ' ? Il pourra se reconnecter avec son mot de passe actuel. Ses rattachements ne changent pas.';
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
    window.SurveyApi.setSupervisorStatus(id, to).then(function (r) {
      statusBusy = false;
      $('s-confirm-ok').disabled = false;
      $('s-confirm-cancel').disabled = false;
      pendingStatus = null;
      $('s-confirm').hidden = true;
      if (!r.ok) {
        $('s-error').textContent = S.statusError(r);
        $('s-error').hidden = false;
        if (r.status === 404 || r.status === 409) load(); // état réel à l'écran
        return;
      }
      current = r.data;
      render();
      setNotice(to === 'suspended' ? 'Le compte est suspendu. Ses sessions ont été fermées ; ses enquêteurs restent rattachés et inchangés.' : 'Le compte est réactivé. Ses rattachements n’ont pas changé.');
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
        $('r-error').textContent = S.resetError(r);
        $('r-error').hidden = false;
        return;
      }
      closeReset();
      var d = $('r-done');
      d.textContent = 'Mot de passe réinitialisé. Les sessions du superviseur ont été fermées ; il devra définir un nouveau mot de passe à sa prochaine connexion. Aucun message ne lui a été envoyé : communiquez-lui le mot de passe provisoire par un canal sûr.';
      d.hidden = false;
    });
  });

  $('retry').addEventListener('click', function () { load(); });
  load();
})();
