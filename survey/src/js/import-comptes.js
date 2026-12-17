/* Invitation de comptes (une personne ou fichier CSV) : aperçu sans écriture, puis création avec invitation par e-mail.
 * Aucune donnée n'est injectée en HTML (textContent seulement). */
(function () {
  'use strict';
  var Api = window.SurveyApi;
  var $ = function (id) { return document.getElementById(id); };
  var session = window.SurveySession.load();
  if (!session) return;
  var current = null;

  var ERR = {
    invalid_email: 'adresse e-mail invalide', email_already_used: 'adresse déjà utilisée', duplicate_in_file: 'doublon dans le fichier', invalid_full_name: 'nom invalide (2 à 160 caractères)',
    invalid_role: 'rôle inconnu', invalid_zone: 'zone trop longue', unknown_supervisor: 'superviseur introuvable', supervisor_cannot_have_supervisor: 'un superviseur n\'a pas de superviseur',
  };
  var ROLES = { investigator: 'Enquêteur', supervisor: 'Superviseur' };

  function say(t) { $('msg').textContent = t || ''; }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function csvCell(v) { v = String(v || '').replace(/[\r\n]+/g, ' ').trim(); return /[;"]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }

  function render(data, done) {
    $('report').hidden = false;
    var body = $('rows'); clear(body);
    data.rows.forEach(function (r) {
      var tr = document.createElement('tr');
      var res = done ? (r.result === 'created' ? 'Créé' + (r.invitation_sent ? ', invitation envoyée' : ', e-mail non envoyé') : 'Échec')
        : (r.errors.length ? r.errors.map(function (c) { return ERR[c] || c; }).join(', ') : 'Prêt');
      [r.line, r.email, r.full_name, ROLES[r.role] || r.role, r.supervisor_email || '—', res].forEach(function (v) { var td = document.createElement('td'); td.textContent = String(v); tr.appendChild(td); });
      body.appendChild(tr);
    });
    if (done) {
      $('report-sum').textContent = data.created + ' compte(s) créé(s), ' + data.failed + ' échec(s), ' + data.invitations_sent + ' invitation(s) envoyée(s).' + (data.invitations_sent < data.created ? ' Les e-mails non envoyés peuvent être renvoyés depuis la page du compte.' : '');
      $('commit').disabled = true;
    } else {
      $('report-sum').textContent = data.ok + ' ligne(s) prête(s), ' + data.errors + ' en erreur. ' + (data.errors ? 'Corrigez le fichier avant de créer les comptes.' : 'Rien n\'est encore créé.');
      $('commit').disabled = !!data.errors || !data.ok;
    }
  }

  function preview(csv) {
    say('');
    current = csv;
    Api.importAccounts(csv, false).then(function (r) {
      if (!r.ok) { $('report').hidden = true; say(r.code === 'IMPORT_BAD_HEADER' ? 'Colonnes manquantes : email, full_name et role sont obligatoires.' : r.code === 'IMPORT_TOO_LARGE' ? 'Fichier trop volumineux (100 lignes au plus).' : (r.message || 'Aperçu impossible.')); return; }
      render(r.data, false);
    });
  }

  $('one').addEventListener('submit', function (e) {
    e.preventDefault();
    var csv = 'email;full_name;role;supervisor_email\r\n' + [$('o-email').value, $('o-name').value, $('o-role').value, $('o-sup').value].map(csvCell).join(';');
    preview(csv);
  });
  $('preview').addEventListener('click', function () { var t = $('csv').value; if (!t.trim()) { say('Choisissez un fichier ou collez son contenu.'); return; } preview(t); });
  $('file').addEventListener('change', function () {
    var f = $('file').files[0];
    if (!f) return;
    if (f.size > 100000) { say('Fichier trop volumineux.'); return; }
    var fr = new FileReader();
    fr.onload = function () { $('csv').value = String(fr.result); preview(String(fr.result)); };
    fr.readAsText(f, 'utf-8');
  });
  $('commit').addEventListener('click', function () {
    if (!current) return;
    if (!window.confirm('Créer ces comptes et envoyer les invitations par e-mail ?')) return;
    $('commit').disabled = true;
    Api.importAccounts(current, true).then(function (r) {
      if (!r.ok) { say(r.message || 'Création impossible.'); $('commit').disabled = false; return; }
      render(r.data, true);
    });
  });
})();
