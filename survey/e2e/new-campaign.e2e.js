'use strict';
/* Test de bout en bout du formulaire « Nouvelle campagne » (navigateur réel, API locale) + captures.
 * NON lancé par `npm test` (demande Playwright, l'API locale avec le module Enquête et des comptes de démonstration).
 * Variables : PLAYWRIGHT_MODULE, SURVEY_E2E_CHANNEL (ex. msedge), SURVEY_E2E_API, SURVEY_E2E_ADMIN / _SUPERVISOR /
 *             _INVESTIGATOR, SURVEY_E2E_PASSWORD, SHOT_DIR. Prérequis : `npm run build` dans survey/.
 * Les scénarios « simulés » (API interceptée) ne servent qu'à tester l'affichage : états, erreurs, concurrence. */
const http = require('http');
const fs = require('fs');
const path = require('path');

const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const DIST = path.resolve(__dirname, '..', 'dist');
const SHOTS = process.env.SHOT_DIR || path.resolve(__dirname, '..', '..', 'docs', 'survey', 'screenshots', 'phase3', 'new-campaign');
const API = process.env.SURVEY_E2E_API || 'http://localhost:5000';
const PASSWORD = process.env.SURVEY_E2E_PASSWORD || 'Enquete-Demo-2026';
const ADMIN = process.env.SURVEY_E2E_ADMIN || 'admin@demo.enquete';
const SUP = process.env.SURVEY_E2E_SUPERVISOR || 'sup@demo.enquete';
const INV = process.env.SURVEY_E2E_INVESTIGATOR || 'enq@demo.enquete';
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.webp': 'image/webp' };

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
  laptop1100: { width: 1100, height: 800, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
  tablet820: { width: 820, height: 1180, deviceScaleFactor: 1.5, isMobile: true, hasTouch: true },
  phone390: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  phone360: { width: 360, height: 640, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
};
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*', 'content-type': 'application/json' };
const ok = (data, status = 200) => ({ status, headers: CORS, body: JSON.stringify({ success: true, data }) });
const fail = (status, code, message = 'Erreur', errors) => ({ status, headers: CORS, body: JSON.stringify({ success: false, message, ...(code ? { code } : {}), ...(errors ? { errors } : {}) }) });
const STAMP = Date.now().toString(36);
const CAFE = 'Étude Été Café ' + STAMP;
const VER = (n, id) => ({ id: id || `00000000-0000-4000-8000-00000000000${n}`, version: n, title: 'Questionnaire simulé', key: 'k', published_at: '2026-01-01T00:00:00Z', origin_campaign: 'Origine' });

async function run() {
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const browser = await chromium.launch({ channel: process.env.SURVEY_E2E_CHANNEL || undefined });

  async function newPage(vp) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: vp.deviceScaleFactor, isMobile: vp.isMobile, hasTouch: vp.hasTouch, locale: 'fr-FR', timezoneId: 'Europe/Paris' });
    const page = await ctx.newPage();
    page.errors = [];
    page.posts = [];
    page.on('pageerror', (e) => page.errors.push('PAGEERROR ' + e.message));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) page.errors.push(m.text().slice(0, 160)); });
    page.on('request', (r) => { if (r.method() === 'POST' && /\/api\/v1\/survey\/campaigns$/.test(r.url())) page.posts.push(r.postData()); });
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
  const api = (page, p, token) => page.evaluate(async ([url, t]) => { const r = await fetch(url, { headers: { Authorization: 'Bearer ' + t } }); return { status: r.status, body: await r.json().catch(() => null) }; }, [API + '/api/v1/survey' + p, token]);
  const open = async (page) => { await page.goto(base + '/nouvelle-campagne.html'); await page.waitForFunction(() => document.getElementById('f-questionnaire') && !/Chargement/.test(document.getElementById('f-questionnaire').options[0].textContent)); };
  const fillValid = async (page, name, extra = {}) => {
    await page.fill('#f-name', name);
    await page.fill('#f-description', extra.description || '');
    await page.fill('#f-start', extra.start || '2027-03-01');
    await page.fill('#f-end', extra.end || '2027-03-31');
    if (extra.target !== undefined) await page.fill('#f-target', String(extra.target));
  };
  const errText = async (page, f) => ((await page.locator(`#err-${f}`).isVisible()) ? text(page, `#err-${f}`) : '');

  // ---------- Permissions ----------
  {
    const { ctx, page } = await newPage(VIEWPORTS.desktop1440);
    await page.goto(base + '/nouvelle-campagne.html');
    await page.waitForURL(/connexion\.html/);
    check('sans session : nouvelle-campagne.html renvoie à la connexion', /connexion\.html/.test(page.url()));
    await ctx.close();
  }
  for (const [label, email, home] of [['enquêteur', INV, 'enqueteur.html'], ['superviseur', SUP, 'supervision.html']]) {
    const { ctx, page } = await newPage(VIEWPORTS.desktop1440);
    await login(page, email);
    const token = await tokenOf(page);
    await page.goto(base + '/nouvelle-campagne.html');
    await page.waitForURL(new RegExp(home.replace('.', '\\.')), { timeout: 5000 }).catch(() => {});
    check(`${label} : nouvelle-campagne.html est refusée (redirection)`, page.url().endsWith(home), page.url());
    check(`${label} : aucun formulaire affiché`, (await page.locator('#form').count()) === 0);
    const g = await api(page, '/questionnaires/published', token);
    check(`${label} : GET /questionnaires/published = 403`, g.status === 403, String(g.status));
    const w = await page.evaluate(async ([url, t]) => (await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: '{}' })).status, [API + '/api/v1/survey/campaigns', token]);
    check(`${label} : POST /campaigns = 403`, w === 403, String(w));
    await ctx.close();
  }

  // ---------- Affichage et mise en page, 5 largeurs ----------
  for (const [name, vp] of Object.entries(VIEWPORTS)) {
    const { ctx, page } = await newPage(vp);
    const tag = `[${name}]`;
    await login(page, ADMIN);
    await open(page);
    const token = await tokenOf(page);
    const published = (await api(page, '/questionnaires/published', token)).body.data;

    check(`${tag} titre, sous-titre et fil d'Ariane`, (await text(page, 'h1')) === 'Nouvelle campagne' && /Configurez une nouvelle campagne de collecte/.test(await text(page, '.head-title p')) && (await text(page, '.crumbs')).includes('Campagnes') && (await text(page, '.crumbs [aria-current="page"]')) === 'Nouvelle campagne');
    check(`${tag} menu : « Campagnes » sélectionné, logo officiel et « Survey »`, (await text(page, '.nav-item.is-active')) === 'Campagnes' && /Survey/.test(await text(page, '.wm-tag')) && (await page.locator('.logo-plate img').evaluate((i) => i.complete && i.naturalWidth > 0)));
    check(`${tag} quatre cartes dans l'ordre`, JSON.stringify(await page.locator('#form .fbody h2').evaluateAll((els) => els.map((e) => e.textContent.replace(/\s+/g, ' ').trim()))) === JSON.stringify(['Informations générales', 'Période de collecte', 'Questionnaire', 'Objectif de collecte (facultatif)']), (await page.locator('#form .fbody h2').evaluateAll((els) => els.map((e) => e.textContent.replace(/\s+/g, ' ').trim()))).join('|'));
    check(`${tag} libellés et placeholders de la maquette`, (await page.getAttribute('#f-name', 'placeholder')) === 'Saisissez le nom de la campagne' && (await page.getAttribute('#f-description', 'placeholder')) === 'Décrivez brièvement l’objectif et le périmètre de la campagne' && (await page.getAttribute('#f-target', 'placeholder')) === 'Ex. : 2 000');
    check(`${tag} quatre champs obligatoires marqués d'une étoile`, (await page.locator('.req').count()) === 4);
    check(`${tag} champs de date de type date, objectif numérique`, (await page.getAttribute('#f-start', 'type')) === 'date' && (await page.getAttribute('#f-end', 'type')) === 'date' && (await page.getAttribute('#f-target', 'type')) === 'number');
    check(`${tag} menu des versions = API (${published.length})`, (await page.locator('#f-questionnaire option').count()) === (published.length > 1 ? published.length + 1 : published.length));
    if (published.length === 1) {
      check(`${tag} une seule version : sélectionnée et badge V${published[0].version}`, (await page.inputValue('#f-questionnaire')) === published[0].id && (await text(page, '#ver-badge')) === `V${published[0].version}` && /Version \d/.test(await page.locator('#f-questionnaire option:checked').innerText()));
    }
    check(`${tag} pied : information brouillon, « Annuler » et « Enregistrer comme brouillon »`, /La campagne sera créée en brouillon\. Son activation sera une action séparée\./.test(await text(page, '.foot-info')) && (await text(page, '#cancel')) === 'Annuler' && /Enregistrer comme brouillon/.test(await text(page, '#save')));
    check(`${tag} bouton d'enregistrement actif quand une version est disponible`, !(await page.locator('#save').isDisabled()));

    const m = await page.evaluate(() => {
      const vw = window.innerWidth;
      const small = [];
      document.querySelectorAll('button:not(:disabled), a[href], select:not(:disabled), input, textarea').forEach((el) => {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && r.height < 44 && !el.closest('.skip') && !el.closest('.sr')) small.push(`${el.tagName}#${el.id || el.className}:${Math.round(r.height)}`);
      });
      const clipped = [];
      document.querySelectorAll('.form-card, .fsec, .finput, .ibox, .foot-btns *').forEach((el) => { const r = el.getBoundingClientRect(); if (r.width > 0 && (r.right > vw + 1 || r.left < -1)) clipped.push(el.className || el.tagName); });
      return { overflowX: document.documentElement.scrollWidth - vw, small, clipped, font: getComputedStyle(document.body).fontFamily, cols: getComputedStyle(document.querySelector('.fgrid')).gridTemplateColumns.split(' ').length };
    });
    check(`${tag} aucun défilement horizontal`, m.overflowX <= 1, `débord ${m.overflowX}px`);
    check(`${tag} aucun élément rogné`, m.clipped.length === 0, m.clipped.join(','));
    check(`${tag} cibles actives >= 44 px`, m.small.length === 0, m.small.join(', '));
    check(`${tag} police Inter`, /Inter/.test(m.font));
    check(`${tag} ${vp.width >= 900 ? 'deux colonnes' : 'une colonne'} dans les cartes`, m.cols === (vp.width >= 900 ? 2 : 1), String(m.cols));
    check(`${tag} menu latéral ${vp.width >= 1100 ? 'visible' : 'escamoté'}`, (await page.locator('#sidebar').evaluate((el) => el.getBoundingClientRect().right > 0)) === (vp.width >= 1100));
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(SHOTS, `${name}-01-formulaire.png`), fullPage: true });
    check(`${tag} aucune erreur console`, page.errors.length === 0, page.errors.join(' | '));
    await ctx.close();
  }

  // ---------- Validation locale et envoi : API réelle ----------
  let createdId = null;
  {
    const { ctx, page } = await newPage(VIEWPORTS.desktop1440);
    await login(page, ADMIN);
    await open(page);
    const token = await tokenOf(page);
    const before = (await api(page, '/campaigns?limit=50', token)).body.data;
    const published = (await api(page, '/questionnaires/published', token)).body.data;

    // a. soumission vide
    await page.click('#save');
    check('vide : erreurs sur le nom et les deux dates, rien n\'est envoyé', (await errText(page, 'name')).includes('Saisissez le nom') && (await errText(page, 'starts_on')).includes('date de début') && (await errText(page, 'ends_on')).includes('date de fin') && page.posts.length === 0);
    check('vide : bandeau d\'alerte et focus sur le premier champ en erreur', (await page.locator('#form-error').isVisible()) && (await page.evaluate(() => document.activeElement.id)) === 'f-name');
    check('vide : champs marqués aria-invalid', (await page.getAttribute('#f-name', 'aria-invalid')) === 'true' && (await page.getAttribute('#f-start', 'aria-invalid')) === 'true');
    await page.screenshot({ path: path.join(SHOTS, 'etat-01-erreurs-champs.png'), fullPage: true });
    // la saisie efface l'erreur du champ
    await page.fill('#f-name', 'Un nom');
    check('saisie : l\'erreur du champ disparaît', !(await page.locator('#err-name').isVisible()) && !(await page.locator('#f-name').getAttribute('aria-invalid')));

    // b. valeurs incorrectes
    await fillValid(page, 'ab');
    await page.click('#save');
    check('nom trop court : message précis', /au moins 3 caractères/.test(await errText(page, 'name')) && page.posts.length === 0);
    await fillValid(page, 'Nom valide', { start: '2027-04-10', end: '2027-04-01' });
    await page.click('#save');
    check('date de fin avant le début : message précis', /postérieure ou égale/.test(await errText(page, 'ends_on')) && page.posts.length === 0);
    for (const bad of ['0', '-5', '1.5', '1e3']) {
      await fillValid(page, 'Nom valide', { target: bad });
      await page.click('#save');
      check(`objectif « ${bad} » refusé`, /entier positif/.test(await errText(page, 'target_interviews')) && page.posts.length === 0);
    }
    await fillValid(page, 'Nom valide', { target: '' });
    await page.locator('#f-target').press('e'); // saisie que le navigateur refuse (badInput)
    await page.click('#save');
    check('objectif illisible (saisie « e ») : signalé, rien envoyé', /entier positif/.test(await errText(page, 'target_interviews')) && page.posts.length === 0);
    await page.fill('#f-description', 'd'.repeat(401).slice(0, 400));
    check('description : champ limité à 400 caractères', (await page.inputValue('#f-description')).length <= 400);
    await page.fill('#f-description', 'd'.repeat(301));
    await page.fill('#f-target', '');
    await page.click('#save');
    check('description de plus de 300 caractères refusée', /300 caractères au plus/.test(await errText(page, 'description')) && page.posts.length === 0);
    await page.fill('#f-description', '');

    // c. création réussie (nom avec accents et casse)
    await fillValid(page, '  ' + CAFE + '  ', { description: 'Périmètre : Dakar et régions', start: '2027-03-01', end: '2027-03-31', target: 2000 });
    await page.click('#save');
    await page.waitForSelector('#done:not([hidden])');
    check('succès : exactement une requête de création', page.posts.length === 1, String(page.posts.length));
    const sent = JSON.parse(page.posts[0]);
    check('succès : charge utile = saisie nettoyée, sans statut ni version', sent.name === CAFE && sent.starts_on === '2027-03-01' && sent.ends_on === '2027-03-31' && sent.target_interviews === 2000 && sent.questionnaire_id === published[0].id && !('status' in sent) && !('questionnaire_version' in sent), JSON.stringify(sent));
    check('succès : confirmation claire (nom, brouillon, version)', (await text(page, '#done-text')).includes(CAFE) && /brouillon/.test(await text(page, '#done-text')) && /Campagne créée en brouillon/.test(await text(page, '#done h2')) && /action séparée/.test(await text(page, '#done')));
    await page.screenshot({ path: path.join(SHOTS, 'etat-02-succes.png'), fullPage: true });
    const after = (await api(page, '/campaigns?limit=50&sort=created&dir=desc', token)).body.data;
    const created = after.items.find((c) => c.name === CAFE);
    createdId = created && created.id;
    check('serveur : campagne en brouillon, version exacte, objectif, dates', !!created && created.status === 'draft' && created.questionnaire_id === published[0].id && created.questionnaire_version === published[0].version && created.target_interviews === 2000 && created.starts_on === '2027-03-01' && created.ends_on === '2027-03-31' && created.description === 'Périmètre : Dakar et régions', JSON.stringify(created));
    check('serveur : une campagne de plus, les autres inchangées', after.total === before.total + 1 && JSON.stringify(after.items.filter((c) => c.id !== createdId).sort((a, b) => a.id.localeCompare(b.id))) === JSON.stringify(before.items.slice().sort((a, b) => a.id.localeCompare(b.id))));
    check('serveur : la campagne en cours est toujours la même, aucune activation', after.summary.active === before.summary.active && after.items.filter((c) => c.status === 'active').map((c) => c.id).join() === before.items.filter((c) => c.status === 'active').map((c) => c.id).join());
    // la campagne se retrouve en tête de la liste
    await page.click('#back-list');
    await page.waitForURL(/campagnes\.html/);
    await page.waitForFunction(() => document.querySelectorAll('#rows tr').length > 0);
    check('liste : la campagne créée apparaît en tête avec le statut « Brouillon »', (await text(page, '#rows tr:first-child')).includes(CAFE) && /Brouillon/.test(await text(page, '#rows tr:first-child')));

    // d. nom déjà utilisé (casse et accents ignorés)
    await open(page);
    page.posts.length = 0;
    await fillValid(page, 'ETUDE ETE CAFE ' + STAMP.toUpperCase(), { description: 'Texte conservé' });
    await page.click('#save');
    await page.waitForFunction(() => !document.getElementById('err-name').hidden);
    check('doublon : message NAME_TAKEN compréhensible sous le champ nom', /déjà utilisé/.test(await errText(page, 'name')) && /accents/.test(await errText(page, 'name')));
    check('doublon : la saisie est conservée et le formulaire reste modifiable', (await page.inputValue('#f-description')) === 'Texte conservé' && (await page.inputValue('#f-name')) === 'ETUDE ETE CAFE ' + STAMP.toUpperCase() && !(await page.locator('#save').isDisabled()) && (await page.evaluate(() => document.activeElement.id)) === 'f-name');
    check('doublon : une seule requête, aucune campagne créée', page.posts.length === 1 && (await api(page, '/campaigns?limit=50', token)).body.data.total === after.total);
    await page.screenshot({ path: path.join(SHOTS, 'etat-03-nom-deja-utilise.png'), fullPage: true });
    check('doublon : aucune erreur console inattendue', page.errors.length === 0, page.errors.join(' | '));

    // f. navigation
    await page.click('#cancel');
    await page.waitForURL(/campagnes\.html/);
    check('« Annuler » revient à la liste des campagnes', /campagnes\.html$/.test(page.url()));
    await open(page);
    await page.click('.crumbs a[href="campagnes.html"]');
    await page.waitForURL(/campagnes\.html/);
    check('fil d\'Ariane : « Campagnes » revient à la liste', /campagnes\.html$/.test(page.url()));
    await page.click('#new-campaign');
    await page.waitForURL(/nouvelle-campagne\.html/);
    check('la liste mène au formulaire par « Nouvelle campagne »', /nouvelle-campagne\.html$/.test(page.url()));
    await ctx.close();
  }

  // ---------- Double soumission (réseau lent) : API réelle ----------
  {
    const { ctx, page } = await newPage(VIEWPORTS.desktop1440);
    await login(page, ADMIN);
    await open(page);
    await page.route('**/api/v1/survey/campaigns', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      await new Promise((r) => setTimeout(r, 1500));
      return route.fallback();
    });
    await fillValid(page, 'Double clic ' + Date.now());
    await page.dblclick('#save');
    await page.locator('#save').click({ force: true }).catch(() => {});
    await page.keyboard.press('Enter').catch(() => {});
    check('double soumission : pendant l\'envoi, bouton désactivé et libellé « Enregistrement… »', (await page.locator('#save').isDisabled()) && /Enregistrement…/.test(await text(page, '#save')) && (await page.getAttribute('#form', 'aria-busy')) === 'true');
    await page.waitForSelector('#done:not([hidden])');
    await page.waitForTimeout(600);
    check('double soumission : une seule requête de création', page.posts.length === 1, String(page.posts.length));
    await ctx.close();
  }

  // ---------- États et erreurs : API interceptée ----------
  async function mocked(vp, versionsHandler, postHandler, fn) {
    const { ctx, page } = await newPage(vp);
    await login(page, ADMIN);
    page.gets = 0;
    await page.route('**/api/v1/survey/questionnaires/published', async (route) => { page.gets += 1; return versionsHandler(route, page.gets); });
    await page.route('**/api/v1/survey/campaigns', async (route) => { if (route.request().method() === 'POST') return postHandler(route); return route.fallback(); });
    await open(page);
    await fn(page);
    await ctx.close();
  }
  const D = VIEWPORTS.desktop1440;

  await mocked(D, (route) => route.fulfill(ok([])), (route) => route.fulfill(ok({})), async (page) => {
    check('aucune version publiée : état explicite', /Aucun questionnaire publié n’est disponible/.test(await text(page, '#q-state')) && /Aucun questionnaire publié disponible/.test(await page.locator('#f-questionnaire option').first().innerText()));
    check('aucune version publiée : liste désactivée, enregistrement impossible', (await page.locator('#f-questionnaire').isDisabled()) && (await page.locator('#save').isDisabled()));
    await page.locator('#form').evaluate((f) => f.requestSubmit());
    check('aucune version publiée : même en forçant l\'envoi, rien ne part', page.posts.length === 0);
    await page.screenshot({ path: path.join(SHOTS, 'etat-04-aucun-questionnaire.png'), fullPage: true });
  });

  await mocked(D, async (route, n) => { if (n === 1) return route.fulfill(fail(500)); return route.fulfill(ok([VER(1)])); }, (route) => route.fulfill(ok({})), async (page) => {
    check('chargement des versions en échec : message et « Réessayer », enregistrement impossible', /Impossible de charger les versions publiées/.test(await text(page, '#q-state')) && (await page.locator('#q-retry').isVisible()) && (await page.locator('#save').isDisabled()));
    await page.screenshot({ path: path.join(SHOTS, 'etat-05-erreur-versions.png'), fullPage: true });
    await page.click('#q-retry');
    await page.waitForFunction(() => !document.getElementById('f-questionnaire').disabled);
    check('« Réessayer » recharge les versions et réactive l\'enregistrement', page.gets === 2 && !(await page.locator('#save').isDisabled()) && (await text(page, '#ver-badge')) === 'V1');
  });

  await mocked(D, (route) => route.fulfill({ ...ok([VER(1), VER(2), VER(3)]), headers: CORS }), (route) => route.fulfill(ok({ id: 'x', name: 'Choix précis', questionnaire_version: 2 }, 201)), async (page) => {
    check('plusieurs versions : aucune présélectionnée, invitation à choisir', (await page.inputValue('#f-questionnaire')) === '' && /Sélectionnez une version publiée/.test(await page.locator('#f-questionnaire option').first().innerText()) && (await page.locator('#ver-badge').isHidden()));
    const labels = await page.locator('#f-questionnaire option').allInnerTexts();
    check('plusieurs versions : titre et version affichés pour chacune', labels.slice(1).join('|') === 'Questionnaire simulé — Version 1|Questionnaire simulé — Version 2|Questionnaire simulé — Version 3', labels.join('|'));
    await fillValid(page, 'Choix précis');
    await page.click('#save');
    check('plusieurs versions : sans choix, enregistrement refusé avec message', /Sélectionnez la version/.test(await errText(page, 'questionnaire_id')) && page.posts.length === 0);
    await page.selectOption('#f-questionnaire', VER(2).id);
    check('plusieurs versions : badge de la version choisie (V2), erreur effacée', (await text(page, '#ver-badge')) === 'V2' && !(await page.locator('#err-questionnaire_id').isVisible()));
    await page.screenshot({ path: path.join(SHOTS, 'etat-06-choix-version.png'), fullPage: true });
    await page.click('#save');
    await page.waitForSelector('#done:not([hidden])');
    check('plusieurs versions : la version CHOISIE (pas la plus récente) est envoyée', JSON.parse(page.posts[0]).questionnaire_id === VER(2).id, page.posts[0]);
  });

  let attempt = 0;
  await mocked(D, (route) => route.fulfill(ok([VER(1)])), async (route) => {
    attempt += 1;
    if (attempt === 1) return route.fulfill(fail(500, undefined, 'boom'));
    if (attempt === 2) return route.abort('failed');
    if (attempt === 3) return route.fulfill(fail(403, undefined, 'Insufficient permissions'));
    if (attempt === 4) return route.fulfill(fail(400, 'INVALID_DATES', 'ends_on must not be before starts_on'));
    if (attempt === 5) return route.fulfill(fail(400, 'INVALID_QUESTIONNAIRE', 'x'));
    return route.fulfill(ok({ id: 'x', name: 'Après erreurs', questionnaire_version: 1 }, 201));
  }, async (page) => {
    await fillValid(page, 'Après erreurs', { description: 'Conservée', target: 300 });
    await page.click('#save');
    await page.waitForFunction(() => !document.getElementById('form-error').hidden);
    check('erreur serveur 500 : message, rien de perdu, bouton de nouveau actif', /n’a pas été créée/.test(await text(page, '#form-error')) && (await page.inputValue('#f-description')) === 'Conservée' && (await page.inputValue('#f-target')) === '300' && !(await page.locator('#save').isDisabled()));
    await page.screenshot({ path: path.join(SHOTS, 'etat-07-erreur-serveur.png'), fullPage: true });
    await page.click('#save');
    await page.waitForFunction(() => /Réseau indisponible/.test(document.getElementById('form-error-text').textContent));
    check('réseau indisponible : message qui invite à vérifier la liste avant de réessayer', /peut-être déjà été créée/.test(await text(page, '#form-error')) && !(await page.locator('#save').isDisabled()));
    await page.click('#save');
    await page.waitForFunction(() => /Accès refusé/.test(document.getElementById('form-error-text').textContent));
    check('accès refusé (403) : message dédié', /seul un administrateur/.test(await text(page, '#form-error')));
    await page.click('#save');
    await page.waitForFunction(() => !document.getElementById('err-ends_on').hidden);
    check('dates refusées par le serveur : message sous la date de fin', /postérieure ou égale/.test(await errText(page, 'ends_on')));
    await page.click('#save');
    await page.waitForFunction(() => !document.getElementById('err-questionnaire_id').hidden);
    check('version refusée par le serveur : message sous le questionnaire, liste rechargée', /n’est pas valide|n’est plus publiée/.test(await errText(page, 'questionnaire_id')) && page.gets === 2, `gets=${page.gets}`);
    await page.click('#save');
    await page.waitForSelector('#done:not([hidden])');
    check('après les erreurs, un nouvel essai aboutit (6 requêtes au total)', page.posts.length === 6, String(page.posts.length));
    await page.click('#another');
    check('« Créer une autre campagne » : formulaire vidé et de nouveau utilisable', (await page.inputValue('#f-name')) === '' && (await page.inputValue('#f-target')) === '' && (await page.locator('#form').isVisible()) && (await page.locator('#done').isHidden()));
  });

  await mocked(D, (route) => route.fulfill(ok([VER(1)])), (route) => route.fulfill(fail(401, undefined, 'Unauthorized')), async (page) => {
    await fillValid(page, 'Session expirée');
    await page.click('#save');
    await page.waitForURL(/connexion\.html\?expired=1/, { timeout: 8000 });
    check('session expirée (401) : retour à la connexion avec message', /expired=1/.test(page.url()) && /session a expiré/.test(await text(page, '#msg')));
  });

  // ---------- Mobile : validation et succès ----------
  {
    const { ctx, page } = await newPage(VIEWPORTS.phone360);
    await login(page, ADMIN);
    await open(page);
    await page.click('#save');
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(SHOTS, 'phone360-02-erreurs.png'), fullPage: true });
    check('[phone360] erreurs visibles sans défilement horizontal', (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 1 && (await errText(page, 'name')) !== '');
    await ctx.close();
  }

  await browser.close();
  server.close();
  const failed = results.filter((r) => !r.ok);
  fs.writeFileSync(path.join(SHOTS, 'e2e-results.json'), JSON.stringify({ total: results.length, failed: failed.length, results }, null, 2));
  console.log(`\n${results.length - failed.length}/${results.length} vérifications réussies`);
  process.exit(failed.length ? 1 : 0);
}

run().catch((e) => { console.error(e); server.close(); process.exit(2); });
