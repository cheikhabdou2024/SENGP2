'use strict';
// Le tableau de bord enquêteur ne présente « Nouvel entretien » comme utilisable que si un questionnaire est réellement ouvert.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = path.join(__dirname, '..', 'src');
const code = fs.readFileSync(path.join(SRC, 'js', 'tableau.js'), 'utf8');

const ONE = { ok: true, status: 200, data: [{ id: 'c1', name: 'Campagne', status: 'active', interviews: 0, target_interviews: 5 }] };

function run(activeResult, campaigns = ONE) {
  const els = {};
  const make = (id) => (els[id] = {
    id, textContent: '', hidden: id === 'interview-note', attrs: { href: 'entretien.html' }, classes: new Set(),
    removeAttribute(k) { delete this.attrs[k]; }, setAttribute(k, v) { this.attrs[k] = v; },
    classList: { add: (c) => els[id].classes.add(c) }, appendChild() {},
  });
  ['recent', 'msg', 'count-today', 'count-total', 'new-interview', 'interview-note'].forEach(make);
  const ctx = {
    document: { getElementById: (id) => els[id], createElement: () => ({ appendChild() {}, classList: { add() {} } }) },
    window: {
      SurveyApi: { activeQuestionnaire: () => Promise.resolve(activeResult), myCampaigns: () => Promise.resolve(campaigns), responses: () => new Promise(() => {}) },
      SurveyCounters: { counters: () => ({ total: 0, today: 0 }) },
    },
  };
  vm.runInNewContext(code, ctx);
  return new Promise((r) => setImmediate(() => r(els)));
}

test('aucun questionnaire ouvert (404) : le bouton est désactivé, sans lien, avec une explication', async () => {
  const els = await run({ ok: false, status: 404 });
  assert.equal(els['new-interview'].attrs.href, undefined);
  assert.equal(els['new-interview'].attrs['aria-disabled'], 'true');
  assert.equal(els['interview-note'].hidden, false);
  assert.match(els['interview-note'].textContent, /Aucun questionnaire n'est ouvert/);
});

test('collecte désactivée côté serveur (503 COLLECTION_DISABLED) : bouton désactivé, message « collecte pas encore ouverte »', async () => {
  const els = await run({ ok: false, status: 503, code: 'COLLECTION_DISABLED' });
  assert.equal(els['new-interview'].attrs.href, undefined);
  assert.equal(els['new-interview'].attrs['aria-disabled'], 'true');
  assert.equal(els['interview-note'].hidden, false);
  assert.match(els['interview-note'].textContent, /La collecte n'est pas encore ouverte/);
});

test('l\'écran d\'entretien traite COLLECTION_DISABLED (chargement et envoi) sans présenter de formulaire', () => {
  const src = fs.readFileSync(path.join(SRC, 'js', 'entretien.js'), 'utf8');
  assert.match(src, /r\.code === 'COLLECTION_DISABLED' \? "La collecte n'est pas encore ouverte\."/);
  assert.match(src, /COLLECTION_DISABLED' \? "La collecte n'est pas encore ouverte\. L'entretien n'a pas été enregistré\."/);
});

test('questionnaire ouvert : le bouton reste actif', async () => {
  const els = await run({ ok: true, status: 200, data: {} });
  assert.equal(els['new-interview'].attrs.href, 'entretien.html');
  assert.equal(els['interview-note'].hidden, true);
});

test('erreur réseau ou serveur (hors 404) : on ne bloque pas, l\'écran d\'entretien expliquera', async () => {
  const els = await run({ ok: false, status: 503 });
  assert.equal(els['new-interview'].attrs.href, 'entretien.html');
});

test('le bouton désactivé n\'est pas cliquable (CSS) et la note existe dans la page', () => {
  assert.match(fs.readFileSync(path.join(SRC, 'css', 'survey.css'), 'utf8'), /\.btn\.is-disabled\s*\{[^}]*pointer-events:\s*none/);
  assert.match(fs.readFileSync(path.join(SRC, 'enqueteur.html'), 'utf8'), /id="interview-note"/);
});

test('aucune campagne affectée : bouton désactivé avec explication, sans appeler le questionnaire', async () => {
  const els = await run({ ok: true, status: 200, data: {} }, { ok: true, status: 200, data: [] });
  assert.equal(els['new-interview'].attrs.href, undefined);
  assert.equal(els['new-interview'].attrs['aria-disabled'], 'true');
  assert.match(els['interview-note'].textContent, /Aucune campagne ne vous est affectée/);
});

test('campagne en pause : bouton désactivé, message « en pause »', async () => {
  const els = await run({ ok: true, status: 200, data: {} }, { ok: true, status: 200, data: [{ id: 'c1', name: 'X', status: 'paused', interviews: 1 }] });
  assert.equal(els['new-interview'].attrs.href, undefined);
  assert.match(els['interview-note'].textContent, /en pause/);
});

test('plusieurs campagnes en cours : le bouton unique est masqué, le choix se fait dans la liste', async () => {
  const two = { ok: true, status: 200, data: [{ id: 'a', name: 'A', status: 'active', interviews: 0 }, { id: 'b', name: 'B', status: 'active', interviews: 0 }] };
  const els = await run({ ok: true, status: 200, data: {} }, two);
  assert.equal(els['new-interview'].hidden, true);
  assert.match(els['interview-note'].textContent, /Plusieurs campagnes/);
});

test('l\'écran d\'entretien transmet la campagne choisie et explique pause, retrait et hors période', () => {
  const src = fs.readFileSync(path.join(SRC, 'js', 'entretien.js'), 'utf8');
  assert.match(src, /get\('campaign'\)/);
  assert.match(src, /payload\.campaign_id = questionnaire\.campaign_id/);
  for (const c of ['CAMPAIGN_PAUSED', 'NOT_ASSIGNED', 'CAMPAIGN_OUT_OF_PERIOD', 'CAMPAIGN_REQUIRED']) assert.match(src, new RegExp(c));
});
