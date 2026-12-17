'use strict';
// Phase 7 : conformité — cohérence interface / serveur et garanties.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'src');
const read = (p) => fs.readFileSync(path.join(SRC, p), 'utf8');
const routes = fs.readFileSync(path.join(__dirname, '..', '..', 'backend', 'src', 'survey', 'routes.ts'), 'utf8');

test('les routes appelées existent côté serveur', () => {
  const api = read('js/api.js');
  for (const fn of ['retentionOverview', 'erasureRequests', 'erasureRequestCreate', 'erasureRequestUpdate']) assert.match(api, new RegExp(`${fn}: function`), fn);
  for (const r of ["'/compliance/retention'", "'/erasure-requests'", "'/erasure-requests/:id'"]) assert.ok(routes.includes(r), r);
  assert.match(api, /'PATCH', '\/erasure-requests\//);
});

test('la page est réservée à l\'administrateur, sans HTML injecté ni style en ligne', () => {
  const html = read('conformite.html');
  assert.match(html, /data-roles="survey_admin"/);
  assert.match(html, /js\/guard\.js/);
  assert.ok(!/ style="|<style|onclick=/.test(html));
  const js = read('js/conformite.js');
  assert.ok(!/innerHTML|insertAdjacentHTML|document\.write|\.style\./.test(js));
});

test('le registre ne demande aucune identité du demandeur et avertit de ne pas en saisir', () => {
  const html = read('conformite.html');
  assert.match(html, /N'écrivez ni le nom ni les coordonnées/);
  assert.ok(!/type="(tel|email)"|name="(nom|prenom|email|phone)"/i.test(html));
  const js = read('js/conformite.js');
  // L'identifiant d'opération saisi est contrôlé (UUID) avant tout envoi ; une issue définitive demande confirmation.
  assert.match(js, /UUID\.test\(op\)/);
  assert.ok((js.match(/window\.confirm/g) || []).length >= 2);
});

test('le menu d\'administration mène à la conformité, la page est mise en cache hors ligne', () => {
  const sw = read('sw.js');
  assert.ok(sw.includes("'conformite.html'") && sw.includes("'js/conformite.js'"));
  const pages = fs.readdirSync(SRC).filter((f) => f.endsWith('.html') && read(f).includes('href="questionnaires.html"><svg'));
  assert.ok(pages.length >= 10);
  for (const p of pages) assert.ok(read(p).includes('href="conformite.html"'), p);
});
