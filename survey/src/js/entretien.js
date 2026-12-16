/* SEN GP Survey : écran d'entretien (l'enquêteur pose les questions et saisit les réponses).
 * Parcours : identité du répondant -> consentement -> questions A, B, C -> relecture -> envoi -> confirmation.
 * Les questions viennent du schéma versionné reçu du serveur ; rien n'est codé en dur ici.
 * Phase 2 (hors ligne) : brouillon chiffré enregistré sur l'appareil et repris après une fermeture ; questionnaire mis en cache ;
 * entretien terminé mais non envoyé (réseau, campagne en pause...) conservé chiffré puis envoyé automatiquement (voir offline.js). */
(function () {
  'use strict';

  var Engine = window.SurveyEngine;
  var Flow = window.SurveyFlow;
  var Api = window.SurveyApi;
  var Session = window.SurveySession;
  var accountId = (Session.load() && Session.load().account && Session.load().account.id) || '';
  var Off = window.SurveyOffline ? window.SurveyOffline.fromWindow(window) : null; // null : pas de conservation locale (collecte inchangée)
  var queued = false;      // entretien terminé conservé sur l'appareil, envoi différé
  var queuedReason = '';
  var fromCache = '';      // date du questionnaire en cache quand le réseau est absent
  var draftTimer = null;

  var stage = document.getElementById('stage');
  var bar = document.getElementById('bar');
  var stepLabel = document.getElementById('steplabel');
  var btnPrev = document.getElementById('prev');
  var btnNext = document.getElementById('next');
  var btnQuit = document.getElementById('quit');
  var modal = document.getElementById('modal');

  var questionnaire = null;
  var def = null;
  var key = 'identity';
  var errors = [];
  var returnToReview = false;
  var submitting = false;
  var done = false;
  var erasureRef = '';
  var state = freshState();

  function newUuid() {
    if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    // Repli pour d'anciens navigateurs : UUID v4 à partir de getRandomValues.
    var b = new Uint8Array(16);
    window.crypto.getRandomValues(b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    var h = Array.prototype.map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  }

  function newErasureReference(version) {
    var bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    var hex = Array.prototype.map.call(bytes, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
    var grouped = hex.match(/.{4}/g).join('-');
    return 'v' + String(version) + '-' + grouped;
  }

  function freshState() {
    return {
      clientUuid: newUuid(),
      erasureReference: '',
      startedAt: new Date().toISOString(),
      respondent: { first_name: '', last_name: '' },
      consent: false,
      answers: {},
      contact: '',
    };
  }

  /* ---------- brouillon chiffré (hors ligne) ---------- */
  function scheduleDraft() {
    if (!Off || !questionnaire || done || submitting || !dirty()) return;
    clearTimeout(draftTimer);
    draftTimer = setTimeout(saveDraftNow, 600);
  }
  function saveDraftNow() {
    if (!Off || !questionnaire || done || submitting || !dirty()) return Promise.resolve();
    return Off.saveDraft(accountId, { questionnaire_id: questionnaire.id, version: questionnaire.version }, { key: key, state: state, returnToReview: returnToReview }).catch(function () { /* stockage indisponible : l'entretien reste en mémoire */ });
  }
  function forgetDraft() {
    clearTimeout(draftTimer);
    if (Off) Off.clearDraft(accountId).catch(function () { /* rien */ });
  }
  document.addEventListener('input', scheduleDraft);
  document.addEventListener('change', scheduleDraft);
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') saveDraftNow(); });
  window.addEventListener('pagehide', saveDraftNow);

  /* ---------- petits utilitaires DOM (jamais d'injection HTML) ---------- */
  function h(tag, props) {
    var el = document.createElement(tag);
    props = props || {};
    Object.keys(props).forEach(function (k) {
      if (k === 'className') el.className = props[k];
      else if (k === 'text') el.textContent = props[k];
      else if (k === 'on') Object.keys(props.on).forEach(function (ev) { el.addEventListener(ev, props.on[ev]); });
      else if (props[k] !== undefined && props[k] !== null && props[k] !== false) el.setAttribute(k, props[k] === true ? '' : props[k]);
    });
    // Les enfants peuvent être des listes imbriquées (résultat d'un map) : on les met à plat.
    flatten(Array.prototype.slice.call(arguments, 2)).forEach(function (c) {
      if (c === null || c === undefined || c === false) return;
      el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return el;
  }

  function flatten(list) {
    return list.reduce(function (acc, x) { return acc.concat(Array.isArray(x) ? flatten(x) : [x]); }, []);
  }

  function currentQuestion() {
    return Engine.allQuestions(def).filter(function (q) { return q.id === key; })[0] || null;
  }

  /* ---------- messages d'erreur en français ---------- */
  function messageFor(issue) {
    var m = /^answers\.(q\d+)\.text\.(.+)$/.exec(issue.field);
    if (m && issue.code === 'required') {
      var q = Engine.allQuestions(def).filter(function (x) { return x.id === m[1]; })[0];
      var opt = q && q.options.filter(function (o) { return o.value === m[2]; })[0];
      return 'Merci de renseigner : ' + (opt && opt.text ? opt.text.label.toLowerCase() : 'la précision') + '.';
    }
    if (/^answers\.q\d+$/.test(issue.field) && issue.code === 'required') return 'Cette question est obligatoire : choisissez une réponse.';
    if (issue.field === 'respondent.first_name' && issue.code === 'required') return 'Le prénom du répondant est obligatoire.';
    if (issue.field === 'respondent.last_name' && issue.code === 'required') return 'Le nom du répondant est obligatoire.';
    if (issue.field.indexOf('respondent.') === 0 && issue.code === 'too_long') return 'Ce nom est trop long (80 caractères au maximum).';
    if (issue.message && issue.field === 'consent') return issue.message;
    return Engine.messageFor(issue.code);
  }

  function errorBox() {
    if (!errors.length) return null;
    var seen = {};
    var lines = errors.map(messageFor).filter(function (t) { if (seen[t]) return false; seen[t] = true; return true; });
    return h('div', { className: 'error', role: 'alert', id: 'error' }, lines.join(' '));
  }

  /* ---------- modale de confirmation ---------- */
  var modalHandlers = { ok: null, cancel: null, sticky: false };
  function confirmDialog(title, text, okLabel, cancelLabel, onOk, onCancel, sticky) {
    document.getElementById('modal-title').textContent = title;
    document.getElementById('modal-text').textContent = text;
    document.getElementById('modal-ok').textContent = okLabel;
    document.getElementById('modal-cancel').textContent = cancelLabel;
    modalHandlers.ok = onOk;
    modalHandlers.cancel = onCancel || null;
    modalHandlers.sticky = !!sticky;
    modal.hidden = false;
    document.getElementById('modal-ok').focus();
  }
  function closeModal() { modal.hidden = true; modalHandlers.ok = null; modalHandlers.cancel = null; modalHandlers.sticky = false; }
  document.getElementById('modal-cancel').addEventListener('click', function () {
    var f = modalHandlers.cancel;
    closeModal();
    if (f) f();
  });
  document.getElementById('modal-ok').addEventListener('click', function () {
    var f = modalHandlers.ok;
    closeModal();
    if (f) f();
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !modal.hidden && !modalHandlers.sticky) closeModal(); });

  /* ---------- étapes ---------- */
  function renderIdentity() {
    function field(id, label, value, enter) {
      var input = h('input', { id: id, type: 'text', value: value, autocomplete: 'off', autocapitalize: 'words', maxlength: '80', enterkeyhint: enter, 'aria-required': 'true' });
      input.addEventListener('input', function () { state.respondent[id] = input.value; });
      input.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); next(); } });
      return [h('label', { for: id }, label + ' ', h('span', { className: 'badge required', text: 'Obligatoire' })), input];
    }
    return [
      h('div', { className: 'section-tag', text: 'Répondant' }),
      h('h1', { className: 'question', text: 'Qui est la personne interrogée ?' }),
      h('p', { className: 'hint', text: 'Ces deux informations sont enregistrées à part des réponses au questionnaire.' }),
      field('first_name', 'Prénom', state.respondent.first_name, 'next'),
      field('last_name', 'Nom', state.respondent.last_name, 'done'),
      errorBox(),
    ];
  }

  function renderConsent() {
    var c = def.consent;
    var box = h('input', { id: 'consent', type: 'checkbox' });
    box.checked = state.consent === true;
    box.addEventListener('change', function () { state.consent = box.checked; errors = []; render(); });
    return [
      h('div', { className: 'section-tag', text: 'Consentement' }),
      h('h1', { className: 'question', text: c.title }),
      h('p', { className: 'hint', text: c.intro || '' }),
      h('div', { className: 'card consent-text' }, c.text.map(function (t) { return h('p', { text: t }); })),
      h('div', { className: 'consent-box' },
        h('label', { className: 'opt multi' }, box,
          h('span', { className: 'face' }, h('span', { className: 'mark' }), h('span', { text: c.confirm_label })))),
      errorBox(),
    ];
  }

  function selectedOf(qid) { return (state.answers[qid] && state.answers[qid].selected) || []; }

  function setSelection(q, value, on) {
    var cur = selectedOf(q.id).slice();
    var text = (state.answers[q.id] && state.answers[q.id].text) || {};
    if (q.type === 'single') cur = on ? [value] : [];
    else if (on && cur.indexOf(value) === -1) cur.push(value);
    else if (!on) cur = cur.filter(function (v) { return v !== value; });
    var keptText = {};
    cur.forEach(function (v) { if (text[v] !== undefined) keptText[v] = text[v]; });
    var a = { selected: cur };
    if (Object.keys(keptText).length) a.text = keptText;
    if (cur.length) state.answers[q.id] = a; else delete state.answers[q.id];
    errors = [];
  }

  function renderQuestion(q, section) {
    var multi = q.type === 'multiple';
    var sel = selectedOf(q.id);
    var meta = h('div', { className: 'qmeta' },
      h('span', { className: 'badge', text: 'Question ' + q.number }),
      q.required ? h('span', { className: 'badge required', text: 'Obligatoire' }) : h('span', { className: 'badge optional', text: 'Facultative' }),
      multi ? h('span', { className: 'badge', text: 'Plusieurs réponses possibles' }) : null);

    var options = h('div', { className: 'options' + (q.options.length >= 4 ? ' cols-2' : ''), role: multi ? 'group' : 'radiogroup', 'aria-labelledby': 'qlabel' },
      q.options.map(function (o) {
        var input = h('input', { type: multi ? 'checkbox' : 'radio', name: q.id, value: o.value });
        input.checked = sel.indexOf(o.value) !== -1;
        input.addEventListener('change', function () {
          // Un bouton radio ne se décoche pas : on le traite comme un choix.
          setSelection(q, o.value, multi ? input.checked : true);
          render();
          // Une zone de précision ou de contact vient d'apparaître : on la rend visible au-dessus de la barre de navigation.
          var fresh = document.querySelector('.followup');
          if (fresh && fresh.scrollIntoView) fresh.scrollIntoView({ block: 'center' });
        });
        return h('label', { className: 'opt' + (multi ? ' multi' : '') }, input,
          h('span', { className: 'face' }, h('span', { className: 'mark' }), h('span', { text: o.label })));
      }));

    var followups = [];
    q.options.forEach(function (o) {
      if (!o.text || sel.indexOf(o.value) === -1) return;
      var id = 'text-' + q.id + '-' + o.value;
      var input = h('input', { id: id, type: 'text', maxlength: String(o.text.max), autocomplete: 'off', enterkeyhint: 'done' });
      input.value = ((state.answers[q.id] && state.answers[q.id].text) || {})[o.value] || '';
      input.addEventListener('input', function () {
        var a = state.answers[q.id];
        a.text = a.text || {};
        if (input.value) a.text[o.value] = input.value; else delete a.text[o.value];
        if (!Object.keys(a.text).length) delete a.text;
      });
      input.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); next(); } });
      followups.push(h('div', { className: 'followup' },
        h('label', { for: id }, o.label + ' : ' + o.text.label.toLowerCase() + ' ',
          h('span', { className: 'badge ' + (o.text.required ? 'required' : 'optional'), text: o.text.required ? 'Obligatoire' : 'Facultatif' })),
        input));
    });

    var contact = null;
    if (q.contact_field && Engine.contactVisible(def, state.answers)) {
      var cf = q.contact_field;
      var cin = h('input', { id: 'contact', type: 'text', maxlength: String(cf.max), autocomplete: 'off', inputmode: 'text', enterkeyhint: 'done' });
      cin.value = state.contact || '';
      cin.addEventListener('input', function () { state.contact = cin.value; });
      cin.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); next(); } });
      contact = h('div', { className: 'followup' },
        h('label', { for: 'contact' }, cf.label + ' ', h('span', { className: 'badge optional', text: 'Facultatif' })),
        h('p', { className: 'hint', text: cf.hint || '' }), cin);
    }

    var sensitive = q.sensitive ? h('p', { className: 'hint', text: 'Question sensible : la personne peut choisir de ne pas répondre.' }) : null;
    return [
      h('div', { className: 'section-tag', text: 'Section ' + section.id + ' · ' + section.title }),
      meta,
      h('h1', { className: 'question', id: 'qlabel', text: q.label }),
      sensitive,
      options,
    ].concat(followups, [contact, errorBox()]);
  }

  function answerText(q) {
    var a = state.answers[q.id];
    if (!a || !a.selected || !a.selected.length) return null;
    return a.selected.map(function (v) {
      var o = q.options.filter(function (x) { return x.value === v; })[0];
      var t = a.text && a.text[v];
      return (o ? o.label : v) + (t ? ' (' + t + ')' : '');
    }).join(', ');
  }

  function renderReview() {
    var blocking = Flow.stepIssues(def, state, 'review');
    var body = [
      h('div', { className: 'section-tag', text: 'Relecture' }),
      h('h1', { className: 'question', text: 'Vérifiez les réponses' }),
      h('p', { className: 'hint', text: 'Relisez avec la personne interrogée. Touchez « Modifier » pour corriger une réponse.' }),
    ];
    if (blocking.length) {
      body.push(h('div', { className: 'error', role: 'alert' }, 'Il reste des informations obligatoires à renseigner avant l\'envoi.'));
    }
    var identity = h('div', { className: 'review-sec' },
      h('h2', { text: 'Répondant' }),
      h('div', { className: 'review-row' },
        h('div', {}, h('div', { className: 'q', text: 'Prénom et nom' }), h('div', { className: 'a' + ((state.respondent.first_name || state.respondent.last_name) ? '' : ' empty'), text: ((state.respondent.first_name + ' ' + state.respondent.last_name).trim()) || 'Non renseigné' })),
        h('button', { className: 'secondary', type: 'button', text: 'Modifier', on: { click: function () { jump('identity'); } } })),
      h('div', { className: 'review-row' },
        h('div', {}, h('div', { className: 'q', text: 'Consentement' }), h('div', { className: 'a' + (state.consent ? '' : ' empty'), text: state.consent ? 'Accepté · texte ' + def.consent.version : 'Non donné' })),
        h('button', { className: 'secondary', type: 'button', text: 'Voir', on: { click: function () { jump('consent'); } } })));
    body.push(identity);

    def.sections.forEach(function (section) {
      var rows = section.questions.filter(function (q) { return Engine.isVisible(q.visible_if, state.answers); }).map(function (q) {
        var txt = answerText(q);
        var cell = [h('div', { className: 'q', text: q.number + '. ' + q.label }), h('div', { className: 'a' + (txt ? '' : ' empty'), text: txt || 'Non renseignée' })];
        if (q.contact_field && Engine.contactVisible(def, state.answers)) {
          cell.push(h('div', { className: 'q', text: 'Contact' }));
          cell.push(h('div', { className: 'a' + (state.contact ? '' : ' empty'), text: state.contact || 'Aucun contact donné' }));
        }
        return h('div', { className: 'review-row' }, h('div', {}, cell),
          h('button', { className: 'secondary', type: 'button', text: 'Modifier', 'aria-label': 'Modifier la question ' + q.number, on: { click: function () { jump(q.id); } } }));
      });
      body.push(h('div', { className: 'review-sec' }, [h('h2', { text: 'Section ' + section.id + ' · ' + section.title })].concat(rows)));
    });
    var e = errorBox();
    if (e) body.push(e);
    return body;
  }

  function renderDone() {
    return [h('div', { className: 'done' },
      h('div', { className: 'check', 'aria-hidden': 'true', text: '✓' }),
      h('h1', { className: 'question', text: queued ? 'Entretien conservé sur cet appareil' : 'Entretien enregistré' }),
      queued
        ? h('p', { className: 'hint', id: 'queued-note', text: window.SurveyOffline.reasonText(queuedReason) + " L'entretien est conservé chiffré sur cet appareil : ne videz pas les données du navigateur. Vous pouvez enchaîner avec un autre entretien. Remerciez la personne interrogée." })
        : h('p', { className: 'hint', text: 'Merci. Les réponses ont été envoyées. Remerciez la personne interrogée.' }),
      erasureRef ? h('p', { className: 'hint', id: 'erasure-ref', text: 'Référence à remettre à la personne pour toute demande de suppression de ses données' + (queued ? ' (valable dès que l\'entretien est envoyé)' : '') + ' : ' + erasureRef }) : null,
      h('div', { className: 'actions' },
        h('button', { type: 'button', id: 'again', text: 'Nouvel entretien', on: { click: function () { restart(); } } }),
        h('a', { className: 'btn secondary', id: 'home', href: 'enqueteur.html', text: 'Retour à mon tableau de bord' })))];
  }

  /* ---------- rendu général ---------- */
  function render() {
    var scrollY = window.scrollY;
    stage.textContent = '';
    var parts;
    var q = currentQuestion();
    if (done) parts = renderDone();
    else if (key === 'identity') parts = renderIdentity();
    else if (key === 'consent') parts = renderConsent();
    else if (key === 'review') parts = renderReview();
    else if (q) {
      var section = def.sections.filter(function (s) { return s.questions.indexOf(q) !== -1; })[0];
      parts = renderQuestion(q, section);
    } else parts = [h('p', { text: 'Étape inconnue.' })];
    flatten(parts).forEach(function (p) { if (p) stage.appendChild(p); });
    if (fromCache && !done) stage.insertBefore(h('p', { className: 'hint', id: 'cache-note', text: 'Mode hors ligne : questionnaire enregistré le ' + new Date(fromCache).toLocaleString('fr-FR') + '. Les entretiens seront envoyés dès le retour du réseau.' }), stage.firstChild);
    scheduleDraft();

    if (done) {
      bar.value = 100;
      stepLabel.textContent = 'Terminé';
      document.querySelector('.ivnav').hidden = true;
      btnQuit.hidden = true;
    } else {
      var p = Flow.progress(def, state.answers, key);
      bar.value = p.percent;
      stepLabel.textContent = 'Étape ' + p.current + ' sur ' + p.total;
      btnPrev.hidden = false;
      btnPrev.textContent = key === 'identity' ? 'Quitter' : 'Retour';
      var optionalEmpty = q && !q.required && !selectedOf(q.id).length;
      var reviewBlocked = key === 'review' && Flow.stepIssues(def, state, 'review').length;
      btnNext.textContent = key === 'review' ? (reviewBlocked ? 'Compléter' : "Envoyer l'entretien")
        : optionalEmpty ? 'Passer' : 'Suivant';
      btnNext.disabled = submitting;
    }
    if (scrollY && !done && key !== 'review') window.scrollTo(0, scrollY);
  }

  function go(newKey, focus) {
    key = newKey;
    errors = [];
    render();
    window.scrollTo(0, 0);
    if (focus !== false) { stage.focus({ preventScroll: true }); }
  }

  function jump(k) { returnToReview = true; go(k); }

  function next() {
    if (submitting || done) return;
    var issues = Flow.stepIssues(def, state, key);
    if (issues.length) {
      if (key === 'review') {
        var blockedAt = Flow.firstBlockingStep(def, state);
        if (blockedAt) { returnToReview = true; go(blockedAt); errors = Flow.stepIssues(def, state, blockedAt); render(); return; }
      }
      errors = issues;
      render();
      var el = document.getElementById('error');
      if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (key === 'review') {
      confirmDialog("Envoyer l'entretien ?",
        'Les réponses seront enregistrées et ne pourront plus être modifiées depuis cet écran.',
        'Confirmer et envoyer', 'Revenir', submit);
      return;
    }
    if (returnToReview) { returnToReview = false; go('review'); return; }
    go(Flow.nextKey(def, state.answers, key));
  }

  function back() {
    if (submitting || done) return;
    if (key === 'identity') { quit(); return; }
    if (returnToReview) { returnToReview = false; go('review'); return; }
    go(Flow.prevKey(def, state.answers, key));
  }

  function dirty() {
    return !done && (state.respondent.first_name || state.respondent.last_name || state.consent || Object.keys(state.answers).length);
  }

  function quit() {
    if (!dirty()) { location.href = 'enqueteur.html'; return; }
    confirmDialog("Abandonner l'entretien ?", 'Les informations saisies pour cette personne seront perdues.', 'Abandonner', 'Continuer l\'entretien', function () {
      forgetDraft();
      state = freshState();
      location.href = 'enqueteur.html';
    });
  }

  function restart() {
    state = freshState();
    erasureRef = '';
    queued = false;
    queuedReason = '';
    done = false;
    returnToReview = false;
    document.querySelector('.ivnav').hidden = false;
    btnQuit.hidden = false;
    go('identity');
  }

  async function submit() {
    submitting = true;
    errors = [];
    btnNext.disabled = true;
    btnNext.textContent = 'Envoi en cours…';
    var payload = Flow.buildPayload(def, questionnaire, state, state.clientUuid);
    if (questionnaire && questionnaire.campaign_id) payload.campaign_id = questionnaire.campaign_id;
    clearTimeout(draftTimer);
    var r = await Api.submitInterview(payload);
    submitting = false;
    var verdict = Off ? Off.classify(r) : { kind: r.ok ? 'sent' : 'other' };
    if (!r.ok && Off && (verdict.kind === 'retry' || verdict.kind === 'blocked')) {
      // Réseau absent, service indisponible, campagne en pause... : l'entretien est terminé, il est CONSERVÉ chiffré sur l'appareil puis envoyé automatiquement.
      try {
        await Off.enqueue(accountId, payload, verdict.reason);
        erasureRef = state.erasureReference;
        queued = true;
        queuedReason = verdict.reason;
        state = freshState();
        done = true;
        forgetDraft();
        render();
        return;
      } catch (e) { /* conservation impossible : on retombe sur l'ancien comportement (l'entretien reste à l'écran) */ }
    }
    if (r.ok) {
      forgetDraft();
      // La même référence est conservée pendant les reprises de l'envoi ; le serveur ne garde que son HMAC.
      erasureRef = r.data && typeof r.data.erasure_reference === 'string' ? r.data.erasure_reference : state.erasureReference;
      // L'identité du répondant ne reste pas en mémoire une fois l'entretien enregistré.
      state = freshState();
      done = true;
      render();
      return;
    }
    if (r.status === 400 && r.errors && r.errors.length) {
      errors = r.errors;
      var at = Flow.firstBlockingStep(def, state);
      if (at) { returnToReview = true; key = at; }
      render();
      return;
    }
    errors = [{ field: 'submit', code: 'server', message: '' }];
    render();
    var msg = r.status === 0 ? "Réseau indisponible. L'entretien n'est pas perdu : gardez cet écran ouvert et réessayez dès que la connexion revient."
      : r.status === 409 ? 'Cet entretien existe déjà.'
      : r.code === 'COLLECTION_DISABLED' ? "La collecte n'est pas encore ouverte. L'entretien n'a pas été enregistré."
      : r.code === 'CAMPAIGN_PAUSED' ? "La campagne est en pause. L'entretien n'a pas été enregistré."
      : r.code === 'NOT_ASSIGNED' ? "Vous n'êtes plus affecté à cette campagne. L'entretien n'a pas été enregistré."
      : r.code === 'CAMPAIGN_OUT_OF_PERIOD' ? "La campagne est hors de sa période de collecte. L'entretien n'a pas été enregistré."
      : r.status === 403 ? 'Votre compte ne peut pas enregistrer d\'entretien.'
      : (r.message || "L'envoi a échoué. Réessayez.");
    var box = document.getElementById('error');
    if (box) box.textContent = msg;
  }

  btnNext.addEventListener('click', next);
  btnPrev.addEventListener('click', back);
  btnQuit.addEventListener('click', quit);
  window.addEventListener('beforeunload', function (e) {
    if (dirty()) { e.preventDefault(); e.returnValue = ''; }
  });

  /* ---------- démarrage ---------- */
  var chosenCampaign = new URLSearchParams(location.search).get('campaign') || '';
  function loadQuestionnaire() {
    return Api.activeQuestionnaire(chosenCampaign).then(function (r) {
      if (r.ok) { if (Off) Off.cacheQuestionnaire(accountId, chosenCampaign, r.data).catch(function () { /* rien */ }); return r; }
      if (r.status === 0 && Off) {
        // Pas de réseau : on repart du dernier questionnaire servi à ce compte (les entretiens seront envoyés plus tard).
        return Off.getCachedQuestionnaire(accountId, chosenCampaign).then(function (c) {
          if (!c) return r;
          fromCache = c.cached_at;
          return { ok: true, status: 200, data: c.data };
        }, function () { return r; });
      }
      return r;
    });
  }

  loadQuestionnaire().then(function (r) {
    if (!r.ok) {
      stage.textContent = '';
      stage.appendChild(h('div', { className: 'error', role: 'alert' },
        r.code === 'COLLECTION_DISABLED' ? "La collecte n'est pas encore ouverte."
        : r.code === 'CAMPAIGN_REQUIRED' ? 'Plusieurs campagnes vous sont affectées : choisissez-en une depuis votre tableau de bord.'
        : r.status === 0 ? "Réseau indisponible et aucun questionnaire n'est enregistré sur cet appareil. Ouvrez l'application une première fois avec du réseau."
        : r.status === 404 ? "Aucun questionnaire n'est ouvert pour le moment. Contactez votre superviseur."
          : (r.message || 'Impossible de charger le questionnaire.')));
      btnNext.hidden = true;
      btnPrev.textContent = 'Retour';
      btnPrev.addEventListener('click', function () { location.href = 'enqueteur.html'; });
      return;
    }
    questionnaire = r.data;
    def = r.data.definition;
    function startFresh() {
      state.erasureReference = newErasureReference(r.data.erasure_key_version);
      go('identity', false);
    }
    if (!Off) { startFresh(); return; }
    Off.loadDraft(accountId).then(function (d) {
      var usable = d && d.questionnaire_id === questionnaire.id && d.version === questionnaire.version && d.content && d.content.state && d.content.state.clientUuid;
      if (d && !usable) forgetDraft(); // brouillon d'une autre version du questionnaire : ne se reprend pas
      if (!usable) { startFresh(); return; }
      confirmDialog("Reprendre l'entretien en cours ?", 'Un entretien non terminé a été retrouvé sur cet appareil (' + new Date(d.saved_at).toLocaleString('fr-FR') + ').', 'Reprendre', 'Recommencer à zéro', function () {
        state = d.content.state;
        returnToReview = !!d.content.returnToReview;
        go(d.content.key || 'identity', false);
      }, function () { forgetDraft(); startFresh(); }, true);
    }, startFresh);
  });
})();
