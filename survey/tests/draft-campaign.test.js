'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const src = path.resolve(__dirname, '..', 'src');
const read = (f) => fs.readFileSync(path.join(src, f), 'utf8').replace(/\r\n/g, '\n');
const MSG = "L'activation des campagnes n'est pas encore disponible.";

test('création : bouton « Créer un brouillon » et message d\'activation indisponible', () => {
  const html = read('nouvelle-campagne.html');
  assert.match(html, /<span id="save-label">Créer un brouillon<\/span>/);
  assert.ok(html.includes(MSG));
  assert.ok(!/Enregistrer comme brouillon|Son activation sera/.test(html));
  assert.match(read('js/nouvelle-campagne.js'), /'Créer un brouillon'/);
});

test('détail : statut affiché, note de brouillon visible seulement pour un vrai brouillon', () => {
  const html = read('detail-campagne.html');
  assert.match(html, /<p id="draft-note"[^>]*hidden>/);
  assert.ok(html.includes(MSG));
  assert.ok(html.includes('id="camp-status"') && html.includes('id="i-status"'));
  assert.match(read('js/detail-campagne.js'), /\$\('draft-note'\)\.hidden = current\.status !== 'draft'/);
});

test('liste : statut en clair par campagne et note permanente sur l\'activation', () => {
  assert.ok(read('campagnes.html').includes(MSG));
  const js = read('js/campaigns.js');
  assert.match(js, /draft: \{ label: 'Brouillon'/);
  assert.match(js, /active: \{ label: 'En cours'/);
});

test('aucune action d\'activation, de clôture ou de suppression de campagne n\'existe dans l\'application', () => {
  const api = read('js/api.js');
  assert.ok(!/campaigns\/' \+ [^)]*\+ '\/status'|deleteCampaign|activateCampaign|closeCampaign|method: 'DELETE'|request\('DELETE'/.test(api));
  for (const f of fs.readdirSync(path.join(src, 'js'))) {
    assert.ok(!/request\('DELETE'|\/status', \{ status: ?['"](active|closed)/.test(read('js/' + f)), `${f} : action de campagne interdite`);
  }
});

test('tableau de bord enquêteur : compteurs exacts du serveur (meta), page de 50 sans déduction', () => {
  assert.match(read('js/api.js'), /meta: json && json\.meta/);
  const t = read('js/tableau.js');
  assert.match(t, /SurveyCounters\.counters\(rows, r\.meta, LIMIT\)/);
  assert.ok(!/rows\.length\)/.test(t.split('counts.total')[0].split('SurveyCounters')[1] || ''));
  assert.ok(read('enqueteur.html').indexOf('js/counters.js') < read('enqueteur.html').indexOf('js/tableau.js'));
  assert.ok(read('sw.js').includes("'js/counters.js'"));
});

test('référence d\'effacement : affichée une seule fois à la confirmation, jamais conservée', () => {
  const js = read('js/entretien.js');
  assert.match(js, /erasure_reference/);
  assert.match(js, /id: 'erasure-ref'/);
  assert.ok(!/sessionStorage\.setItem\([^)]*erasure|localStorage/.test(js));
});
