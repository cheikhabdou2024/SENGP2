'use strict';
// Contrôle qualité (phase 3) : cohérence de l'interface avec le serveur et garanties de confidentialité.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'src');
const read = (p) => fs.readFileSync(path.join(SRC, p), 'utf8');
const migration = fs.readFileSync(path.join(__dirname, '..', '..', 'backend', 'src', 'survey', 'migrations', '013_quality_reviews.sql'), 'utf8');

test('chaque motif accepté par la base a un libellé français dans l\'interface', () => {
  const check = /reason_code\s+VARCHAR\(40\) NOT NULL CHECK \(reason_code IN \(([\s\S]*?)\)\),/.exec(migration);
  assert.ok(check, 'liste des motifs introuvable dans la migration 013');
  const codes = [...check[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
  assert.ok(codes.length >= 10);
  const js = read('js/controle.js');
  for (const c of codes) assert.match(js, new RegExp(`\\b${c}:`), `libellé manquant pour ${c}`);
});

test('les motifs proposés pour « Signaler » et « Rejeter » sont exactement les motifs humains (jamais « checked » ni un motif automatique)', () => {
  const html = read('controle.html');
  const options = [...html.matchAll(/<select id="d-reason">([\s\S]*?)<\/select>/g)][0][1];
  const values = [...options.matchAll(/value="([a-z_]+)"/g)].map((m) => m[1]);
  assert.deepEqual(values.sort(), ['confirmed_duplicate', 'consent_doubt', 'incoherent_answers', 'other', 'suspected_fabrication']);
});

test('la page est réservée au superviseur et à l\'administrateur, charge le garde, et n\'affiche ni identité ni contact de répondant', () => {
  const html = read('controle.html');
  assert.match(html, /data-roles="supervisor survey_admin"/);
  assert.match(html, /js\/guard\.js/);
  const js = read('js/controle.js');
  assert.ok(!/first_name|last_name|contact_value|respondent/.test(js), 'le script ne manipule aucune identité de répondant');
  assert.ok(!/innerHTML|insertAdjacentHTML|document\.write/.test(js));
});

test('le rejet demande une confirmation ; les décisions passent par l\'API de revue', () => {
  const js = read('js/controle.js');
  assert.match(js, /window\.confirm\(.*Rejeter cet entretien/);
  const api = read('js/api.js');
  for (const f of ['reviewQueue', 'reviewQuality', 'reviewDetail', 'reviewDecision']) assert.match(api, new RegExp(`${f}: function`));
  assert.match(api, /'\/reviews\/responses\/' \+ encodeURIComponent\(id\), body\)/);
});

test('page et script sont dans la coquille hors ligne ; le superviseur et l\'administrateur y accèdent par un lien', () => {
  const sw = read('sw.js');
  assert.match(sw, /'controle\.html'/);
  assert.match(sw, /'js\/controle\.js'/);
  assert.match(read('supervision.html'), /href="controle\.html"/);
  assert.match(read('admin.html'), /href="controle\.html"/);
});
