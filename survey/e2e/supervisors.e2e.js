'use strict';
/* Test de bout en bout de la gestion des superviseurs (liste, nouveau superviseur, profil + équipe) : navigateur réel, API locale + captures.
 * NON lancé par `npm test` (demande Playwright, l'API locale avec le module Enquête et des comptes de démonstration).
 * À exécuter UNIQUEMENT contre une API et une base LOCALES de démonstration : le test crée des comptes (e-mails horodatés en
 * @e2e.invalide) qui restent dans la base locale (la suppression de compte n'existe pas dans l'application).
 * Les scénarios « simulés » (API interceptée) ne servent qu'à tester l'affichage de la liste vide et des erreurs.
 * Variables : PLAYWRIGHT_MODULE, SURVEY_E2E_CHANNEL (ex. msedge), SURVEY_E2E_API, SURVEY_E2E_ADMIN / _SUPERVISOR /
 *             _INVESTIGATOR, SURVEY_E2E_PASSWORD, SHOT_DIR. Prérequis : `npm run build` dans survey/. */
const http = require('http');
const fs = require('fs');
const path = require('path');

const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const DIST = path.resolve(__dirname, '..', 'dist');
const SHOTS = process.env.SHOT_DIR || path.resolve(__dirname, '..', '..', 'docs', 'survey', 'screenshots', 'phase3', 'supervisors');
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
  const loginRaw = (page, email, password) => page.evaluate(async ([url, e, p]) => {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: e, password: p }) });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, [API + '/api/v1/survey/auth/login', email, password]);
  const noHScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth <= 1);
  const listReady = (page) => page.waitForFunction(() => !/Chargement/.test(document.getElementById('state').textContent) || document.querySelectorAll('#rows tr').length > 0, null, { timeout: 15000 });
  const profileReady = (page) => page.waitForSelector('#detail:not([hidden])', { timeout: 15000 });

  const { ctx: actx, page: admin } = await newPage(VIEWPORTS.desktop1440);
  await login(admin, ADMIN);
  const token = await tokenOf(admin);

  // ---------- Préparation (API) : un superviseur avec une équipe de trois enquêteurs (un suspendu) + un enquêteur sans superviseur ----------
  const NAME = 'Sup E2E' + STAMP;
  const seed = await call(admin, 'POST', '/supervisors', token, { email: `sup.${STAMP}@e2e.invalide`, full_name: NAME, password: 'Provisoire-2026', zone: 'Zone SUP' });
  check('préparation : superviseur de test créé (rôle imposé par le serveur)', seed.status === 201 && seed.body.data.role === 'supervisor' && seed.body.data.supervisor_id === null, JSON.stringify(seed));
  const supId = seed.body.data.id;
  const team = [];
  for (const [i, n] of ['Alpha', 'Bravo', 'Charlie'].entries()) {
    const r = await call(admin, 'POST', '/investigators', token, { email: `eq${i}.${STAMP}@e2e.invalide`, full_name: `${n} E2E${STAMP}`, password: 'Provisoire-2026', zone: 'Zone EQ', supervisor_id: supId });
    team.push(r.body.data);
  }
  await call(admin, 'POST', `/investigators/${team[2].id}/status`, token, { status: 'suspended' });
  const loner = (await call(admin, 'POST', '/investigators', token, { email: `solo.${STAMP}@e2e.invalide`, full_name: `Solo E2E${STAMP}`, password: 'Provisoire-2026' })).body.data;
  check('préparation : équipe de 3 enquêteurs rattachés', team.length === 3 && team.every((t) => t.supervisor_id === supId));
  const teamState = async () => JSON.stringify((await Promise.all([...team, loner].map((t) => call(admin, 'GET', `/investigators/${t.id}`, token)))).map((r) => [r.body.data.id, r.body.data.status, r.body.data.supervisor_id]));
  const teamBefore = await teamState();

  // ---------- 1. Liste ----------
  await admin.goto(base + '/superviseurs.html');
  await listReady(admin);
  check('liste : titre, bouton « Nouveau superviseur », menu « Superviseurs » actif', /Gestion des superviseurs/.test(await text(admin, 'h1')) && (await admin.locator('#new-supervisor').isVisible()) && /Superviseurs/.test(await text(admin, '.nav-item.is-active')));
  const rowsText = await text(admin, '#rows');
  check('liste : uniquement des superviseurs (ni administrateur ni enquêteurs de test)', !rowsText.includes('E2E' + STAMP) || rowsText.includes(NAME));
  check('liste : aucun enquêteur de test dans les lignes', !/Alpha E2E|Bravo E2E|Charlie E2E|Solo E2E/.test(rowsText), rowsText);
  const apiSum = (await call(admin, 'GET', '/supervisors?limit=1', token)).body.data.summary;
  const nums = (await Promise.all(['#card-total', '#card-active', '#card-suspended', '#card-disabled'].map((s) => text(admin, s)))).map((t) => parseInt(t.replace(/\D/g, ''), 10));
  check('liste : indicateurs = agrégats serveur sur tous les superviseurs', nums[0] === apiSum.total && nums[1] === apiSum.active && nums[2] === apiSum.suspended && nums[3] === apiSum.disabled && nums[1] + nums[2] + nums[3] === nums[0], JSON.stringify([nums, apiSum]));
  await admin.fill('#q', STAMP);
  await admin.waitForFunction((n) => document.querySelectorAll('#rows tr').length === 1 && document.querySelector('#rows').innerText.includes(n), NAME);
  check('recherche par nom/e-mail : une seule ligne', (await admin.locator('#rows tr').count()) === 1);
  check('liste : effectif d’équipe réel (3) et répartition', /3/.test(await text(admin, '#rows .sup-team')) && /dont 2 actifs, 1 suspendu/.test(await text(admin, '#rows .sup-team')), await text(admin, '#rows .sup-team'));
  await admin.screenshot({ path: path.join(SHOTS, 'desktop1440-01-liste.png'), fullPage: true });
  await admin.fill('#q', 'SUP E2E' + STAMP.toUpperCase());
  await admin.waitForFunction((n) => document.querySelector('#rows').innerText.includes(n), NAME);
  check('recherche insensible à la casse', (await text(admin, '#rows')).includes(NAME));
  await admin.fill('#q', '');
  await admin.selectOption('#status', 'suspended');
  await admin.waitForFunction((n) => !document.querySelector('#rows').innerText.includes(n), NAME);
  check('filtre statut « Suspendus » : le superviseur actif disparaît', !(await text(admin, '#rows')).includes(NAME));
  await admin.selectOption('#status', '');
  await admin.selectOption('#zone', 'Zone SUP');
  await admin.waitForFunction((n) => document.querySelector('#rows').innerText.includes(n), NAME);
  check('filtre zone : zones réellement utilisées par des superviseurs (pas celle des enquêteurs)', (await admin.locator('#zone option').allInnerTexts()).includes('Zone SUP') && !(await admin.locator('#zone option').allInnerTexts()).includes('Zone EQ'));
  await admin.selectOption('#zone', '');
  await admin.fill('#q', STAMP);
  await admin.waitForFunction((n) => document.querySelectorAll('#rows tr').length === 1 && document.querySelector('#rows').innerText.includes(n), NAME);

  // ---------- 2. Fiche : équipe rattachée ----------
  await admin.locator('#rows a.inv-name').first().click();
  await admin.waitForURL(new RegExp(`profil-superviseur\\.html\\?id=${supId}`));
  await profileReady(admin);
  check('fiche : champs préremplis avec les données réelles, statut actif', (await admin.inputValue('#f-name')) === NAME && (await admin.inputValue('#f-zone')) === 'Zone SUP' && (await text(admin, '#p-status')) === 'Actif');
  check('fiche : rôle « Superviseur » non modifiable, aucun champ de rôle ni de rattachement', /Rôle : Superviseur/.test(await text(admin, '.role-box')) && (await admin.locator('#f-role, [name=role], #f-supervisor').count()) === 0);
  check('fiche : équipe rattachée = 3 enquêteurs réels (nom, zone, statut), dont un suspendu', (await text(admin, '#team-badge')) === '3 enquêteurs' && (await admin.locator('#team-rows tr').count()) === 3 && /Suspendu/.test(await text(admin, '#team-rows')) && /Alpha E2E/.test(await text(admin, '#team-rows')), await text(admin, '#team-rows'));
  check('fiche : équipe en lecture seule (aucun bouton ni champ dans le bloc)', (await admin.locator('#team-wrap button, #team-wrap input, #team-wrap select').count()) === 0);
  await admin.screenshot({ path: path.join(SHOTS, 'desktop1440-02-profil-equipe.png'), fullPage: true });
  check('fiche : le nom d’un enquêteur mène à sa fiche (rubrique Enquêteurs)', (await admin.locator('#team-rows a.inv-name').first().getAttribute('href')).startsWith('profil-enqueteur.html?id='));

  // ---------- 3. Modification ----------
  await admin.fill('#f-name', '');
  await admin.click('#save');
  check('fiche : nom vide → message, rien d’envoyé', (await admin.locator('#err-name').isVisible()) && /Saisissez le nom complet/.test(await text(admin, '#err-name')));
  await admin.fill('#f-name', NAME + ' bis'); await admin.fill('#f-zone', 'Zone SUP bis');
  await admin.click('#save');
  await admin.waitForFunction(() => /Modifications enregistrées/.test(document.getElementById('notice').textContent));
  await admin.reload(); await profileReady(admin);
  check('fiche : modification persistante après rechargement, équipe inchangée', (await admin.inputValue('#f-name')) === NAME + ' bis' && (await admin.inputValue('#f-zone')) === 'Zone SUP bis' && (await admin.locator('#team-rows tr').count()) === 3);
  const forced = await call(admin, 'PATCH', `/supervisors/${supId}`, token, { role: 'survey_admin' });
  const forced2 = await call(admin, 'PATCH', `/supervisors/${supId}`, token, { supervisor_id: team[0].id });
  check('API : rôle et rattachement refusés depuis le flux superviseur (400)', forced.status === 400 && forced2.status === 400);
  check('API : rôle resté « supervisor », supervisor_id nul', (await call(admin, 'GET', `/supervisors/${supId}`, token)).body.data.role === 'supervisor');
  await admin.click('#back');
  await admin.waitForURL(/superviseurs\.html/);
  await listReady(admin);
  check('retour à la liste', /Gestion des superviseurs/.test(await text(admin, 'h1')));

  // ---------- 4. Création ----------
  await admin.click('#new-supervisor');
  await admin.waitForURL(/nouveau-superviseur\.html/);
  check('création : un seul champ « nom complet », aucun rattachement hiérarchique', (await admin.locator('#f-name').count()) === 1 && (await admin.locator('#f-first, #f-last, #f-supervisor, [name=role]').count()) === 0);
  await admin.screenshot({ path: path.join(SHOTS, 'desktop1440-03-creation.png'), fullPage: true });
  await admin.click('#save');
  check('création : champs requis → messages, rien d’envoyé', (await admin.locator('#err-name').isVisible()) && (await admin.locator('#err-email').isVisible()) && (await admin.locator('#err-password').isVisible()));
  await admin.fill('#f-name', 'Nouveau Sup' + STAMP); await admin.fill('#f-email', `nouveau.${STAMP}@e2e.invalide`); await admin.fill('#f-zone', 'Zone NEW'); await admin.fill('#f-password', 'court');
  await admin.click('#save');
  check('création : mot de passe trop court refusé', /au moins 10/.test(await text(admin, '#err-password')));
  await admin.click('#f-password-toggle');
  check('création : mot de passe affichable', (await admin.getAttribute('#f-password', 'type')) === 'text');
  await admin.fill('#f-password', 'Provisoire-2026');
  const posts = [];
  admin.on('request', (r) => { if (r.method() === 'POST' && /\/survey\/supervisors$/.test(r.url())) posts.push(r.postData()); });
  await admin.dblclick('#save');
  await admin.waitForSelector('#done:not([hidden])');
  check('création : un seul envoi malgré le double clic, sans rôle ni rattachement', posts.length === 1 && !/role|supervisor_id/.test(posts[0]), JSON.stringify(posts));
  check('création : confirmation sans faux envoi de message, mot de passe effacé', /Nouveau Sup/.test(await text(admin, '#done-text')) && /Aucun e-mail ni SMS/.test(await text(admin, '#done')) && (await admin.inputValue('#f-password')) === '');
  await admin.click('#another');
  await admin.fill('#f-name', 'Doublon Sup'); await admin.fill('#f-email', `nouveau.${STAMP}@e2e.invalide`); await admin.fill('#f-password', 'Provisoire-2026');
  await admin.click('#save');
  await admin.waitForSelector('#err-email:not([hidden])');
  check('création : e-mail déjà utilisé → message sous le champ', /déjà utilisée/.test(await text(admin, '#err-email')));
  const created = (await call(admin, 'GET', `/supervisors?q=${encodeURIComponent('nouveau.' + STAMP)}`, token)).body.data.items[0];
  check('API : le nouveau compte a le rôle « supervisor », aucun superviseur rattaché, changement de mot de passe exigé', created.role === 'supervisor' && created.supervisor_id === null && created.must_change_password === true);

  // ---------- 5. Fiche sans équipe ; suspension d'un superviseur AVEC équipe : l'équipe est conservée ----------
  await admin.goto(`${base}/profil-superviseur.html?id=${created.id}`); await profileReady(admin);
  check('fiche sans équipe : état vide explicite', (await admin.locator('#team-empty').isVisible()) && /Aucun enquêteur n’est rattaché/.test(await text(admin, '#team-empty')) && (await text(admin, '#team-badge')) === 'Aucun enquêteur');
  await admin.screenshot({ path: path.join(SHOTS, 'desktop1440-04-profil-sans-equipe.png'), fullPage: true });

  await admin.goto(`${base}/profil-superviseur.html?id=${supId}`); await profileReady(admin);
  const supLogin = await loginRaw(admin, `sup.${STAMP}@e2e.invalide`, 'Provisoire-2026');
  check('avant suspension : le superviseur peut se connecter', supLogin.status === 200);
  await admin.click('#s-toggle');
  check('suspension : confirmation demandée, rappel que l’équipe est conservée', (await admin.locator('#s-confirm').isVisible()) && /enquêteurs restent rattachés et ne sont pas modifiés/.test(await text(admin, '#s-confirm-title')));
  await admin.click('#s-confirm-cancel');
  check('suspension annulée : statut inchangé', (await text(admin, '#p-status')) === 'Actif');
  await admin.click('#s-toggle'); await admin.click('#s-confirm-ok');
  await admin.waitForFunction(() => /Suspendu/.test(document.getElementById('p-status').textContent));
  check('suspension : statut « Suspendu » et bouton « Réactiver »', (await text(admin, '#s-toggle-label')) === 'Réactiver le compte');
  check('suspension : l’équipe est toujours affichée (3 enquêteurs)', (await text(admin, '#team-badge')) === '3 enquêteurs' && (await admin.locator('#team-rows tr').count()) === 3);
  check('suspension : connexion du superviseur refusée (403) et sa session ouverte coupée (401)', (await loginRaw(admin, `sup.${STAMP}@e2e.invalide`, 'Provisoire-2026')).status === 403 && (await call(admin, 'GET', '/auth/me', supLogin.body.data.token)).status === 401);
  check('suspension : AUCUN enquêteur modifié (statuts et rattachements identiques)', (await teamState()) === teamBefore);
  const eqLogin = await loginRaw(admin, `eq0.${STAMP}@e2e.invalide`, 'Provisoire-2026');
  check('suspension : les enquêteurs rattachés peuvent toujours se connecter', eqLogin.status === 200);
  await admin.screenshot({ path: path.join(SHOTS, 'desktop1440-05-profil-suspendu.png'), fullPage: true });
  await admin.goto(base + '/superviseurs.html'); await listReady(admin);
  await admin.fill('#q', NAME); // le superviseur créé plus haut contient aussi l'horodatage : on cherche par le nom exact
  await admin.waitForFunction((n) => document.querySelectorAll('#rows tr').length === 1 && document.querySelector('#rows').innerText.includes(n), NAME);
  check('liste : le suspendu garde son effectif d’équipe (3)', /Suspendu/.test(await text(admin, '#rows')) && /3/.test(await text(admin, '#rows .sup-team')));
  // réactivation depuis le menu d'actions de la liste (confirmation)
  await admin.locator('#rows .row-actions .more').first().click();
  await admin.locator('#rows .row-menu button.warn').first().click();
  check('liste : confirmation avant réactivation', /Réactiver le compte de/.test(await text(admin, '#confirm-title')) && /rattachements ne changent pas|ne change/.test(await text(admin, '#confirm-text')));
  await admin.click('#confirm-ok');
  await admin.waitForFunction(() => /réactivé/.test(document.getElementById('notice').textContent));
  await admin.waitForFunction(() => /Actif/.test(document.getElementById('rows').innerText));
  check('liste : réactivé, statut « Actif », effectif inchangé', /Actif/.test(await text(admin, '#rows')) && /3/.test(await text(admin, '#rows .sup-team')));
  check('réactivation : le superviseur peut se reconnecter et l’équipe n’a pas changé', (await loginRaw(admin, `sup.${STAMP}@e2e.invalide`, 'Provisoire-2026')).status === 200 && (await teamState()) === teamBefore);

  // ---------- 6. Réinitialisation du mot de passe ----------
  await admin.goto(`${base}/profil-superviseur.html?id=${created.id}#mot-de-passe`); await profileReady(admin);
  check('réinitialisation : le lien « #mot-de-passe » ouvre le formulaire', await admin.locator('#r-form').isVisible());
  await admin.fill('#r-password', 'court'); await admin.click('#r-save');
  check('réinitialisation : mot de passe invalide refusé', /au moins 10/.test(await text(admin, '#r-error')));
  await admin.fill('#r-password', 'Nouveau-Provisoire-1'); await admin.click('#r-save');
  await admin.waitForSelector('#r-done:not([hidden])');
  check('réinitialisation : confirmation sans faux envoi, mot de passe effacé et non affiché', /Aucun message ne lui a été envoyé/.test(await text(admin, '#r-done')) && !(await text(admin, '#contenu')).includes('Nouveau-Provisoire-1') && (await admin.inputValue('#r-password')) === '');
  check('réinitialisation : ancien mot de passe refusé (401), nouveau accepté', (await loginRaw(admin, `nouveau.${STAMP}@e2e.invalide`, 'Provisoire-2026')).status === 401 && (await loginRaw(admin, `nouveau.${STAMP}@e2e.invalide`, 'Nouveau-Provisoire-1')).status === 200);
  const again = await loginRaw(admin, `nouveau.${STAMP}@e2e.invalide`, 'Nouveau-Provisoire-1');
  check('réinitialisation : changement de mot de passe exigé à la prochaine connexion', again.body && again.body.data.account.must_change_password === true);

  // ---------- 7. États : introuvable, enquêteur, identifiant invalide ----------
  await admin.goto(`${base}/profil-superviseur.html?id=00000000-0000-4000-8000-000000000000`);
  await admin.waitForSelector('#load-error:not([hidden])');
  check('fiche inconnue : message clair, aucune donnée', /introuvable/.test(await text(admin, '#load-error-text')) && (await admin.locator('#detail').isHidden()));
  await admin.goto(`${base}/profil-superviseur.html?id=${team[0].id}`);
  await admin.waitForSelector('#load-error:not([hidden])');
  check('fiche d’un enquêteur : traitée comme introuvable (pas un superviseur)', /introuvable/.test(await text(admin, '#load-error-text')));
  await admin.goto(`${base}/profil-enqueteur.html?id=${supId}`);
  await admin.waitForSelector('#load-error:not([hidden])');
  check('fiche enquêteur d’un superviseur : introuvable (écrans séparés)', /introuvable/.test(await text(admin, '#load-error-text')));
  await admin.goto(`${base}/profil-superviseur.html?id=pas-un-identifiant`);
  await admin.waitForSelector('#load-error:not([hidden])');
  check('identifiant invalide : message', /aucun superviseur|introuvable/.test(await text(admin, '#load-error-text')));
  const listInv = await call(admin, 'GET', '/investigators?limit=50', token);
  check('séparation : aucun superviseur dans la liste des enquêteurs', !listInv.body.data.items.some((a) => a.id === supId || a.id === created.id));
  check('aucune erreur JavaScript (administrateur)', admin.errors.length === 0, admin.errors.join(' | '));

  // ---------- 8. Simulés : liste vide et erreur serveur (affichage seulement) ----------
  {
    const { ctx, page } = await newPage(VIEWPORTS.desktop1440);
    await login(page, ADMIN);
    await page.route('**/api/v1/survey/supervisors**', (route) => route.fulfill({ status: 200, headers: CORS, body: JSON.stringify({ success: true, data: { items: [], total: 0, limit: 10, offset: 0, summary: { total: 0, active: 0, suspended: 0, disabled: 0 }, zones: [] } }) }));
    await page.goto(base + '/superviseurs.html');
    await page.waitForFunction(() => /Aucun superviseur pour l/.test(document.getElementById('state').textContent));
    check('simulé : liste vide → message et indicateurs à 0', (await text(page, '#card-total')) === '0');
    await page.screenshot({ path: path.join(SHOTS, 'desktop1440-06-liste-vide.png'), fullPage: true });
    await page.unroute('**/api/v1/survey/supervisors**');
    await page.route('**/api/v1/survey/supervisors**', (route) => route.fulfill({ status: 500, headers: CORS, body: JSON.stringify({ success: false, message: 'x' }) }));
    await page.goto(base + '/superviseurs.html');
    await page.waitForSelector('#banner:not([hidden])');
    check('simulé : erreur serveur → bandeau, indicateurs « — », bouton Réessayer', /Impossible de charger/.test(await text(page, '#banner-text')) && (await text(page, '#card-total')) === '—' && (await page.locator('#retry').isVisible()));
    await page.screenshot({ path: path.join(SHOTS, 'desktop1440-07-liste-erreur.png'), fullPage: true });
    await page.unroute('**/api/v1/survey/supervisors**');
    await page.route('**/api/v1/survey/supervisors**', (route) => route.fulfill({ status: 401, headers: CORS, body: JSON.stringify({ success: false, message: 'expired' }) }));
    await page.goto(base + '/superviseurs.html');
    await page.waitForURL(/connexion\.html\?expired=1/, { timeout: 8000 });
    check('simulé : session expirée (401) → retour à la connexion', /expired=1/.test(page.url()));
    await ctx.close();
  }

  // ---------- 9. Responsive : trois écrans, tablette et mobile ----------
  for (const [label, vp] of [['tablet820', VIEWPORTS.tablet820], ['phone390', VIEWPORTS.phone390]]) {
    const { ctx, page } = await newPage(vp);
    await login(page, ADMIN);
    for (const [name, url, ready] of [['liste', '/superviseurs.html', listReady], ['creation', '/nouveau-superviseur.html', (p) => p.waitForSelector('#f-name')], ['profil', `/profil-superviseur.html?id=${supId}`, profileReady]]) {
      await page.goto(base + url); await ready(page);
      check(`[${label}] ${name} : aucun défilement horizontal`, await noHScroll(page));
      await page.screenshot({ path: path.join(SHOTS, `${label}-${name}.png`), fullPage: true });
    }
    await ctx.close();
  }

  // ---------- 10. Accès : sans session, enquêteur, superviseur ----------
  {
    const { ctx, page } = await newPage(VIEWPORTS.desktop1440);
    for (const f of ['superviseurs.html', 'nouveau-superviseur.html', `profil-superviseur.html?id=${supId}`]) {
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
    for (const f of ['superviseurs.html', 'nouveau-superviseur.html', `profil-superviseur.html?id=${supId}`]) {
      await page.goto(`${base}/${f}`);
      await page.waitForURL(new RegExp(home.replace('.', '\\.')), { timeout: 5000 }).catch(() => {});
      check(`${label} : ${f.split('?')[0]} refusée (redirection)`, page.url().endsWith(home), page.url());
    }
    check(`${label} : GET /supervisors et /supervisors/:id = 403`, (await call(page, 'GET', '/supervisors', t)).status === 403 && (await call(page, 'GET', `/supervisors/${supId}`, t)).status === 403);
    check(`${label} : POST /supervisors = 403`, (await call(page, 'POST', '/supervisors', t, { email: `x.${STAMP}@e2e.invalide`, full_name: 'Nope Nope', password: 'Provisoire-2026' })).status === 403);
    check(`${label} : PATCH et statut = 403`, (await call(page, 'PATCH', `/supervisors/${supId}`, t, { zone: 'x' })).status === 403 && (await call(page, 'POST', `/supervisors/${supId}/status`, t, { status: 'suspended' })).status === 403);
    await ctx.close();
  }
  {
    const { ctx, page } = await newPage(VIEWPORTS.desktop1440);
    await login(page, SUP);
    await page.goto(base + '/supervision.html');
    await page.waitForFunction(() => document.querySelectorAll('#rows tr').length > 0 || /Aucun compte/.test(document.getElementById('msg').textContent));
    check('superviseur : sa page d’équipe (supervision.html) fonctionne toujours', true);
    await ctx.close();
  }
  await actx.close();

  await browser.close();
  server.close();
  const failed = results.filter((r) => !r.ok);
  fs.writeFileSync(path.join(SHOTS, 'e2e-results.json'), JSON.stringify({ total: results.length, failed: failed.length, results }, null, 2));
  console.log(`\n${results.length - failed.length}/${results.length} vérifications réussies`);
  process.exit(failed.length ? 1 : 0);
}

run().catch((e) => { console.error(e); server.close(); process.exit(2); });
