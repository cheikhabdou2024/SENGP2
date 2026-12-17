/* Conformité : conservation des données et registre des demandes d'effacement. Aucune donnée n'est injectée en HTML (textContent seulement). */
(function () {
  'use strict';
  var Api = window.SurveyApi;
  var $ = function (id) { return document.getElementById(id); };
  if (!window.SurveySession.load()) return;

  var STATE = { retained: 'Conservés', due_soon: 'Suppression proche', purge_pending: 'Suppression en cours', empty: 'Supprimés' };
  var CHANNEL = { email: 'E-mail', phone: 'Téléphone', in_person: 'En personne', mail: 'Courrier', other: 'Autre' };
  var STATUS = { received: 'Reçue', searching: 'En recherche', erased: 'Effacée', not_found: 'Aucune donnée trouvée', refused: 'Refusée' };
  var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  function cell(tr, text) { var td = document.createElement('td'); td.textContent = text; tr.appendChild(td); return td; }
  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); }
  function day(iso) { return iso ? String(iso).slice(0, 10) : '—'; }
  function button(label, fn) { var b = document.createElement('button'); b.type = 'button'; b.className = 'secondary'; b.textContent = label; b.addEventListener('click', fn); return b; }

  function loadRetention() {
    Api.retentionOverview().then(function (r) {
      var body = $('ret-rows');
      clear(body);
      if (!r.ok) { $('ret-msg').textContent = r.message || 'Chargement impossible.'; return; }
      $('months').textContent = String(r.data.retention_months);
      $('ret-msg').textContent = r.data.campaigns.length ? '' : 'Aucune campagne clôturée : rien à supprimer pour le moment.';
      r.data.campaigns.forEach(function (c) {
        var tr = document.createElement('tr');
        cell(tr, c.name);
        cell(tr, day(c.closed_at));
        cell(tr, day(c.due_at));
        cell(tr, String(c.responses));
        var s = STATE[c.state] || c.state;
        cell(tr, c.state === 'due_soon' ? s + ' (' + c.days_left + ' j)' : s);
        body.appendChild(tr);
      });
      var runs = $('runs');
      clear(runs);
      if (!r.data.recent_runs.length) { var li0 = document.createElement('li'); li0.textContent = 'Aucune suppression pour le moment.'; runs.appendChild(li0); }
      r.data.recent_runs.forEach(function (x) {
        var li = document.createElement('li');
        li.textContent = day(x.run_at) + ' : ' + x.responses_removed + ' entretien(s) supprimé(s) · ' + x.campaign_name;
        runs.appendChild(li);
      });
    });
  }

  function setStatus(id, payload) {
    Api.erasureRequestUpdate(id, payload).then(function (r) {
      $('req-msg').textContent = r.ok ? 'Demande mise à jour.' : (r.message || 'Mise à jour impossible.');
      loadRequests();
    });
  }

  function actions(td, q) {
    if (q.status === 'erased' || q.status === 'not_found' || q.status === 'refused') return;
    if (q.status === 'received') td.appendChild(button('Recherche en cours', function () { setStatus(q.id, { status: 'searching' }); }));
    td.appendChild(button('Effacée', function () {
      var op = (window.prompt('Identifiant d\'opération d\'effacement (fourni par l\'équipe technique) :') || '').trim();
      if (!UUID.test(op)) { $('req-msg').textContent = 'Identifiant d\'opération invalide : demande non modifiée.'; return; }
      setStatus(q.id, { status: 'erased', operation_id: op });
    }));
    td.appendChild(button('Rien trouvé', function () { if (window.confirm('Confirmer : aucune donnée trouvée ? Cette issue est définitive.')) setStatus(q.id, { status: 'not_found' }); }));
    td.appendChild(button('Refusée', function () { if (window.confirm('Confirmer le refus ? Cette issue est définitive.')) setStatus(q.id, { status: 'refused' }); }));
  }

  function loadRequests() {
    Api.erasureRequests().then(function (r) {
      var body = $('req-rows');
      clear(body);
      if (!r.ok) { $('req-msg').textContent = r.message || 'Chargement impossible.'; return; }
      if (!r.data.length && !$('req-msg').textContent) $('req-msg').textContent = 'Aucune demande enregistrée.';
      r.data.forEach(function (q) {
        var tr = document.createElement('tr');
        cell(tr, q.tracking);
        cell(tr, day(q.received_on));
        cell(tr, day(q.due_on) + (q.overdue ? ' (dépassé)' : ''));
        cell(tr, CHANNEL[q.channel] || q.channel);
        cell(tr, STATUS[q.status] || q.status);
        cell(tr, q.operation_id ? String(q.operation_id).slice(0, 8) : '—');
        actions(cell(tr, ''), q);
        body.appendChild(tr);
      });
    });
  }

  $('req-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var payload = { channel: $('r-channel').value };
    if ($('r-date').value) payload.received_on = $('r-date').value;
    var note = $('r-note').value.trim();
    if (note) payload.note = note;
    Api.erasureRequestCreate(payload).then(function (r) {
      $('req-msg').textContent = r.ok ? 'Demande enregistrée sous le numéro ' + r.data.tracking + '.' : (r.message || 'Enregistrement impossible.');
      if (r.ok) { $('r-note').value = ''; $('r-date').value = ''; loadRequests(); }
    });
  });

  loadRetention();
  loadRequests();
})();
