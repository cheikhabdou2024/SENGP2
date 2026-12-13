'use strict';
/* Test de bout en bout de l'idempotence de création des campagnes (navigateur réel, API locale) + captures.
 * Scénario central : la campagne est créée par PostgreSQL, mais la réponse est perdue avant d'arriver au navigateur ; l'administrateur
 * réessaie ; le serveur restitue le résultat initial (aucune seconde campagne, aucun « nom déjà utilisé » trompeur).
 * La perte de réponse est simulée par Playwright : la requête est réellement envoyée au serveur, puis la connexion est coupée côté navigateur.
 * NON lancé par `npm test` (demande Playwright, l'API locale avec le module Enquête et des comptes de démonstration).
 * À exécuter UNIQUEMENT contre une API et une base LOCALES de démonstration : le test crée des campagnes (noms horodatés) et supprime ses brouillons.
 * Variables : PLAYWRIGHT_MODULE, SURVEY_E2E_CHANNEL (ex. msedge), SURVEY_E2E_API, SURVEY_E2E_ADMIN, SURVEY_E2E_PASSWORD, SHOT_DIR.
 * Prérequis : `npm run build` dans survey/. */
const http = require('http');
const fs = require('fs');
const path = require('path');

const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const DIST = path.resolve(__dirname, '..', 'dist');
const SHOTS = process.env.SHOT_DIR || path.resolve(__dirname, '..', '..', 'docs', 'survey', 'screenshots', 'phase4', 'campaign-idempotency');
const API = process.env.SURVEY_E2E_API || 'http://localhost:5000';
const PASSWORD = process.env.SURVEY_E2E_PASSWORD || 'Enquete-Demo-2026';
const ADMIN = process.env.SURVEY_E2E_ADMIN || 'admin@demo.enquete';
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.webp': 'image/webp' };

if (!/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(API)) { console.error('Refus : ce test ne s’exécute que contre une API locale (SURVEY_E2E_API).'); process.exit(3); }
fs.mkdirSync(SHOTS, { recursive: true });
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : '  -> ' + detail}`);
}

const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  fs.readFile(path.join(DIST, p), (err, data) => {
    if (err) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream' });
    res.end(data);
  });
});

const STAMP = Date.now().toString(36);
const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function run() {
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const browser = await chromium.launch({ channel: process.env.SURVEY_E2E_CHANNEL || undefined });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'fr-FR', timezoneId: 'Europe/Paris' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('PAGEERROR ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|net::ERR/.test(m.text())) errors.push(m.text().slice(0, 160)); });

  await page.goto(base + '/connexion.html');
  await page.fill('#email', ADMIN);
  await page.fill('#password', PASSWORD);
  await page.click('#submit');
  await page.waitForURL((u) => !/connexion\.html/.test(u.pathname), { timeout: 15000 });
  const token = await page.evaluate(() => JSON.parse(sessionStorage.getItem('survey.session')).token);
  const call = (method, p, body, headers = {}) => page.evaluate(async ([m, url, t, b, h]) => {
    const r = await fetch(url, { method: m, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json', ...h }, body: b === undefined ? undefined : JSON.stringify(b) });
    return { status: r.status, replayed: r.headers.get('idempotency-replayed'), body: await r.json().catch(() => null) };
  }, [method, API + '/api/v1/survey' + p, token, body, headers]);
  const named = async (name) => (await call('GET', `/campaigns?q=${encodeURIComponent(name)}&limit=50`)).body.data.items.filter((c) => c.name === name);
  const created = [];
  const text = async (sel) => (await page.locator(sel).first().innerText()).replace(/\s+/g, ' ').trim();

  async function openForm() {
    await page.goto(base + '/nouvelle-campagne.html');
    await page.waitForFunction(() => document.getElementById('f-questionnaire') && !/Chargement/.test(document.getElementById('f-questionnaire').options[0].text), null, { timeout: 15000 });
  }
  async function fill(name) {
    await page.fill('#f-name', name);
    await page.fill('#f-description', 'Test idempotence E2E');
    await page.fill('#f-start', '2027-05-01');
    await page.fill('#f-end', '2027-05-31');
    await page.fill('#f-target', '600');
    if ((await page.locator('#f-questionnaire').inputValue()) === '') await page.selectOption('#f-questionnaire', { index: 1 });
  }
  const sentKeys = [];
  page.on('request', (r) => { if (r.method() === 'POST' && /\/survey\/campaigns$/.test(r.url())) sentKeys.push(r.headers()['idempotency-key']); });
  const replayed = [];
  page.on('response', (r) => { if (r.request().method() === 'POST' && /\/survey\/campaigns$/.test(r.url())) replayed.push(r.headers()['idempotency-replayed'] || null); });

  // ---------- 1. Réponse perdue après une création réussie, puis nouvel essai ----------
  const NAME = 'E2E Idempotence ' + STAMP;
  await openForm();
  const key1 = await page.evaluate(() => sessionStorage.getItem('survey.idem.campaign'));
  check('une clé d’idempotence UUID v4 est créée à l’ouverture du formulaire', V4.test(key1 || ''), String(key1));
  let lost = 0;
  await page.route('**/api/v1/survey/campaigns', async (route) => {
    if (route.request().method() !== 'POST' || lost >= 1) return route.fallback();
    lost += 1;
    await route.fetch();          // la requête atteint le serveur, qui crée la campagne…
    await route.abort('failed');  // …mais la réponse n'arrive jamais au navigateur
  });
  await fill(NAME);
  await page.click('#save');
  await page.waitForSelector('#form-error:not([hidden])');
  check('réponse perdue : message réseau, qui ne prétend pas que rien n’a été créé et rassure sur le nouvel essai', /Réseau indisponible/.test(await text('#form-error-text')) && /peut-être déjà été créée/.test(await text('#form-error-text')) && /sans risque/.test(await text('#form-error-text')), await text('#form-error-text'));
  check('la campagne a bien été créée par le serveur malgré la réponse perdue', (await named(NAME)).length === 1);
  check('le formulaire est resté rempli et le bouton est disponible pour réessayer', (await page.inputValue('#f-name')) === NAME && !(await page.locator('#save').isDisabled()));
  await page.screenshot({ path: path.join(SHOTS, 'desktop1440-01-reponse-perdue.png'), fullPage: true });
  await page.click('#save');
  await page.waitForSelector('#done:not([hidden])');
  created.push((await named(NAME))[0].id);
  check('nouvel essai : succès affiché (la campagne initiale est restituée)', /enregistrée en brouillon/.test(await text('#done-text')) && new RegExp(NAME).test(await text('#done-text')));
  check('toujours UNE seule campagne de ce nom (aucun doublon)', (await named(NAME)).length === 1);
  check('les deux envois portaient la MÊME clé', sentKeys.length === 2 && sentKeys[0] === key1 && sentKeys[1] === key1, JSON.stringify(sentKeys));
  check('le serveur a signalé un rejeu (Idempotency-Replayed) au second envoi', replayed[replayed.length - 1] === 'true', JSON.stringify(replayed));
  check('la clé est effacée après le succès (un rechargement ne la réutilise pas)', (await page.evaluate(() => sessionStorage.getItem('survey.idem.campaign'))) === null);
  await page.screenshot({ path: path.join(SHOTS, 'desktop1440-02-nouvel-essai-reussi.png'), fullPage: true });

  // ---------- 2. Vrai conflit de nom : une AUTRE intention (nouvelle clé) reste refusée ----------
  await page.click('#another');
  const key2 = await page.evaluate(() => sessionStorage.getItem('survey.idem.campaign'));
  check('« Créer une autre campagne » : nouvelle clé, différente de la première', V4.test(key2 || '') && key2 !== key1);
  await fill(NAME);
  await page.click('#save');
  await page.waitForSelector('#err-name:not([hidden])');
  check('même nom avec une nouvelle clé : NAME_TAKEN affiché sous le champ « nom » (conflit réel)', /déjà utilisé/.test(await text('#err-name')));
  check('aucune seconde campagne créée', (await named(NAME)).length === 1);
  await page.screenshot({ path: path.join(SHOTS, 'desktop1440-03-nom-reellement-pris.png'), fullPage: true });

  // ---------- 3. Rechargement de la page entre la réponse perdue et le nouvel essai ----------
  const NAME2 = 'E2E Idempotence reload ' + STAMP;
  await openForm();
  const key3 = await page.evaluate(() => sessionStorage.getItem('survey.idem.campaign'));
  lost = 0;
  await fill(NAME2);
  await page.click('#save');
  await page.waitForSelector('#form-error:not([hidden])');
  check('rechargement : la campagne a été créée malgré la réponse perdue', (await named(NAME2)).length === 1);
  await openForm(); // rechargement complet de la page
  check('rechargement : la même clé est retrouvée (sessionStorage)', (await page.evaluate(() => sessionStorage.getItem('survey.idem.campaign'))) === key3);
  await fill(NAME2);
  await page.click('#save');
  await page.waitForSelector('#done:not([hidden])');
  created.push((await named(NAME2))[0].id);
  check('rechargement puis nouvel essai : succès, toujours une seule campagne', (await named(NAME2)).length === 1 && /enregistrée en brouillon/.test(await text('#done-text')));

  // ---------- 4. Même clé, contenu différent : refus distinct du conflit de nom (API) ----------
  const key4 = require('crypto').randomUUID();
  const payload = { name: 'E2E Idempotence API ' + STAMP, description: null, starts_on: '2027-06-01', ends_on: '2027-06-30', questionnaire_id: (await call('GET', '/questionnaires/published')).body.data[0].id, target_interviews: 100 };
  const r1 = await call('POST', '/campaigns', payload, { 'Idempotency-Key': key4 });
  created.push(r1.body.data.id);
  const r2 = await call('POST', '/campaigns', payload, { 'Idempotency-Key': key4 });
  const r3 = await call('POST', '/campaigns', { ...payload, target_interviews: 101 }, { 'Idempotency-Key': key4 });
  check('API : même clé, même contenu → 201 identique et rejeu signalé', r1.status === 201 && r2.status === 201 && r2.replayed === 'true' && JSON.stringify(r1.body) === JSON.stringify(r2.body));
  check('API : même clé, contenu différent → 409 IDEMPOTENCY_KEY_REUSED (pas NAME_TAKEN)', r3.status === 409 && r3.body.code === 'IDEMPOTENCY_KEY_REUSED', JSON.stringify(r3.body));
  const bad = await call('POST', '/campaigns', payload, { 'Idempotency-Key': 'pas-un-uuid' });
  check('API : clé mal formée → 400 INVALID_IDEMPOTENCY_KEY', bad.status === 400 && bad.body.code === 'INVALID_IDEMPOTENCY_KEY');

  // ---------- 5. Requêtes simultanées depuis le navigateur ----------
  const key5 = require('crypto').randomUUID();
  const p5 = { ...payload, name: 'E2E Idempotence simultané ' + STAMP };
  const burst = await page.evaluate(async ([url, t, k, b]) => Promise.all(Array.from({ length: 8 }, () =>
    fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json', 'Idempotency-Key': k }, body: JSON.stringify(b) }).then(async (r) => ({ status: r.status, body: await r.json() })))), [API + '/api/v1/survey/campaigns', token, key5, p5]);
  const ids = new Set(burst.map((x) => x.body.data && x.body.data.id));
  if (burst[0].body.data) created.push(burst[0].body.data.id);
  check('8 envois simultanés avec la même clé : tous 201, un seul identifiant, une seule campagne', burst.every((x) => x.status === 201) && ids.size === 1 && (await named(p5.name)).length === 1, JSON.stringify(burst.map((x) => x.status)));

  check('aucune erreur JavaScript dans la page', errors.length === 0, errors.join(' | '));

  // ---------- Nettoyage : suppression des brouillons créés par ce test ----------
  for (const id of created) await call('DELETE', `/campaigns/${id}`);
  check('nettoyage : les brouillons de test sont supprimés', (await named(NAME)).length === 0 && (await named(NAME2)).length === 0);

  await browser.close();
  server.close();
  const failed = results.filter((r) => !r.ok);
  fs.writeFileSync(path.join(SHOTS, 'e2e-results.json'), JSON.stringify({ total: results.length, failed: failed.length, results }, null, 2));
  console.log(`\n${results.length - failed.length}/${results.length} vérifications réussies`);
  process.exit(failed.length ? 1 : 0);
}

run().catch((e) => { console.error(e); server.close(); process.exit(2); });
