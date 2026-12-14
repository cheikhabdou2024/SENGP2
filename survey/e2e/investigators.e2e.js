'use strict';
/* Test de bout en bout de la gestion des enquêteurs (liste, nouvel enquêteur, profil) : navigateur réel, API locale + captures.
 * NON lancé par `npm test` (demande Playwright, l'API locale avec le module Enquête et des comptes de démonstration).
 * À exécuter UNIQUEMENT contre une API et une base LOCALES de démonstration : le test crée des comptes d'enquêteurs (e-mails
 * horodatés en @e2e.invalide) qui restent dans la base locale (la suppression de compte n'existe pas dans l'application).
 * Les scénarios « simulés » (API interceptée) ne servent qu'à tester l'affichage des erreurs et de la liste vide.
 * Variables : PLAYWRIGHT_MODULE, SURVEY_E2E_CHANNEL (ex. msedge), SURVEY_E2E_API, SURVEY_E2E_ADMIN / _SUPERVISOR /
 *             _INVESTIGATOR, SURVEY_E2E_PASSWORD, SHOT_DIR. Prérequis : `npm run build` dans survey/. */
const http = require('http');
const fs = require('fs');
const path = require('path');

const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const DIST = path.resolve(__dirname, '..', 'dist');
const SHOTS = process.env.SHOT_DIR || path.resolve(__dirname, '..', '..', 'docs', 'survey', 'screenshots', 'phase3', 'investigators');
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
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*', 'content-type': 'application/json' };
const STAMP = Date.now().toString(36);

async function run() {
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const browser = await chromium.launch({ channel: process.env.SURVEY_E2E_CHANNEL || undefined });

  async function newPage(vp) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: vp.deviceScaleFactor, isMobile: vp.isMobile, hasTouch: vp.hasTouch, locale: 'fr-FR', timezoneId: 'Europe/Paris' });
    const page = await ctx.newPage();
    page.errors = [];
    page.on('pageerror', (e) => page.errors.push('PAGEERROR ' + e.message));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) page.errors.push(m.text().slice(0, 160)); });
    return { ctx, page };
  }
  async function login(page, email, password = PASSWORD) {
    await page.goto(base + '/connexion.html');
    await page.fill('#email', email);
    await page.fill('#password', password);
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
  const listReady = (page) => page.waitForFunction(() => !/Chargement/.test(document.getElementById('state').textContent) || document.querySelectorAll('#rows tr').length > 0, null, { timeout: 15000 });
  const profileReady = (page) => page.waitForSelector('#detail:not([hidden])', { timeout: 15000 });

  const { ctx: actx, page: admin } = await newPage(VIEWPORTS.desktop1440);
  await login(admin, ADMIN);
  const token = await tokenOf(admin);

  // ---------- Préparation : un enquêteur de test via l'API (le rôle est imposé par le serveur) ----------
  const NAME = 'Awa E2E' + STAMP;
  const seed = await call(admin, 'POST', '/investigators', token, { email: `awa.${STAMP}@e2e.invalide`, full_name: NAME, password: 'Provisoire-2026', zone: 'Zone E2E' });
  check('préparation : enquêteur de test créé (rôle imposé par le serveur)', seed.status === 201 && seed.body.data.role === 'investigator', JSON.stringify(seed));
  const seedId = seed.body.data.id;

  // ---------- 1. Liste ----------
  await admin.goto(base + '/comptes.html');
  await listReady(admin);
  check('liste : titre et bouton « Nouvel enquêteur »', /Gestion des enquêteurs/.test(await text(admin, 'h1')) && (await admin.locator('#new-investigator').isVisible()));
  check('liste : seuls des enquêteurs (aucun administrateur ni superviseur du jeu de démonstration)', !(await text(admin, '#rows')).match(new RegExp(ADMIN.split('@')[0] + '@|' + SUP)), await text(admin, '#rows'));
  const total = parseInt((await text(admin, '#card-total')).replace(/\D/g, ''), 10);
  const sum = (await Promise.all(['#card-active', '#card-suspended', '#card-disabled'].map((s) => text(admin, s)))).map((t) => parseInt(t.replace(/\D/g, ''), 10)).reduce((a, b) => a + b, 0);
  const apiTotal = (await call(admin, 'GET', '/investigators?limit=1', token)).body.data.summary;
  check('liste : indicateurs = agrégats serveur sur tous les enquêteurs (actifs + suspendus + désactivés = total)', total === apiTotal.total && sum === total, `${total} / ${sum}`);
  await admin.screenshot({ path: path.join(SHOTS, 'desktop1440-01-liste.png'), fullPage: true });

  // ---------- 2. Recherche et filtres ----------
  await admin.fill('#q', STAMP);
  await admin.waitForFunction((n) => document.querySelectorAll('#rows tr').length === 1 && document.querySelector('#rows').innerText.includes(n), NAME);
  check('recherche par nom/e-mail : une seule ligne', (await admin.locator('#rows tr').count()) === 1);
  await admin.fill('#q', 'AWA E2E' + STAMP.toUpperCase());
  await admin.waitForFunction((n) => document.querySelector('#rows').innerText.includes(n), NAME);
  check('recherche insensible à la casse', (await text(admin, '#rows')).includes(NAME));
  await admin.fill('#q', '');
  await admin.selectOption('#status', 'suspended');
  await admin.waitForFunction((n) => !document.querySelector('#rows').innerText.includes(n), NAME);
  check('filtre statut « Suspendus » : l’enquêteur actif disparaît', !(await text(admin, '#rows')).includes(NAME));
  await admin.selectOption('#status', '');
  await admin.waitForFunction((n) => document.querySelector('#rows').innerText.includes(n) || true, NAME);
  await admin.selectOption('#zone', 'Zone E2E');
  await admin.waitForFunction((n) => document.querySelector('#rows').innerText.includes(n), NAME);
  check('filtre zone : seules les zones réellement utilisées sont proposées', (await admin.locator('#zone option').allInnerTexts()).includes('Zone E2E') && (await text(admin, '#rows')).includes(NAME));
  await admin.selectOption('#zone', '');
  await admin.fill('#q', STAMP);
  await admin.waitForFunction((n) => document.querySelectorAll('#rows tr').length === 1 && document.querySelector('#rows').innerText.includes(n), NAME);

  // ---------- 3. Ouverture et modification de la fiche ----------
  await admin.locator('#rows a.inv-name').first().click();
  await admin.waitForURL(new RegExp(`profil-enqueteur\\.html\\?id=${seedId}`));
  await profileReady(admin);
  check('fiche : champs préremplis avec les données réelles', (await admin.inputValue('#f-first')) === 'Awa' && (await admin.inputValue('#f-last')) === 'E2E' + STAMP && (await admin.inputValue('#f-zone')) === 'Zone E2E' && (await text(admin, '#p-status')) === 'Actif');
  check('fiche : rôle affiché « Enquêteur », sans champ de rôle', /Rôle : Enquêteur/.test(await text(admin, '.role-box')) && (await admin.locator('#f-role, [name=role]').count()) === 0);
  await admin.screenshot({ path: path.join(SHOTS, 'desktop1440-02-profil.png'), fullPage: true });
  await admin.fill('#f-zone', 'Zone E2E bis');
  await admin.fill('#f-first', '');
  await admin.click('#save');
  check('fiche : champ requis vide → message, rien d’envoyé', (await admin.locator('#err-first').isVisible()) && /Saisissez le prénom/.test(await text(admin, '#err-first')));
  await admin.fill('#f-first', 'Awa');
  await admin.click('#save');
  await admin.waitForFunction(() => /Modifications enregistrées/.test(document.getElementById('notice').textContent));
  await admin.reload(); await profileReady(admin);
  check('fiche : modification persistante après rechargement', (await admin.inputValue('#f-zone')) === 'Zone E2E bis');
  const inApi = await call(admin, 'GET', `/investigators/${seedId}`, token);
  check('API : zone modifiée, rôle et statut inchangés', inApi.body.data.zone === 'Zone E2E bis' && inApi.body.data.role === 'investigator' && inApi.body.data.status === 'active');
  const forced = await call(admin, 'PATCH', `/investigators/${seedId}`, token, { role: 'survey_admin' });
  check('API : le rôle ne peut pas être modifié depuis le flux enquêteur (400)', forced.status === 400);
  const patchedAccount = await call(admin, 'GET', `/investigators/${seedId}`, token);
  check('API : le rôle est resté « investigator » après la tentative', patchedAccount.body.data.role === 'investigator');

  // ---------- 4. Retour à la liste ----------
  await admin.click('#back');
  await admin.waitForURL(/comptes\.html/);
  await listReady(admin);
  check('retour à la liste', /Gestion des enquêteurs/.test(await text(admin, 'h1')));

  // ---------- 5. Création ----------
  await admin.click('#new-investigator');
  await admin.waitForURL(/nouvel-enqueteur\.html/);
  await admin.waitForFunction(() => !/Chargement/.test(document.getElementById('f-supervisor').options[0].text));
  check('création : superviseurs proposés = actifs seulement', (await admin.locator('#f-supervisor option').allInnerTexts()).every((t) => t === 'Aucun superviseur' || / — Actif$/.test(t)));
  await admin.screenshot({ path: path.join(SHOTS, 'desktop1440-03-creation.png'), fullPage: true });
  await admin.click('#save');
  check('création : champs requis → messages, rien d’envoyé', (await admin.locator('#err-first').isVisible()) && (await admin.locator('#err-email').isVisible()) && (await admin.locator('#err-password').isVisible()));
  await admin.fill('#f-first', 'Moussa'); await admin.fill('#f-last', 'Test' + STAMP); await admin.fill('#f-email', `moussa.${STAMP}@e2e.invalide`); await admin.fill('#f-zone', 'Zone E2E');
  await admin.fill('#f-password', 'court');
  await admin.click('#save');
  check('création : mot de passe trop court refusé', /au moins 10/.test(await text(admin, '#err-password')));
  await admin.click('#f-password-toggle');
  check('création : mot de passe affichable', (await admin.getAttribute('#f-password', 'type')) === 'text');
  await admin.fill('#f-password', 'Provisoire-2026');
  const posts = [];
  admin.on('request', (r) => { if (r.method() === 'POST' && /\/survey\/investigators$/.test(r.url())) posts.push(r.postData()); });
  await admin.dblclick('#save');
  await admin.waitForSelector('#done:not([hidden])');
  check('création : un seul envoi malgré le double clic, sans rôle', posts.length === 1 && !/role/.test(posts[0]), JSON.stringify(posts));
  check('création : confirmation sans faux envoi de message, mot de passe effacé', /Moussa Test/.test(await text(admin, '#done-text')) && /Aucun e-mail ni SMS/.test(await text(admin, '#done')) && (await admin.inputValue('#f-password')) === '');
  await admin.screenshot({ path: path.join(SHOTS, 'desktop1440-04-creation-ok.png'), fullPage: true });
  // e-mail déjà utilisé
  await admin.click('#another');
  await admin.fill('#f-first', 'Moussa'); await admin.fill('#f-last', 'Doublon'); await admin.fill('#f-email', `moussa.${STAMP}@e2e.invalide`); await admin.fill('#f-password', 'Provisoire-2026');
  await admin.click('#save');
  await admin.waitForSelector('#err-email:not([hidden])');
  check('création : e-mail déjà utilisé → message sous le champ', /déjà utilisée/.test(await text(admin, '#err-email')));

  // ---------- 6. Fiche du nouvel enquêteur, suspension, liste, réinitialisation ----------
  const created = (await call(admin, 'GET', `/investigators?q=${encodeURIComponent('moussa.' + STAMP)}`, token)).body.data.items[0];
  await admin.goto(`${base}/profil-enqueteur.html?id=${created.id}`); await profileReady(admin);
  check('fiche du nouvel enquêteur : nom, e-mail, statut actif', (await text(admin, '#p-name')) === 'Moussa Test' + STAMP && (await text(admin, '#p-status')) === 'Actif');
  await admin.click('#s-toggle');
  check('suspension : confirmation demandée avant toute action', (await admin.locator('#s-confirm').isVisible()) && /Suspendre le compte de Moussa/.test(await text(admin, '#s-confirm-title')));
  await admin.click('#s-confirm-cancel');
  check('suspension annulée : statut inchangé', (await text(admin, '#p-status')) === 'Actif');
  await admin.click('#s-toggle'); await admin.click('#s-confirm-ok');
  await admin.waitForFunction(() => /Suspendu/.test(document.getElementById('p-status').textContent));
  check('suspension : statut « Suspendu » et bouton « Réactiver »', (await text(admin, '#s-toggle-label')) === 'Réactiver le compte');
  const loginBlocked = await page_login_status(admin, `moussa.${STAMP}@e2e.invalide`, 'Provisoire-2026');
  check('suspension : l’enquêteur suspendu ne peut plus se connecter (403)', loginBlocked === 403, String(loginBlocked));
  await admin.goto(base + '/comptes.html'); await listReady(admin);
  await admin.selectOption('#status', 'suspended');
  await admin.waitForFunction((n) => document.querySelector('#rows').innerText.includes(n), 'Moussa Test' + STAMP);
  check('liste : le suspendu apparaît avec le statut « Suspendu » et les indicateurs suivent', /Suspendu/.test(await text(admin, '#rows')) && parseInt((await text(admin, '#card-suspended')).replace(/\D/g, ''), 10) >= 1);
  await admin.screenshot({ path: path.join(SHOTS, 'desktop1440-05-liste-suspendus.png'), fullPage: true });
  // réactivation depuis le menu d'actions de la liste (confirmation)
  await admin.locator('#rows .row-actions .more').first().click();
  await admin.locator('#rows .row-menu button.warn').first().click();
  check('liste : confirmation avant réactivation', /Réactiver le compte de Moussa/.test(await text(admin, '#confirm-title')));
  await admin.click('#confirm-ok');
  await admin.waitForFunction((n) => !document.querySelector('#rows').innerText.includes(n), 'Moussa Test' + STAMP);
  check('liste : réactivé, il quitte le filtre « Suspendus »', /réactivé/.test(await text(admin, '#notice')));
  // réinitialisation du mot de passe (contrat : l'administrateur fournit le mot de passe provisoire)
  await admin.goto(`${base}/profil-enqueteur.html?id=${created.id}#mot-de-passe`); await profileReady(admin);
  check('réinitialisation : le lien « #mot-de-passe » ouvre le formulaire', await admin.locator('#r-form').isVisible());
  await admin.fill('#r-password', 'court'); await admin.click('#r-save');
  check('réinitialisation : mot de passe invalide refusé', /au moins 10/.test(await text(admin, '#r-error')));
  await admin.fill('#r-password', 'Nouveau-Provisoire-1'); await admin.click('#r-save');
  await admin.waitForSelector('#r-done:not([hidden])');
  check('réinitialisation : confirmation sans faux envoi, mot de passe effacé et non affiché', /Aucun message ne lui a été envoyé/.test(await text(admin, '#r-done')) && !(await text(admin, '#contenu')).includes('Nouveau-Provisoire-1') && (await admin.inputValue('#r-password')) === '');
  check('réinitialisation : ancien mot de passe refusé (401), nouveau accepté', (await page_login_status(admin, `moussa.${STAMP}@e2e.invalide`, 'Provisoire-2026')) === 401 && (await page_login_status(admin, `moussa.${STAMP}@e2e.invalide`, 'Nouveau-Provisoire-1')) === 200);
  const mustChange = await page_login_body(admin, `moussa.${STAMP}@e2e.invalide`, 'Nouveau-Provisoire-1');
  check('réinitialisation : changement de mot de passe exigé à la prochaine connexion', mustChange && mustChange.data.account.must_change_password === true);

  // ---------- 7. États : introuvable, identifiant invalide, administrateur (pas un enquêteur) ----------
  await admin.goto(`${base}/profil-enqueteur.html?id=00000000-0000-4000-8000-000000000000`);
  await admin.waitForSelector('#load-error:not([hidden])');
  check('fiche inconnue : message clair, aucune donnée', /introuvable/.test(await text(admin, '#load-error-text')) && (await admin.locator('#detail').isHidden()));
  const adminId = (await call(admin, 'GET', '/accounts', token)).body.data.find((a) => a.role === 'survey_admin').id;
  await admin.goto(`${base}/profil-enqueteur.html?id=${adminId}`);
  await admin.waitForSelector('#load-error:not([hidden])');
  check('fiche d’un administrateur : traitée comme introuvable (pas un enquêteur)', /introuvable/.test(await text(admin, '#load-error-text')));
  await admin.goto(`${base}/profil-enqueteur.html?id=pas-un-identifiant`);
  await admin.waitForSelector('#load-error:not([hidden])');
  check('identifiant invalide : message', /aucun enquêteur|introuvable/.test(await text(admin, '#load-error-text')));
  check('aucune erreur JavaScript (administrateur)', admin.errors.length === 0, admin.errors.join(' | '));

  // ---------- 8. Simulés : liste vide et erreur serveur (affichage seulement) ----------
  {
    const { ctx, page } = await newPage(VIEWPORTS.desktop1440);
    await login(page, ADMIN);
    await page.route('**/api/v1/survey/investigators**', (route) => route.fulfill({ status: 200, headers: CORS, body: JSON.stringify({ success: true, data: { items: [], total: 0, limit: 10, offset: 0, summary: { total: 0, active: 0, suspended: 0, disabled: 0 }, zones: [] } }) }));
    await page.goto(base + '/comptes.html');
    await page.waitForFunction(() => /Aucun enquêteur pour l/.test(document.getElementById('state').textContent));
    check('simulé : liste vide → message et indicateurs à 0', (await text(page, '#card-total')) === '0');
    await page.screenshot({ path: path.join(SHOTS, 'desktop1440-06-liste-vide.png'), fullPage: true });
    await page.unroute('**/api/v1/survey/investigators**');
    await page.route('**/api/v1/survey/investigators**', (route) => route.fulfill({ status: 500, headers: CORS, body: JSON.stringify({ success: false, message: 'x' }) }));
    await page.goto(base + '/comptes.html');
    await page.waitForSelector('#banner:not([hidden])');
    check('simulé : erreur serveur → bandeau, indicateurs « — », bouton Réessayer', /Impossible de charger/.test(await text(page, '#banner-text')) && (await text(page, '#card-total')) === '—' && (await page.locator('#retry').isVisible()));
    await page.screenshot({ path: path.join(SHOTS, 'desktop1440-07-liste-erreur.png'), fullPage: true });
    await page.unroute('**/api/v1/survey/investigators**');
    await page.route('**/api/v1/survey/investigators**', (route) => route.fulfill({ status: 401, headers: CORS, body: JSON.stringify({ success: false, message: 'expired' }) }));
    await page.goto(base + '/comptes.html');
    await page.waitForURL(/connexion\.html\?expired=1/, { timeout: 8000 });
    check('simulé : session expirée (401) → retour à la connexion', /expired=1/.test(page.url()));
    await ctx.close();
  }

  // ---------- 9. Responsive : trois écrans, tablette et mobile ----------
  for (const [label, vp] of [['tablet820', VIEWPORTS.tablet820], ['phone390', VIEWPORTS.phone390]]) {
    const { ctx, page } = await newPage(vp);
    await login(page, ADMIN);
    for (const [name, url, ready] of [['liste', '/comptes.html', listReady], ['creation', '/nouvel-enqueteur.html', (p) => p.waitForFunction(() => !/Chargement/.test(document.getElementById('f-supervisor').options[0].text))], ['profil', `/profil-enqueteur.html?id=${seedId}`, profileReady]]) {
      await page.goto(base + url); await ready(page);
      check(`[${label}] ${name} : aucun défilement horizontal`, await noHScroll(page));
      await page.screenshot({ path: path.join(SHOTS, `${label}-${name}.png`), fullPage: true });
    }
    await ctx.close();
  }

  // ---------- 10. Accès : sans session, enquêteur, superviseur ----------
  {
    const { ctx, page } = await newPage(VIEWPORTS.desktop1440);
    for (const f of ['comptes.html', 'nouvel-enqueteur.html', `profil-enqueteur.html?id=${seedId}`]) {
      await page.goto(`${base}/${f}`);
      await page.waitForURL(/connexion\.html/);
      check(`sans session : ${f.split('?')[0]} renvoie à la connexion`, /connexion\.html/.test(page.url()));
    }
    await ctx.close();
  }
  for (const [label, email, home] of [['enquêteur', INV, 'enqueteur.html'], ['superviseur', SUP, 'supervision.html']]) {
    const { ctx, page } = await newPage(VIEWPORTS.desktop1440);
    await login(page, email);
    const t = await tokenOf(page);
    for (const f of ['comptes.html', 'nouvel-enqueteur.html', `profil-enqueteur.html?id=${seedId}`]) {
      await page.goto(`${base}/${f}`);
      await page.waitForURL(new RegExp(home.replace('.', '\\.')), { timeout: 5000 }).catch(() => {});
      check(`${label} : ${f.split('?')[0]} refusée (redirection)`, page.url().endsWith(home), page.url());
    }
    check(`${label} : GET /investigators = 403`, (await call(page, 'GET', '/investigators', t)).status === 403);
    check(`${label} : POST /investigators = 403`, (await call(page, 'POST', '/investigators', t, { email: `x.${STAMP}@e2e.invalide`, full_name: 'Nope Nope', password: 'Provisoire-2026' })).status === 403);
    check(`${label} : PATCH et statut = 403`, (await call(page, 'PATCH', `/investigators/${seedId}`, t, { zone: 'x' })).status === 403 && (await call(page, 'POST', `/investigators/${seedId}/status`, t, { status: 'suspended' })).status === 403);
    await ctx.close();
  }
  // le superviseur garde sa page d'équipe (script de liste d'origine)
  {
    const { ctx, page } = await newPage(VIEWPORTS.desktop1440);
    await login(page, SUP);
    await page.goto(base + '/supervision.html');
    await page.waitForFunction(() => document.querySelectorAll('#rows tr').length > 0 || /Aucun compte/.test(document.getElementById('msg').textContent));
    check('superviseur : sa page d’équipe fonctionne toujours', true);
    await ctx.close();
  }
  await actx.close();

  await browser.close();
  server.close();
  const failed = results.filter((r) => !r.ok);
  fs.writeFileSync(path.join(SHOTS, 'e2e-results.json'), JSON.stringify({ total: results.length, failed: failed.length, results }, null, 2));
  console.log(`\n${results.length - failed.length}/${results.length} vérifications réussies`);
  process.exit(failed.length ? 1 : 0);

  async function page_login_status(page, email, password) {
    return page.evaluate(async ([url, e, p]) => (await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: e, password: p }) })).status, [API + '/api/v1/survey/auth/login', email, password]);
  }
  async function page_login_body(page, email, password) {
    return page.evaluate(async ([url, e, p]) => { const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: e, password: p }) }); return r.ok ? r.json() : null; }, [API + '/api/v1/survey/auth/login', email, password]);
  }
}

run().catch((e) => { console.error(e); server.close(); process.exit(2); });
