/* Tableau de bord de l'enquêteur : ses derniers entretiens (sans nom ni contact des répondants). */
(function () {
  'use strict';
  var list = document.getElementById('recent');
  var msg = document.getElementById('msg');
  var today = document.getElementById('count-today');
  var total = document.getElementById('count-total');

  function fmt(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' }) + ' à ' +
      d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  }

  // N'affiche « Nouvel entretien » comme utilisable que si un questionnaire est réellement ouvert (sinon, le bouton est désactivé et expliqué).
  var newBtn = document.getElementById('new-interview');
  var note = document.getElementById('interview-note');
  function disable(text) {
    if (!newBtn) return;
    newBtn.removeAttribute('href');
    newBtn.setAttribute('aria-disabled', 'true');
    newBtn.classList.add('is-disabled');
    note.textContent = text;
    note.hidden = false;
  }
  function renderCampaigns(items) {
    var box = document.getElementById('my-campaigns');
    var ul = document.getElementById('campaign-list');
    if (!box || !ul) return;
    box.hidden = false;
    items.forEach(function (c) {
      var li = document.createElement('li');
      var left = document.createElement('div');
      var name = document.createElement('div');
      name.className = 'when';
      name.textContent = c.name + (c.status === 'paused' ? ' (en pause)' : '');
      var sub = document.createElement('div');
      sub.className = 'sub';
      sub.textContent = c.interviews + (c.target_interviews ? ' / ' + c.target_interviews : '') + ' entretien(s)' + (c.zone_name ? ' · ' + c.zone_name : '') + (c.ends_on ? ' · jusqu\'au ' + c.ends_on : '');
      left.appendChild(name);
      left.appendChild(sub);
      li.appendChild(left);
      if (items.length > 1 && c.status === 'active') {
        var a = document.createElement('a');
        a.className = 'btn secondary';
        a.href = 'entretien.html?campaign=' + encodeURIComponent(c.id);
        a.textContent = 'Commencer';
        li.appendChild(a);
      }
      ul.appendChild(li);
    });
  }
  window.SurveyApi.myCampaigns().then(function (m) {
    var items = m.ok && Array.isArray(m.data) ? m.data : [];
    if (items.length) renderCampaigns(items);
    var live = items.filter(function (c) { return c.status === 'active'; });
    if (m.ok && !items.length) { disable("Aucune campagne ne vous est affectée pour le moment. Contactez votre superviseur."); return; }
    if (m.ok && items.length && !live.length) { disable('Votre campagne est en pause. Les entretiens reprendront lorsque votre responsable la réactivera.'); return; }
    if (live.length > 1 && newBtn) { newBtn.hidden = true; note.textContent = 'Plusieurs campagnes : choisissez-en une ci-dessous.'; note.hidden = false; return; }
    window.SurveyApi.activeQuestionnaire().then(function (q) {
      var closed = q.status === 404 || q.code === 'COLLECTION_DISABLED';
      if (q.ok || !closed) return;
      disable(q.code === 'COLLECTION_DISABLED'
        ? "La collecte n'est pas encore ouverte. Les entretiens ne peuvent pas encore commencer."
        : "Aucun questionnaire n'est ouvert pour le moment. Les entretiens ne peuvent pas encore commencer.");
    });
  });

  var LIMIT = 50;
  function loadResponses() {
  list.textContent = '';
  window.SurveyApi.responses(LIMIT).then(function (r) {
    if (!r.ok) { msg.textContent = r.message || 'Chargement impossible.'; return; }
    msg.textContent = '';
    var rows = r.data || [];
    var counts = window.SurveyCounters.counters(rows, r.meta, LIMIT);
    total.textContent = counts.total;
    today.textContent = counts.today;
    if (!rows.length) { msg.textContent = "Aucun entretien pour l'instant. Touchez « Nouvel entretien » pour commencer."; return; }
    rows.slice(0, 10).forEach(function (x, i) {
      var li = document.createElement('li');
      var left = document.createElement('div');
      var when = document.createElement('div');
      when.className = 'when';
      when.textContent = 'Entretien du ' + fmt(x.submitted_at || x.created_at);
      var sub = document.createElement('div');
      sub.className = 'sub';
      sub.textContent = 'Questionnaire version ' + x.questionnaire_version;
      left.appendChild(when);
      left.appendChild(sub);
      var pill = document.createElement('span');
      pill.className = 'pill' + (x.status === 'submitted' && !x.review_rejected ? '' : ' warn');
      pill.textContent = x.review_rejected ? 'Non retenu' : (x.status === 'submitted' ? 'Envoyé' : 'Brouillon');
      li.appendChild(left);
      li.appendChild(pill);
      list.appendChild(li);
    });
  });
  }
  loadResponses();

  /* ---------- hors ligne : entretiens conservés sur l'appareil, envoyés dès que possible (offline.js) ---------- */
  var Off = window.SurveyOffline && window.SurveySession ? window.SurveyOffline.fromWindow(window) : null;
  var sess = window.SurveySession && window.SurveySession.load();
  var accountId = sess && sess.account ? sess.account.id : '';
  if (Off && accountId) {
    var box = document.getElementById('pending-box');
    var ptext = document.getElementById('pending-text');
    var plist = document.getElementById('pending-list');
    var auto = null;
    var renderPending = function (s) {
      if (!box) return;
      box.hidden = s.total === 0;
      ptext.textContent = s.total === 0 ? '' : (s.pending ? s.pending + ' entretien(s) seront envoyés automatiquement dès que possible. ' : '') + (s.attention ? s.attention + ' entretien(s) à examiner avec votre superviseur.' : '');
      plist.textContent = '';
      s.items.forEach(function (it) {
        var li = document.createElement('li');
        var left = document.createElement('div');
        var when = document.createElement('div');
        when.className = 'when';
        when.textContent = 'Entretien du ' + fmt(it.created_at);
        var sub = document.createElement('div');
        sub.className = 'sub';
        sub.textContent = it.reason ? window.SurveyOffline.reasonText(it.reason) : 'En attente d\'envoi';
        left.appendChild(when);
        left.appendChild(sub);
        li.appendChild(left);
        if (it.status === 'attention') {
          var again = document.createElement('button');
          again.type = 'button';
          again.className = 'btn secondary';
          again.textContent = 'Réessayer';
          again.addEventListener('click', function () { Off.retry(it.id).then(function () { if (auto) auto.now(); }); });
          var del = document.createElement('button');
          del.type = 'button';
          del.className = 'btn secondary';
          del.textContent = 'Supprimer';
          del.addEventListener('click', function () {
            if (window.confirm('Supprimer définitivement cet entretien de cet appareil ? Il ne sera jamais envoyé.')) Off.remove(it.id).then(function () { if (auto) auto.now(); });
          });
          li.appendChild(again);
          li.appendChild(del);
        }
        plist.appendChild(li);
      });
    };
    auto = window.SurveyOffline.startAutoFlush(window, Off, accountId, function (payload) { return window.SurveyApi.submitInterview(payload); }, function (s, result) {
      renderPending(s);
      if (result && result.sent) loadResponses();
    });
    var flushBtn = document.getElementById('flush-now');
    if (flushBtn) flushBtn.addEventListener('click', function () { auto.now(); });
    // Le questionnaire est mis en cache pour pouvoir commencer un entretien sans réseau.
    window.SurveyApi.activeQuestionnaire().then(function (q) { if (q.ok) Off.cacheQuestionnaire(accountId, '', q.data).catch(function () { /* rien */ }); });
  }
})();
