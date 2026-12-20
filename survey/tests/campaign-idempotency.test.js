'use strict';
/* Idempotence de la création des campagnes (phase 4.1), côté navigateur : clé d'idempotence (UUID v4) par intention de création,
 * conservée aux nouveaux essais et au rechargement, renouvelée après un succès ou un refus qui la déclare inutilisable, en-tête
 * envoyé par api.js, messages d'erreur. Les garanties serveur sont testées dans backend/tests-survey/integration. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { Node_, boot, settle, ok, fail } = require('./fake-dom');

const src = path.resolve(__dirname, '..', 'src');
const read = (f) => fs.readFileSync(path.join(src, f), 'utf8');
global.window = undefined;
const D = require(path.join(src, 'js', 'dashboard.js'));
globalThis.SurveyDashboard = D;
const C = require(path.join(src, 'js', 'campaigns.js'));
const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const KEY_STORE = 'survey.idem.campaign';
const QID = '3f2b8c1e-5d4a-4b6f-9a7e-1c2d3e4f5a6b';

// ------------------------------------------------------------------ fonctions pures
test('clé d’idempotence : UUID v4 aléatoire, avec ou sans crypto.randomUUID', () => {
  const a = C.newIdempotencyKey();
  const b = C.newIdempotencyKey();
  assert.match(a, V4);
  assert.notEqual(a, b);
  assert.equal(C.isIdempotencyKey(a), true);
  const fallback = C.newIdempotencyKey({ getRandomValues: (arr) => { for (let i = 0; i < arr.length; i++) arr[i] = (i * 37 + 11) % 256; return arr; } });
  assert.match(fallback, V4);
  for (const bad of ['', 'abc', '6ba7b810-9dad-11d1-80b4-00c04fd430c8', ' ' + a, null, undefined]) assert.equal(C.isIdempotencyKey(bad), false, String(bad));
});

test('messages : réseau perdu (nouvel essai sans risque), clé déjà liée à un autre contenu, vrai nom pris, validation', () => {
  const net = C.serverError({ status: 0 });
  assert.match(net.message, /Réseau indisponible/);
  assert.match(net.message, /peut-être déjà été créée/);
  assert.match(net.message, /réessayer sans risque/);
  assert.equal(net.renewKey, undefined);
  const reused = C.serverError({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
  assert.equal(reused.renewKey, true);
  assert.equal(reused.field, undefined, 'un conflit de clé n’est jamais présenté comme un conflit de nom');
  assert.match(reused.message, /contenu différent/);
  assert.doesNotMatch(reused.message, /nom est déjà utilisé/);
  const name = C.serverError({ status: 409, code: 'NAME_TAKEN' });
  assert.equal(name.field, 'name');
  assert.match(name.message, /déjà utilisé/);
  assert.equal(name.renewKey, undefined);
  assert.equal(C.serverError({ status: 400, code: 'INVALID_IDEMPOTENCY_KEY' }).renewKey, true);
  assert.equal(C.serverError({ status: 400, code: 'INVALID_DATES' }).renewKey, undefined);
  assert.equal(C.serverError({ status: 500 }).renewKey, undefined);
});

// ------------------------------------------------------------------ api.js : l'en-tête
function apiWith(fetchImpl) {
  const sandbox = {
    window: { SURVEY_API_BASE: 'http://api.local/api/v1/survey', SurveySession: { load: () => ({ token: 'T' }), clear() {} } },
    fetch: fetchImpl, location: { pathname: '/nouvelle-campagne.html', replace() {} }, console,
  };
  vm.runInNewContext(read('js/api.js'), sandbox);
  return sandbox.window.SurveyApi;
}
const okFetch = (calls) => async (url, init) => { calls.push({ url, init }); return { ok: true, status: 201, json: async () => ({ data: {} }) }; };

test('api.js : createCampaign envoie la clé dans l’en-tête Idempotency-Key ; sans clé, aucun en-tête ; les autres appels n’en ont pas', async () => {
  const calls = [];
  const api = apiWith(okFetch(calls));
  const key = C.newIdempotencyKey();
  await api.createCampaign({ name: 'X' }, key);
  await api.createCampaign({ name: 'X' });
  await api.publishedQuestionnaires();
  assert.equal(calls[0].init.method, 'POST');
  assert.match(calls[0].url, /\/campaigns$/);
  assert.equal(calls[0].init.headers['Idempotency-Key'], key);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer T');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.equal(JSON.parse(calls[0].init.body).name, 'X');
  assert.ok(!('Idempotency-Key' in calls[1].init.headers));
  assert.ok(!('Idempotency-Key' in calls[2].init.headers));
});

// ------------------------------------------------------------------ page : cycle de vie de la clé
function memoryStorage(initial) {
  const m = new Map(Object.entries(initial || {}));
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); }, _m: m };
}
const pageBoot = (api, storage) => boot({
  src, htmlFile: 'nouvelle-campagne.html', scriptFile: 'nouvelle-campagne.js', api,
  libs: { SurveyCampaigns: C },
  globals: { sessionStorage: storage, Option: function (label, value) { const o = new Node_('option'); o.textContent = label; o.value = value; return o; } },
});
const versions = ok([{ id: QID, version: 1, title: 'Questionnaire', key: 'k', published_at: '2026-01-01T00:00:00Z', origin_campaign: 'O' }]);
const fillForm = (nodes, over = {}) => {
  nodes['f-name'].value = over.name || 'Collecte Dakar';
  nodes['f-description'].value = '';
  nodes['f-start'].value = '2027-03-01';
  nodes['f-end'].value = '2027-03-31';
  nodes['f-target'].value = '';
};
const submit = async (nodes) => { nodes.form.fire('submit'); await settle(); };

test('page : une clé UUID v4 est créée à l’ouverture, conservée en sessionStorage et envoyée avec la création', async () => {
  const sent = [];
  const storage = memoryStorage();
  const { nodes } = pageBoot({ publishedQuestionnaires: () => versions, createCampaign: (p, k) => { sent.push([p, k]); return ok({ id: 'c1', name: p.name, questionnaire_version: 1 }); } }, storage); await settle();
  const key = storage.getItem(KEY_STORE);
  assert.match(key, V4);
  fillForm(nodes); await submit(nodes);
  assert.equal(sent.length, 1);
  assert.equal(sent[0][1], key);
  assert.equal(sent[0][0].name, 'Collecte Dakar');
  assert.ok(!('Idempotency-Key' in sent[0][0]) && !('key' in sent[0][0]), 'la clé voyage en en-tête, pas dans le corps');
});

test('page : réseau perdu puis nouvel essai = MÊME clé ; le nouvel essai aboutit sans doublon côté interface', async () => {
  const keys = [];
  const answers = [fail(0), fail(0), ok({ id: 'c1', name: 'Collecte Dakar', questionnaire_version: 1 })];
  const { nodes } = pageBoot({ publishedQuestionnaires: () => versions, createCampaign: (p, k) => { keys.push(k); return answers.shift(); } }, memoryStorage()); await settle();
  fillForm(nodes);
  await submit(nodes);
  assert.equal(nodes['form-error'].hidden, false);
  assert.match(nodes['form-error-text'].textContent, /peut-être déjà été créée/);
  assert.match(nodes['form-error-text'].textContent, /sans risque/);
  assert.equal(nodes.save.disabled, false, 'le bouton est de nouveau disponible pour réessayer');
  await submit(nodes);
  await submit(nodes);
  assert.equal(keys.length, 3);
  assert.equal(new Set(keys).size, 1, 'la même clé à chaque essai');
  assert.equal(nodes.done.hidden, false);
  assert.equal(nodes.form.hidden, true);
});

test('page : rechargement de la page = même clé (même onglet) ; clé invalide ou absente = nouvelle clé', async () => {
  const storage = memoryStorage();
  pageBoot({ publishedQuestionnaires: () => versions }, storage); await settle();
  const first = storage.getItem(KEY_STORE);
  pageBoot({ publishedQuestionnaires: () => versions }, storage); await settle();
  assert.equal(storage.getItem(KEY_STORE), first);
  const garbage = memoryStorage({ [KEY_STORE]: 'pas-un-uuid' });
  pageBoot({ publishedQuestionnaires: () => versions }, garbage); await settle();
  assert.match(garbage.getItem(KEY_STORE), V4);
  const broken = { getItem() { throw new Error('stockage bloqué'); }, setItem() { throw new Error('stockage bloqué'); }, removeItem() { throw new Error('stockage bloqué'); } };
  const sent = [];
  const { nodes } = pageBoot({ publishedQuestionnaires: () => versions, createCampaign: (p, k) => { sent.push(k); return ok({ id: 'c', name: 'x', questionnaire_version: 1 }); } }, broken); await settle();
  fillForm(nodes); await submit(nodes);
  assert.match(sent[0], V4, 'sans stockage, la clé reste en mémoire pour la page');
});

test('page : succès → clé effacée ; « Créer une autre campagne » → nouvelle clé, différente, utilisée pour la création suivante', async () => {
  const sent = [];
  const storage = memoryStorage();
  const { nodes } = pageBoot({ publishedQuestionnaires: () => versions, createCampaign: (p, k) => { sent.push(k); return ok({ id: `c${sent.length}`, name: p.name, questionnaire_version: 1 }); } }, storage); await settle();
  const first = storage.getItem(KEY_STORE);
  fillForm(nodes); await submit(nodes);
  assert.equal(storage.getItem(KEY_STORE), null, 'un rechargement après succès ne réutilise pas la clé');
  nodes.another.fire('click');
  const second = storage.getItem(KEY_STORE);
  assert.match(second, V4);
  assert.notEqual(second, first);
  fillForm(nodes, { name: 'Une autre campagne' }); await submit(nodes);
  assert.deepEqual(sent, [first, second]);
});

test('page : une erreur de validation ou un vrai nom déjà pris conserve la clé (le serveur n’a rien enregistré)', async () => {
  const keys = [];
  const answers = [fail(409, 'NAME_TAKEN'), fail(400, 'INVALID_DATES'), fail(500), ok({ id: 'c1', name: 'x', questionnaire_version: 1 })];
  const storage = memoryStorage();
  const { nodes } = pageBoot({ publishedQuestionnaires: () => versions, createCampaign: (p, k) => { keys.push(k); return answers.shift(); } }, storage); await settle();
  fillForm(nodes);
  await submit(nodes);
  assert.equal(nodes['err-name'].hidden, false);
  assert.match(nodes['err-name'].textContent, /déjà utilisé/);
  await submit(nodes);
  await submit(nodes);
  await submit(nodes);
  assert.equal(new Set(keys).size, 1);
  assert.equal(keys.length, 4);
});

test('page : IDEMPOTENCY_KEY_REUSED → message distinct du conflit de nom, aucun champ en erreur, clé renouvelée pour la demande suivante', async () => {
  const keys = [];
  const answers = [fail(409, 'IDEMPOTENCY_KEY_REUSED'), ok({ id: 'c1', name: 'Autre', questionnaire_version: 1 })];
  const storage = memoryStorage();
  const { nodes } = pageBoot({ publishedQuestionnaires: () => versions, createCampaign: (p, k) => { keys.push(k); return answers.shift(); } }, storage); await settle();
  const first = storage.getItem(KEY_STORE);
  fillForm(nodes);
  await submit(nodes);
  assert.equal(nodes['form-error'].hidden, false);
  assert.match(nodes['form-error-text'].textContent, /contenu différent/);
  assert.match(nodes['form-error-text'].textContent, /liste des campagnes/);
  assert.equal(nodes['err-name'].hidden, true, 'pas présenté comme un nom déjà utilisé');
  const renewed = storage.getItem(KEY_STORE);
  assert.match(renewed, V4);
  assert.notEqual(renewed, first);
  fillForm(nodes, { name: 'Autre' }); await submit(nodes);
  assert.deepEqual(keys, [first, renewed]);
});

test('page : double soumission = un seul envoi ; bouton désactivé pendant l’envoi', async () => {
  const sent = []; let release;
  const { nodes } = pageBoot({ publishedQuestionnaires: () => versions, createCampaign: (p, k) => { sent.push(k); return new Promise((r) => { release = r; }); } }, memoryStorage()); await settle();
  fillForm(nodes);
  nodes.form.fire('submit'); nodes.form.fire('submit'); nodes.form.fire('submit');
  assert.equal(sent.length, 1);
  assert.equal(nodes.save.disabled, true);
  release({ ok: true, status: 201, data: { id: 'c', name: 'x', questionnaire_version: 1 } }); await settle();
  assert.equal(nodes.done.hidden, false);
});

test('structure : la clé n’est jamais mise dans le corps, jamais journalisée, et aucune donnée personnelle n’est stockée', () => {
  const js = read('js/nouvelle-campagne.js');
  assert.match(js, /sessionStorage/);
  assert.ok(!/localStorage/.test(js), 'jamais le stockage persistant');
  assert.ok(!/console\./.test(js));
  assert.match(js, /createCampaign\(check\.payload, state\.key\)/);
  const store = js.slice(js.indexOf('var KEY_STORE'), js.indexOf('state.key = readKey()'));
  assert.ok(!/name|email|description|payload/.test(store), 'seule la clé est conservée');
});
