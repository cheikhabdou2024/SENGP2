'use strict';
/* Test de bout en bout de « Détail d'une campagne » (navigateur réel, API locale) + captures.
 * NON lancé par `npm test` (demande Playwright, l'API locale avec le module Enquête et des comptes de démonstration).
 * À exécuter UNIQUEMENT contre une API et une base LOCALES de démonstration : le test crée des campagnes (noms horodatés),
 * en supprime les brouillons à la fin, TERMINE la campagne en cours de la base de démonstration, puis ACTIVE et TERMINE une campagne de test
 * (non supprimable ensuite) pour vérifier le verrouillage.
 * Variables : PLAYWRIGHT_MODULE, SURVEY_E2E_CHANNEL (ex. msedge), SURVEY_E2E_API, SURVEY_E2E_ADMIN / _SUPERVISOR /
 *             _INVESTIGATOR, SURVEY_E2E_PASSWORD, SHOT_DIR. Prérequis : `npm run build` dans survey/. */
const http = require('http');
const fs = require('fs');
const path = require('path');

const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const DIST = path.resolve(__dirname, '..', 'dist');
const SHOTS = process.env.SHOT_DIR || path.resolve(__dirname, '..', '..', 'docs', 'survey', 'screenshots', 'phase3', 'campaign-detail');
const API = process.env.SURVEY_E2E_API || 'http://localhost:5000';
const PASSWORD = process.env.SURVEY_E2E_PASSWORD || 'Enquete-Demo-2026';
const ADMIN = process.env.SURVEY_E2E_ADMIN || 'admin@demo.enquete';
const SUP = process.env.SURVEY_E2E_SUPERVISOR || 'sup@demo.enquete';
const INV = process.env.SURVEY_E2E_INVESTIGATOR || 'enq@demo.enquete';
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

const VIEWPORTS = {
  desktop1440: { width: 1440, height: 900, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
  tablet820: { width: 820, height: 1180, deviceScaleFactor: 1.5, isMobile: true, hasTouch: true },
  phone390: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
};
const STAMP = Date.now().toString(36);

async function run() {
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const browser = await chromium.launch({ channel: process.env.SURVEY_E2E_CHANNEL || undefined });
  const created = []; // brouillons à supprimer à la fin

  async function newPage(vp) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: vp.deviceScaleFactor, isMobile: vp.isMobile, hasTouch: vp.hasTouch, locale: 'fr-FR', timezoneId: 'Europe/Paris' });
    const page = await ctx.newPage();
    page.errors = [];
    page.on('pageerror', (e) => page.errors.push('PAGEERROR ' + e.message));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) page.errors.push(m.text().slice(0, 160)); });
    return { ctx, page };
  }
  async function login(page, email) {
    await page.goto(base + '/connexion.html');
    await page.fill('#email', email);
    await page.fill('#password', PASSWORD);
    await page.click('#submit');
    await page.waitForURL((u) => !/connexion\.html/.test(u.pathname), { timeout: 15000 });
  }
  const text = async (page, sel) => (await page.locator(sel).first().innerText()).replace(/\s+/g, ' ').trim();
  const tokenOf = (page) => page.evaluate(() => JSON.parse(sessionStorage.getItem('survey.session')).token);
  const call = (page, method, p, token, body) => page.evaluate(async ([m, url, t, b]) => {
    const r = await fetch(url, { method: m, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: b === undefined ? undefined : JSON.stringify(b) });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, [method, API + '/api/v1/survey' + p, token, body]);
  const noHScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth <= 1);
  const ready = (page) => page.waitForSelector('#detail:not([hidden])', { timeout: 10000 });

  // ---------- Préparation (API, administrateur) ----------
  const { ctx: actx, page: admin } = await newPage(VIEWPORTS.desktop1440);
  await login(admin, ADMIN);
  const token = await tokenOf(admin);
  const versions = (await call(admin, 'GET', '/questionnaires/published', token)).body.data;
  check('au moins une version de questionnaire publiée (prérequis)', versions && versions.length > 0);
  const qid = versions[0].id;
  async function mkCampaign(name, target) {
    const r = await call(admin, 'POST', '/campaigns', token, { name, description: 'Campagne de test E2E', starts_on: '2027-03-01', ends_on: '2027-03-31', questionnaire_id: qid, ...(target ? { target_interviews: target } : {}) });
    if (r.status === 201) created.push(r.body.data.id);
    return r.body.data;
  }
  const NAME = 'E2E Détail ' + STAMP;
  const camp = await mkCampaign(NAME, 800);

  // ---------- Navigation depuis la liste ----------
  await admin.goto(base + '/campagnes.html');
  await admin.fill('#q', NAME);
  await admin.waitForSelector('#rows tr', { timeout: 10000 });
  await admin.waitForFunction((n) => document.querySelectorAll('#rows tr').length === 1 && document.querySelector('#rows').innerText.includes(n), NAME);
  const href = await admin.locator('#rows a.btn-line').first().getAttribute('href');
  check('« Voir » est un lien vers le détail de CETTE campagne', href === `detail-campagne.html?id=${camp.id}`, href);
  await admin.locator('#rows a.btn-line').first().click();
  await admin.waitForURL(/detail-campagne\.html\?id=/);
  await ready(admin);

  // ---------- Contenu réel ----------
  check('nom de la campagne affiché', (await text(admin, '#camp-name')) === NAME);
  check('statut Brouillon', (await text(admin, '#camp-status')) === 'Brouillon');
  check('dates en français', (await text(admin, '#i-start')) === '01 mars 2027' && (await text(admin, '#i-end')) === '31 mars 2027');
  check('entretiens soumis = 0 et suivi vide', (await text(admin, '#kpi-interviews')) === '0' && /Aucun entretien soumis/.test(await text(admin, '#follow-empty')));
  check('objectif 800 et progression 0 %', (await text(admin, '#kpi-target')) === '800' && (await text(admin, '#kpi-progress')) === '0 %');
  check('version du questionnaire = celle associée', (await text(admin, '#i-version')) === 'V' + versions[0].version && (await text(admin, '#i-quest')) === (versions[0].title || 'Questionnaire sans titre'));
  check('aucune donnée de la maquette (campagne fictive)', !/Collecte Dakar et régions/.test(await text(admin, 'main')));
  check('bouton « Modifier l’objectif » visible (brouillon)', await admin.locator('#t-edit').isVisible());
  await admin.screenshot({ path: path.join(SHOTS, 'desktop1440-01-brouillon.png'), fullPage: true });

  // ---------- Modification de l'objectif (brouillon) ----------
  await admin.click('#t-edit');
  check('formulaire ouvert, valeur actuelle préremplie, focus dans le champ', (await admin.inputValue('#t-input')) === '800' && (await admin.evaluate(() => document.activeElement.id)) === 't-input');
  await admin.fill('#t-input', '0');
  await admin.click('#t-save');
  check('valeur invalide : message, rien d’envoyé', (await admin.locator('#t-error').isVisible()) && /entier positif/.test(await text(admin, '#t-error')));
  await admin.fill('#t-input', '1200');
  await admin.click('#t-save');
  await admin.waitForSelector('#t-saved:not([hidden])');
  check('objectif mis à jour sans rechargement', (await text(admin, '#kpi-target')) === '1 200' || (await text(admin, '#kpi-target')).replace(/\s/g, '') === '1200');
  await admin.reload(); await ready(admin);
  check('objectif persistant après rechargement', (await text(admin, '#kpi-target')).replace(/\s/g, '') === '1200');
  const apiAfter = await call(admin, 'GET', `/campaigns/${camp.id}`, token);
  check('API : objectif = 1200', apiAfter.body.data.target_interviews === 1200);
  await admin.click('#t-edit'); await admin.fill('#t-input', ''); await admin.click('#t-save');
  await admin.waitForSelector('#t-saved:not([hidden])');
  check('objectif retiré : « Objectif non défini », aucune progression chiffrée', (await text(admin, '#kpi-target')) === 'Objectif non défini' && (await text(admin, '#kpi-progress')) === 'Objectif non défini');
  await admin.reload(); await ready(admin);
  check('retrait persistant après rechargement', (await text(admin, '#kpi-target')) === 'Objectif non défini');
  await admin.screenshot({ path: path.join(SHOTS, 'desktop1440-02-sans-objectif.png'), fullPage: true });

  // ---------- Verrouillage après activation ----------
  const lockCamp = await mkCampaign('E2E Verrou ' + STAMP, 500);
  // Une seule campagne peut être « en cours » : on termine celle de la base LOCALE de démonstration (le script refuse toute API non locale).
  const running = (await call(admin, 'GET', '/campaigns?status=active&limit=50', token)).body.data.items;
  for (const r of running) await call(admin, 'POST', `/campaigns/${r.id}/status`, token, { status: 'closed' });
  const act = await call(admin, 'POST', `/campaigns/${lockCamp.id}/status`, token, { status: 'active' });
  check('activation de la campagne de test (prérequis du verrouillage)', act.status === 200, JSON.stringify(act.body));
  if (act.status === 200) {
    created.splice(created.indexOf(lockCamp.id), 1); // plus supprimable
    await admin.goto(`${base}/detail-campagne.html?id=${lockCamp.id}`); await ready(admin);
    check('campagne active : objectif affiché en lecture seule', (await text(admin, '#kpi-target')) === '500' && !(await admin.locator('#t-edit').isVisible()));
    check('campagne active : explication du verrouillage', /verrouillé/.test(await text(admin, '#t-note')));
    const patch = await call(admin, 'PATCH', `/campaigns/${lockCamp.id}/target`, token, { target_interviews: 900 });
    check('campagne active : le serveur refuse (409 TARGET_LOCKED)', patch.status === 409 && patch.body.code === 'TARGET_LOCKED', JSON.stringify(patch));
    await admin.screenshot({ path: path.join(SHOTS, 'desktop1440-03-active-verrouillee.png'), fullPage: true });
    await call(admin, 'POST', `/campaigns/${lockCamp.id}/status`, token, { status: 'closed' });
    await admin.reload(); await ready(admin);
    check('campagne terminée : objectif toujours en lecture seule', !(await admin.locator('#t-edit').isVisible()) && /verrouillé/.test(await text(admin, '#t-note')));
    const patch2 = await call(admin, 'PATCH', `/campaigns/${lockCamp.id}/target`, token, { target_interviews: null });
    check('campagne terminée : le serveur refuse aussi le retrait (409)', patch2.status === 409);
  }

  // ---------- États : introuvable, identifiant invalide ----------
  await admin.goto(`${base}/detail-campagne.html?id=00000000-0000-4000-8000-000000000000`);
  await admin.waitForSelector('#load-error:not([hidden])');
  check('campagne introuvable : message clair, pas de données', /introuvable/.test(await text(admin, '#load-error-text')) && (await admin.locator('#detail').isHidden()));
  await admin.goto(`${base}/detail-campagne.html?id=pas-un-identifiant`);
  await admin.waitForSelector('#load-error:not([hidden])');
  check('identifiant invalide : message, aucun appel de campagne', /introuvable|aucune campagne/.test(await text(admin, '#load-error-text')));
  check('aucune erreur JavaScript (administrateur)', admin.errors.length === 0, admin.errors.join(' | '));
  await actx.close();

  // ---------- Responsive ----------
  for (const [label, vp] of [['tablet820', VIEWPORTS.tablet820], ['phone390', VIEWPORTS.phone390]]) {
    const { ctx, page } = await newPage(vp);
    await login(page, ADMIN);
    await page.goto(`${base}/detail-campagne.html?id=${camp.id}`); await ready(page);
    check(`[${label}] aucun défilement horizontal`, await noHScroll(page));
    check(`[${label}] bouton d’objectif atteignable`, await page.locator('#t-edit').isVisible());
    await page.screenshot({ path: path.join(SHOTS, `${label}-01-detail.png`), fullPage: true });
    await ctx.close();
  }

  // ---------- Accès : sans session, enquêteur, superviseur ----------
  {
    const { ctx, page } = await newPage(VIEWPORTS.desktop1440);
    await page.goto(`${base}/detail-campagne.html?id=${camp.id}`);
    await page.waitForURL(/connexion\.html/);
    check('sans session : renvoi à la connexion', /connexion\.html/.test(page.url()));
    await ctx.close();
  }
  for (const [label, email, home] of [['enquêteur', INV, 'enqueteur.html'], ['superviseur', SUP, 'supervision.html']]) {
    const { ctx, page } = await newPage(VIEWPORTS.desktop1440);
    await login(page, email);
    const t = await tokenOf(page);
    await page.goto(`${base}/detail-campagne.html?id=${camp.id}`);
    await page.waitForURL(new RegExp(home.replace('.', '\\.')), { timeout: 5000 }).catch(() => {});
    check(`${label} : page de détail refusée (redirection)`, page.url().endsWith(home), page.url());
    check(`${label} : GET /campaigns/:id = 403`, (await call(page, 'GET', `/campaigns/${camp.id}`, t)).status === 403);
    check(`${label} : PATCH objectif = 403`, (await call(page, 'PATCH', `/campaigns/${camp.id}/target`, t, { target_interviews: 5 })).status === 403);
    await ctx.close();
  }

  // ---------- Nettoyage : suppression des brouillons créés par ce test ----------
  const { ctx: cctx, page: clean } = await newPage(VIEWPORTS.desktop1440);
  await login(clean, ADMIN);
  const ct = await tokenOf(clean);
  for (const id of created) await call(clean, 'DELETE', `/campaigns/${id}`, ct);
  await cctx.close();

  await browser.close();
  server.close();
  const failed = results.filter((r) => !r.ok);
  fs.writeFileSync(path.join(SHOTS, 'e2e-results.json'), JSON.stringify({ total: results.length, failed: failed.length, results }, null, 2));
  console.log(`\n${results.length - failed.length}/${results.length} vérifications réussies`);
  process.exit(failed.length ? 1 : 0);
}

run().catch((e) => { console.error(e); server.close(); process.exit(2); });
