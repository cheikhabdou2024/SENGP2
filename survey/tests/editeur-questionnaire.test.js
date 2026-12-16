'use strict';
// Phase 6 : éditeur de questionnaires — cohérence interface / serveur et garanties.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'src');
const read = (p) => fs.readFileSync(path.join(SRC, p), 'utf8');
const BACK = path.join(__dirname, '..', '..', 'backend', 'src', 'survey');
const routes = fs.readFileSync(path.join(BACK, 'routes.ts'), 'utf8');

test('les routes appelées existent côté serveur', () => {
  const api = read('js/api.js');
  for (const fn of ['questionnairesList', 'questionnaireGet', 'questionnaireCreate', 'questionnaireSave', 'questionnairePublish', 'questionnaireRetire']) assert.match(api, new RegExp(`${fn}: function`), fn);
  for (const r of ["'/questionnaires'", "'/questionnaires/:id'", "'/questionnaires/:id/publish'", "'/questionnaires/:id/retire'"]) assert.ok(routes.includes(r), r);
  assert.match(api, /'PUT', '\/questionnaires\/'/);
});

test('l\'éditeur est réservé à l\'administrateur, sans HTML injecté ni style en ligne', () => {
  for (const p of ['questionnaires', 'editeur-questionnaire']) {
    const html = read(`${p}.html`);
    assert.match(html, /data-roles="survey_admin"/, p);
    assert.match(html, /js\/guard\.js/, p);
    assert.ok(!/ style="|<style|onclick=/.test(html), p);
    const js = read(`js/${p}.js`);
    assert.ok(!/innerHTML|insertAdjacentHTML|document\.write|\.style\./.test(js), p);
  }
});

test('publication : confirmation juridique obligatoire, double confirmation, aperçu', () => {
  const html = read('editeur-questionnaire.html');
  assert.match(html, /id="legal"/);
  assert.match(html, /<button id="publish"[^>]*disabled/);
  assert.match(html, /validé juridiquement/);
  const js = read('js/editeur-questionnaire.js');
  assert.match(js, /questionnairePublish\(id, true\)/);
  assert.match(js, /window\.confirm\('Publier cette version/);
  assert.match(js, /\$\('publish'\)\.disabled = !\$\('legal'\)\.checked/);
  assert.match(js, /renderPreview/);
});

test('un publié ou retiré n\'est jamais modifiable depuis l\'écran : champs verrouillés, nouvelle version par copie', () => {
  const js = read('js/editeur-questionnaire.js');
  assert.match(js, /st\.editable = q\.status === 'draft'/);
  assert.match(js, /\.disabled = !st\.editable/);
  assert.match(js, /as: 'new_version'/);
});

test('logique conditionnelle : seulement vers une question précédente ; les conditions devenues invalides sont retirées', () => {
  const js = read('js/editeur-questionnaire.js');
  assert.match(js, /x\.number < q\.number/);
  assert.match(js, /function fixConditions/);
});

test('chaque code de problème du validateur serveur a un message français (ou un repli explicite)', () => {
  const validate = fs.readFileSync(path.join(BACK, 'questionnaire', 'validate.ts'), 'utf8');
  const codes = [...new Set([...validate.matchAll(/bad\([^,]+, '([a-z_]+)'\)/g)].map((m) => m[1]))];
  assert.ok(codes.length > 20);
  const js = read('js/editeur-questionnaire.js');
  const important = ['title_required', 'consent_required', 'consent_text_required', 'options_min_two', 'question_label_required', 'visible_if_unknown_or_later_question', 'consent_version_reused_with_other_text'];
  for (const c of important) { assert.ok(codes.includes(c) || c === 'consent_version_reused_with_other_text', c); assert.match(js, new RegExp(`\\b${c}:`), c); }
  assert.match(js, /'Problème : '/);
});

test('la langue de l\'entretien suit celle du questionnaire', () => {
  assert.match(read('js/flow.js'), /language: \(def && typeof def\.language === 'string' && def\.language\) \|\| 'fr'/);
});

test('menu et coquille hors ligne', () => {
  const sw = read('sw.js');
  for (const p of ['questionnaires', 'editeur-questionnaire']) { assert.ok(sw.includes(`'${p}.html'`), p); assert.ok(sw.includes(`'js/${p}.js'`), p); }
  for (const p of ['admin', 'campagnes', 'comptes', 'superviseurs']) assert.match(read(`${p}.html`), /href="questionnaires\.html"[^>]*>[\s\S]*?<span>Questionnaires<\/span>/, p);
});
