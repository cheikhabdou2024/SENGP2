/* Détail d'une campagne : lecture par l'API Enquête (GET /campaigns/:id, réservée à l'administrateur) et modification de
 * l'objectif de collecte (PATCH /campaigns/:id/target, brouillon seulement, revalidée et journalisée par le serveur).
 * Tous les volumes viennent d'agrégats serveur. Aucune donnée dynamique n'est injectée en HTML (textContent uniquement). */
(function () {
  'use strict';
  var C = window.SurveyCampaigns;
  var $ = function (id) { return document.getElementById(id); };

  var campaignId = new URLSearchParams(location.search).get('id') || '';
  var current = null;   // dernière réponse valide
  var seq = 0;          // ignore les réponses périmées
  var saving = false;   // protection contre la double soumission

  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function icon(id) {
    var NS = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'ic');
    svg.setAttribute('aria-hidden', 'true');
    var use = document.createElementNS(NS, 'use');
    use.setAttribute('href', 'img/icons.svg#' + id);
    svg.appendChild(use);
    return svg;
  }
  function setStatus(node, st) {
    clear(node);
    node.className = 'status ' + st.cls;
    node.appendChild(icon(st.icon));
    var t = document.createElement('span');
    t.textContent = st.label;
    node.appendChild(t);
  }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }

  // ---- États : chargement, introuvable / erreur, données ----
  function showLoading() {
    $('contenu').setAttribute('aria-busy', 'true');
    $('load-state').hidden = false;
    $('load-state').textContent = 'Chargement de la campagne…';
    $('load-error').hidden = true;
    $('detail').hidden = true;
  }
  function showFailure(res) {
    var f = C.loadError(res);
    $('contenu').setAttribute('aria-busy', 'false');
    $('load-state').hidden = true;
    $('detail').hidden = true;
    $('load-error-text').textContent = f.message;
    // Campagne introuvable : un nouvel essai ne servirait à rien, on renvoie à la liste.
    $('retry').hidden = f.kind === 'notfound';
    $('load-error').hidden = false;
    document.title = 'Campagne introuvable · SEN GP Enquête';
  }

  function load() {
    var mine = ++seq;
    if (!C.isUuid(campaignId)) { showFailure({ status: 404 }); return Promise.resolve(); }
    showLoading();
    return window.SurveyApi.campaign(campaignId).then(function (r) {
      if (mine !== seq) return;
      if (!r.ok) { showFailure(r); return; }
      current = r.data;
      render();
    });
  }

  // ---- Affichage (toutes les valeurs viennent de `current`) ----
  function render() {
    var v = C.detailView(current);
    $('contenu').setAttribute('aria-busy', 'false');
    $('load-state').hidden = true;
    $('load-error').hidden = true;
    $('detail').hidden = false;
    document.title = current.name + ' · SEN GP Enquête';

    $('camp-name').textContent = current.name;
    $('camp-desc').textContent = v.description;
    setStatus($('camp-status'), v.status);
    // Message d'information seulement pour un VRAI brouillon : jamais présenté comme actif tant que la base ne le confirme pas.
    $('draft-note').hidden = current.status !== 'draft';

    $('kpi-interviews').textContent = v.interviews;
    $('kpi-target').textContent = v.target;
    $('kpi-target').className = 'kpi-val' + (v.hasTarget ? '' : ' is-na');
    $('kpi-progress').textContent = v.progress.label;
    $('kpi-progress').className = 'kpi-val' + (v.progress.defined ? '' : ' is-na');
    $('kpi-progress-detail').textContent = v.progress.detail;
    var bar = $('kpi-bar');
    bar.hidden = !v.progress.defined;
    if (v.progress.defined) bar.setAttribute('aria-valuenow', String(Math.min(100, v.progress.percent)));
    else bar.removeAttribute('aria-valuenow');
    bar.setAttribute('aria-valuetext', v.progress.label + ' — ' + v.progress.detail);
    $('kpi-bar-fill').style.width = v.progress.bar + '%';
    $('kpi-quest').textContent = '';
    if (v.questionnaire) {
      $('kpi-quest').appendChild(el('span', 'q-title', v.questionnaire.title));
      $('kpi-quest').appendChild(document.createTextNode(' '));
      $('kpi-quest').appendChild(el('span', 'ver-pill', v.questionnaire.version));
    } else {
      $('kpi-quest').textContent = 'Aucun questionnaire associé';
    }

    $('i-desc').textContent = v.description;
    $('i-start').textContent = v.start;
    $('i-end').textContent = v.end;
    setStatus($('i-status'), v.status);
    $('i-quest').textContent = v.questionnaire ? v.questionnaire.title : 'Aucun questionnaire associé';
    $('i-version').textContent = v.questionnaire ? v.questionnaire.version : '—';

    $('follow-empty').hidden = v.hasInterviews;
    $('follow-data').hidden = !v.hasInterviews;
    $('follow-text').textContent = v.hasInterviews ? v.progress.detail : '';

    $('t-value').textContent = v.target;
    $('t-value').className = v.hasTarget ? '' : 'is-na';
    $('t-unit').hidden = !v.hasTarget;
    $('t-note').lastChild.textContent = v.targetNote;
    $('t-edit').hidden = !v.editable;
    if (!v.editable) closeForm(false);

    var a = $('assoc');
    clear(a);
    if (v.questionnaire) {
      var ico = el('span', 'assoc-ico');
      ico.appendChild(icon('i-doc'));
      a.appendChild(ico);
      var body = el('div', 'assoc-body');
      body.appendChild(el('b', '', v.questionnaire.title));
      body.appendChild(el('span', 'ver-pill', v.questionnaire.version));
      body.appendChild(el('p', 'fnote', v.questionnaire.note));
      a.appendChild(body);
    } else {
      a.appendChild(el('p', 'fnote', 'Aucun questionnaire n’est associé à cette campagne.'));
    }
  }

  // ---- Modification de l'objectif ----
  function showSaved(msg) {
    var s = $('t-saved');
    s.textContent = msg || '';
    s.hidden = !msg;
  }
  function showError(msg) {
    var e = $('t-error');
    e.textContent = msg || '';
    e.hidden = !msg;
    $('t-input').setAttribute('aria-invalid', msg ? 'true' : 'false');
  }
  function openForm() {
    if (!current || !C.detailView(current).editable) return;
    showSaved('');
    showError('');
    $('t-input').value = current.target_interviews == null ? '' : String(current.target_interviews);
    $('t-form').hidden = false;
    $('t-edit').hidden = true;
    $('t-edit').setAttribute('aria-expanded', 'true');
    $('t-input').focus();
  }
  function closeForm(refocus) {
    if (saving) return;
    $('t-form').hidden = true;
    showError('');
    $('t-edit').setAttribute('aria-expanded', 'false');
    if (current && C.detailView(current).editable) {
      $('t-edit').hidden = false;
      if (refocus) $('t-edit').focus();
    }
  }
  function setSaving(on) {
    saving = on;
    $('t-save').disabled = on;
    $('t-cancel').disabled = on;
    $('t-input').readOnly = on;
    $('t-save-label').textContent = on ? 'Enregistrement…' : 'Enregistrer';
    $('t-form').setAttribute('aria-busy', on ? 'true' : 'false');
  }

  $('t-edit').addEventListener('click', openForm);
  $('t-cancel').addEventListener('click', function () { closeForm(true); });
  $('t-form').addEventListener('keydown', function (e) { if (e.key === 'Escape') { e.stopPropagation(); closeForm(true); } });
  $('t-input').addEventListener('input', function () { showError(''); });

  $('t-form').addEventListener('submit', function (e) {
    e.preventDefault();
    if (saving) return;
    var input = $('t-input');
    var p = C.parseTarget(input.value, input.validity && input.validity.badInput);
    if (!p.ok) { showError(p.error); input.focus(); return; }
    if (p.value === (current.target_interviews == null ? null : current.target_interviews)) {
      showError('');
      closeForm(true);
      showSaved('Aucun changement : l’objectif est resté le même.');
      return;
    }
    showError('');
    setSaving(true);
    window.SurveyApi.updateCampaignTarget(campaignId, p.value).then(function (r) {
      setSaving(false);
      if (!r.ok) {
        showError(C.targetError(r));
        // Verrouillé ou supprimé entre-temps : on recharge l'état réel (le formulaire se ferme si la campagne n'est plus un brouillon).
        if (r.status === 409 || r.status === 404) load().then(function () { if (!$('t-form').hidden) return; showError(''); showSaved(C.targetError(r)); });
        else input.focus();
        return;
      }
      current = r.data; // indicateurs recalculés par le serveur
      render();
      closeForm(true);
      showSaved(p.value === null ? 'Objectif retiré. Les indicateurs ont été mis à jour.' : 'Objectif enregistré. Les indicateurs ont été mis à jour.');
    });
  });

  $('retry').addEventListener('click', function () { load(); });
  load();
})();
