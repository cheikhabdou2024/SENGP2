'use strict';
// Résultats (phase 4) : cohérence interface / serveur et garanties de confidentialité.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'src');
const read = (p) => fs.readFileSync(path.join(SRC, p), 'utf8');
const backend = path.join(__dirname, '..', '..', 'backend', 'src', 'survey');

test('la page est réservée au superviseur et à l\'administrateur, charge le garde, et ne manipule aucune identité de répondant', () => {
  const html = read('resultats.html');
  assert.match(html, /data-roles="supervisor survey_admin"/);
  assert.match(html, /js\/guard\.js/);
  const js = read('js/resultats.js');
  assert.ok(!/first_name|last_name|contact_value|erasure|respondent_(identity|contact)/.test(js));
  assert.ok(!/innerHTML|insertAdjacentHTML|document\.write/.test(js), 'aucune donnée injectée en HTML');
  assert.ok(!/\.style\.|setAttribute\('style'/.test(js), 'aucun style en ligne (CSP)');
});

test('les effectifs masqués (null) sont affichés « masqué », jamais comme 0 ni comme un nombre', () => {
  const js = read('js/resultats.js');
  assert.match(js, /o\.count === null/);
  assert.match(js, /masqué \(moins de 5\)/);
  assert.match(js, /v === null \? 'masqué'/);
  assert.match(js, /Moins de 5 réponses : résultats masqués/);
});

test('l\'export n\'est proposé qu\'à l\'administrateur et passe par l\'API (téléchargement local, fichier nommé par le serveur)', () => {
  const js = read('js/resultats.js');
  assert.match(js, /isAdmin && d\.campaign\.id/);
  assert.match(js, /Api\.exportCampaign\(/);
  const api = read('js/api.js');
  assert.match(api, /exportCampaign: function/);
  assert.match(api, /Accept: 'text\/csv'/);
  assert.match(api, /X-Export-Sha256/);
});

test('les routes appelées existent côté serveur', () => {
  const routes = fs.readFileSync(path.join(backend, 'routes.ts'), 'utf8');
  const api = read('js/api.js');
  for (const [fn, route] of [['reportingOverview', "'/reporting/overview'"], ['campaignResults', "'/campaigns/:id/results'"], ['campaignCrosstab', "'/campaigns/:id/crosstab'"], ['exportCampaign', "'/campaigns/:id/export'"]]) {
    assert.match(api, new RegExp(`${fn}: function`), fn);
    assert.ok(routes.includes(route), route);
  }
  assert.match(api, /'\/reporting\/overview'/);
  assert.match(api, /'\/results'/);
  assert.match(api, /'\/crosstab\?'/);
  assert.match(api, /'\/export'/);
});

test('les en-têtes lus par le navigateur sont exposés par le CORS du service', () => {
  const cors = fs.readFileSync(path.join(backend, 'cors.ts'), 'utf8');
  for (const h of ['Content-Disposition', 'X-Export-Sha256', 'X-Export-Rows']) assert.ok(cors.includes(h), h);
});

test('page et script sont dans la coquille hors ligne ; l\'administrateur et le superviseur y accèdent par un lien', () => {
  const sw = read('sw.js');
  assert.match(sw, /'resultats\.html'/);
  assert.match(sw, /'js\/resultats\.js'/);
  assert.match(read('supervision.html'), /href="resultats\.html"/);
  for (const p of ['admin', 'campagnes', 'comptes', 'detail-campagne', 'superviseurs', 'nouveau-superviseur', 'nouvel-enqueteur', 'nouvelle-campagne', 'profil-enqueteur', 'profil-superviseur']) {
    const h = read(`${p}.html`);
    assert.match(h, /href="resultats\.html"[^>]*>[\s\S]*?<span>Statistiques<\/span>/, `${p} : lien Statistiques`);
    assert.match(h, /href="resultats\.html#export"[^>]*>[\s\S]*?<span>Exports<\/span>/, `${p} : lien Exports`);
  }
});

test('le tableau de bord n\'affiche plus de graphique fixe lié à une question : il lit la vue d\'ensemble réelle', () => {
  const h = read('admin.html');
  for (const id of ['kpi-retained', 'kpi-review', 'trend30', 'camp-body']) assert.match(h, new RegExp(`id="${id}"`), id);
  const js = read('js/admin.js');
  assert.match(js, /reportingOverview\(\)/);
  assert.ok(!/innerHTML/.test(js));
});

test('le champ « sensible » et le seuil sont expliqués à l\'écran', () => {
  const html = read('resultats.html');
  assert.match(html, /moins de 5 personnes/);
  assert.match(html, /pseudonymisé/);
  assert.match(html, /sans nom, sans contact, sans texte libre/);
});
