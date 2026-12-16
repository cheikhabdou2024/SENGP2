/* Pilotage d'une campagne (administrateur) : cycle de vie (activer, pause, reprise, clôture), affectation des enquêteurs, zones et avancement.
 * Toutes les données viennent de l'API ; rien n'est injecté en HTML (textContent uniquement). Les boutons disponibles dépendent du statut RÉEL. */
(function () {
  'use strict';
  var Api = window.SurveyApi;
  var root = document.getElementById('pilot-body');
  var section = document.getElementById('pilotage');
  if (!root || !section) return;
  var id = new URLSearchParams(location.search).get('id') || '';
  if (!id) return;

  var BLOCKED = {
    questionnaire_not_published: "Aucun questionnaire publié n'est associé à la campagne.",
    period_missing: 'Les dates de début et de fin doivent être définies.',
    period_ended: 'La période de la campagne est déjà terminée.',
    target_missing: "L'objectif d'entretiens n'est pas défini.",
    no_active_assignment: 'Aucun enquêteur actif n\'est affecté à la campagne.',
    consent_confirmation_required: 'Confirmez que le texte de consentement est validé.',
    collection_disabled: "La collecte n'est pas ouverte sur ce service.",
  };
  var CODES = {
    INVALID_TRANSITION: "Cette action n'est pas possible dans l'état actuel de la campagne.",
    CAMPAIGN_CLOSED: 'La campagne est terminée : elle ne peut plus être modifiée.',
    INVESTIGATOR_NOT_ACTIVE: "Seul un enquêteur actif peut être affecté.",
    ZONE_EXISTS: 'Une zone de ce nom existe déjà.',
  };

  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined && text !== null) e.textContent = text; return e; }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function btn(label, cls, onClick) { var b = el('button', cls, label); b.type = 'button'; b.addEventListener('click', onClick); return b; }
  function when(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    return isNaN(d.getTime()) ? '—' : d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' }) + ' ' + d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  }
  function explain(r) {
    if (r.errors && r.errors.length) return r.errors.map(function (e) { return BLOCKED[e.field] || e.field; }).join(' ');
    return CODES[r.code] || r.message || 'Action impossible pour le moment.';
  }

  var state = { campaign: null, progress: null, assignments: [], zones: [], investigators: [], notice: '', error: '' };

  function load() {
    return Promise.all([Api.campaign(id), Api.campaignProgress(id), Api.campaignAssignments(id), Api.zones(), Api.investigators({ status: 'active', limit: 50 })]).then(function (rs) {
      if (!rs[0].ok) { section.hidden = true; return; }
      state.campaign = rs[0].data;
      state.progress = rs[1].ok ? rs[1].data : null;
      state.assignments = rs[2].ok ? rs[2].data : [];
      state.zones = rs[3].ok ? rs[3].data : [];
      state.investigators = rs[4].ok && rs[4].data ? rs[4].data.items || [] : [];
      section.hidden = false;
      render();
    });
  }

  function say(msg, isError) { state.notice = isError ? '' : msg; state.error = isError ? msg : ''; render(); }

  function act(action, body) {
    return Api.campaignAction(id, action, body).then(function (r) {
      if (!r.ok) { say(explain(r), true); return; }
      state.notice = 'Campagne mise à jour.'; state.error = '';
      return load().then(function () { if (window.location) window.location.reload(); });
    });
  }

  function renderActions(box) {
    var st = state.campaign.status;
    var row = el('div', 'pilot-actions');
    if (st === 'draft') {
      var label = el('label', 'fnote');
      var cb = document.createElement('input'); cb.type = 'checkbox'; cb.id = 'pilot-consent';
      label.appendChild(cb);
      label.appendChild(document.createTextNode(' Je confirme que le texte de consentement de ce questionnaire est validé juridiquement.'));
      box.appendChild(label);
      row.appendChild(btn('Activer la campagne', 'btn-orange', function () { act('activate', { consent_validated: cb.checked }); }));
    } else if (st === 'active') {
      row.appendChild(btn('Mettre en pause', 'btn-line', function () { act('pause'); }));
      row.appendChild(btn('Clôturer', 'btn-line', function () { if (window.confirm('Clôturer définitivement cette campagne ? Cette action est irréversible.')) act('close'); }));
    } else if (st === 'paused') {
      row.appendChild(btn('Reprendre', 'btn-orange', function () { act('resume'); }));
      row.appendChild(btn('Clôturer', 'btn-line', function () { if (window.confirm('Clôturer définitivement cette campagne ? Cette action est irréversible.')) act('close'); }));
    } else {
      box.appendChild(el('p', 'fnote', 'Campagne terminée : lecture seule.'));
    }
    if (row.firstChild) box.appendChild(row);
    if (st === 'paused') box.appendChild(el('p', 'fnote', 'En pause : les enquêteurs ne peuvent plus enregistrer d\'entretien ; rien n\'est perdu.'));
  }

  function renderTable(box) {
    var rows = state.progress ? state.progress.investigators : [];
    if (!rows.length) { box.appendChild(el('p', 'fnote', "Aucun enquêteur n'est affecté pour le moment.")); return; }
    var wrap = el('div', 'table-scroll');
    var t = el('table', 'teams');
    var head = el('tr');
    ['Enquêteur', 'Zone', 'Objectif', 'Fait', 'Dernière activité', ''].forEach(function (h) { head.appendChild(el('th', null, h)); });
    t.appendChild(head);
    rows.forEach(function (r) {
      var tr = el('tr');
      tr.appendChild(el('td', null, r.full_name + (r.status === 'ended' ? ' (retiré)' : '')));
      tr.appendChild(el('td', null, r.zone_name || '—'));
      tr.appendChild(el('td', null, r.target_interviews ? String(r.target_interviews) : '—'));
      tr.appendChild(el('td', null, String(r.interviews)));
      tr.appendChild(el('td', null, when(r.last_activity)));
      var c = el('td');
      if (r.status === 'active' && state.campaign.status !== 'closed') {
        c.appendChild(btn('Retirer', 'btn-line', function () {
          Api.endAssignment(id, r.assignment_id).then(function (x) { if (!x.ok) say(explain(x), true); else load(); });
        }));
      }
      tr.appendChild(c);
      t.appendChild(tr);
    });
    wrap.appendChild(t);
    box.appendChild(wrap);
  }

  function renderAssignForm(box) {
    if (state.campaign.status === 'closed') return;
    var assignedIds = {};
    state.assignments.forEach(function (a) { if (a.status === 'active') assignedIds[a.investigator_id] = true; });
    var available = state.investigators.filter(function (i) { return !assignedIds[i.id]; });
    box.appendChild(el('h3', 'pilot-h', 'Affecter un enquêteur'));
    if (!available.length) { box.appendChild(el('p', 'fnote', "Aucun enquêteur actif disponible. Créez d'abord des comptes d'enquêteurs.")); return; }
    var form = el('form', 'pilot-form');
    form.noValidate = true;
    var who = el('select', 'finput'); who.setAttribute('aria-label', 'Enquêteur');
    available.forEach(function (i) { var o = el('option', null, i.full_name); o.value = i.id; who.appendChild(o); });
    var zone = el('select', 'finput'); zone.setAttribute('aria-label', 'Zone');
    var none = el('option', null, 'Sans zone'); none.value = ''; zone.appendChild(none);
    state.zones.forEach(function (z) { var o = el('option', null, z.name); o.value = z.id; zone.appendChild(o); });
    var target = el('input', 'finput'); target.type = 'number'; target.min = '1'; target.placeholder = 'Objectif'; target.setAttribute('aria-label', "Objectif d'entretiens");
    var go = el('button', 'btn-orange'); go.type = 'submit'; go.textContent = 'Affecter';
    [who, zone, target, go].forEach(function (n) { form.appendChild(n); });
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var body = { investigator_id: who.value };
      if (zone.value) body.zone_id = zone.value;
      if (target.value) body.target_interviews = parseInt(target.value, 10);
      go.disabled = true;
      Api.assignInvestigator(id, body).then(function (r) { go.disabled = false; if (!r.ok) say(explain(r), true); else load(); });
    });
    box.appendChild(form);

    var zf = el('form', 'pilot-form');
    zf.noValidate = true;
    var zn = el('input', 'finput'); zn.type = 'text'; zn.maxLength = 120; zn.placeholder = 'Nouvelle zone (ex. Dakar-Plateau)'; zn.setAttribute('aria-label', 'Nom de la nouvelle zone');
    var zb = el('button', 'btn-line'); zb.type = 'submit'; zb.textContent = 'Créer la zone';
    zf.appendChild(zn); zf.appendChild(zb);
    zf.addEventListener('submit', function (e) {
      e.preventDefault();
      if (zn.value.trim().length < 2) return;
      Api.createZone({ name: zn.value.trim() }).then(function (r) { if (!r.ok) say(explain(r), true); else load(); });
    });
    box.appendChild(zf);
  }

  function render() {
    clear(root);
    if (state.error) { var e = el('p', 'ferr', state.error); e.setAttribute('role', 'alert'); root.appendChild(e); }
    if (state.notice) { var n = el('p', 'saved', state.notice); n.setAttribute('role', 'status'); root.appendChild(n); }
    renderActions(root);
    root.appendChild(el('h3', 'pilot-h', 'Enquêteurs affectés et avancement'));
    renderTable(root);
    renderAssignForm(root);
  }

  load();
})();
