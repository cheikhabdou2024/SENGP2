'use strict';
/* Test de bout en bout du tableau de bord administrateur (navigateur réel, API locale) + captures.
 * NON lancé par `npm test` (demande Playwright, l'API locale et des comptes de démonstration).
 * Variables : PLAYWRIGHT_MODULE, SURVEY_E2E_CHANNEL (ex. msedge), SURVEY_E2E_API (défaut http://localhost:5000),
 *             SURVEY_E2E_ADMIN / _SUPERVISOR / _INVESTIGATOR (e-mails), SURVEY_E2E_PASSWORD, SHOT_DIR.
 * Prérequis : `npm run build` dans survey/. Les jeux de données « simulés » ne servent qu'à ce test d'affichage. */
const http = require('http');
const fs = require('fs');
const path = require('path');

const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const DIST = path.resolve(__dirname, '..', 'dist');
const SHOTS = process.env.SHOT_DIR || path.resolve(__dirname, '..', '..', 'docs', 'survey', 'screenshots', 'phase3', 'admin-dashboard');
const API = process.env.SURVEY_E2E_API || 'http://localhost:5000';
const PASSWORD = process.env.SURVEY_E2E_PASSWORD || 'Enquete-Demo-2026';
const ADMIN = process.env.SURVEY_E2E_ADMIN || 'admin@demo.enquete';
const SUP = process.env.SURVEY_E2E_SUPERVISOR || 'sup@demo.enquete';
const INV = process.env.SURVEY_E2E_INVESTIGATOR || 'enq@demo.enquete';
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };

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

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'content-type': 'application/json' };
const ok = (data) => ({ status: 200, headers: CORS, body: JSON.stringify({ success: true, data }) });

// Données simulées, réservées à ce test d'affichage (jamais enregistrées ni livrées).
const MOCK_ACCOUNTS = [
  { id: 's1', role: 'supervisor', status: 'active', full_name: 'Awa Diop', zone: 'Zone test A', supervisor_id: null },
  { id: 'i1', role: 'investigator', status: 'active', full_name: 'Enq Un', supervisor_id: 's1' },
  { id: 'i2', role: 'investigator', status: 'active', full_name: 'Enq Deux', supervisor_id: 's1' },
  { id: 'i3', role: 'investigator', status: 'suspended', full_name: 'Enq Trois', supervisor_id: null },
];
const daysAgo = (d) => new Date(Date.now() - d * 86400000).toISOString();
const R = (inv, d) => ({ investigator_id: inv, status: 'submitted', questionnaire_version: 1, created_at: daysAgo(d), submitted_at: daysAgo(d) });
const MOCK_RESPONSES = [R('i1', 1), R('i1', 2), R('i2', 3), R('i2', 4), R('i1', 10), R('i3', 12)];

async function run() {
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const browser = await chromium.launch({ channel: process.env.SURVEY_E2E_CHANNEL || undefined });

  async function newPage(vp) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: vp.deviceScaleFactor, isMobile: vp.isMobile, hasTouch: vp.hasTouch, locale: 'fr-FR' });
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
    await page.waitForURL((u) => !/connexion\.html/.test(u.pathname), { timeout: 10000 });
  }
  const text = async (page, sel) => (await page.locator(sel).first().innerText()).replace(/\s+/g, ' ').trim();
  async function settled(page) {
    await page.waitForFunction(() => document.getElementById('loading') && document.getElementById('loading').hidden, null, { timeout: 10000 });
  }
  async function layout(page, tag) {
    const m = await page.evaluate(() => {
      const vw = window.innerWidth;
      const small = [];
      document.querySelectorAll('button:not(:disabled), a[href], select').forEach((el) => {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && r.height < 44 && !el.closest('.skip')) small.push(`${el.tagName}.${el.className || el.textContent.trim().slice(0, 20)}:${Math.round(r.height)}`);
      });
      const clipped = [];
      document.querySelectorAll('.kpi, .card-w').forEach((el) => { const r = el.getBoundingClientRect(); if (r.right > vw + 1 || r.left < -1) clipped.push(el.className); });
      return { overflowX: document.documentElement.scrollWidth - vw, small, clipped, font: getComputedStyle(document.body).fontFamily };
    });
    check(`${tag} : aucun défilement horizontal`, m.overflowX <= 1, `débord ${m.overflowX}px`);
    check(`${tag} : aucune carte rognée`, m.clipped.length === 0, m.clipped.join(','));
    check(`${tag} : cibles actives >= 44 px`, m.small.length === 0, m.small.join(', '));
    check(`${tag} : police Inter`, /Inter/.test(m.font));
  }

  // ---------- Permissions ----------
  {
    const { ctx, page } = await newPage(VIEWPORTS.desktop1440);
    await page.goto(base + '/admin.html');
    await page.waitForURL(/connexion\.html/);
    check('sans session : admin.html renvoie à la connexion', /connexion\.html/.test(page.url()));
    await ctx.close();
  }
  for (const [label, email, home] of [['enquêteur', INV, 'enqueteur.html'], ['superviseur', SUP, 'supervision.html']]) {
    const { ctx, page } = await newPage(VIEWPORTS.desktop1440);
    await login(page, email);
    check(`${label} : arrive dans son espace`, page.url().endsWith(home), page.url());
    await page.goto(base + '/admin.html');
    await page.waitForURL(new RegExp(home.replace('.', '\\.')), { timeout: 5000 }).catch(() => {});
    check(`${label} : admin.html est refusée (redirection vers son espace)`, page.url().endsWith(home), page.url());
    check(`${label} : aucune interface administrateur affichée`, (await page.locator('.side, #teams-body').count()) === 0);
    await page.goto(base + '/comptes.html');
    await page.waitForURL(new RegExp(home.replace('.', '\\.')), { timeout: 5000 }).catch(() => {});
    check(`${label} : comptes.html est refusée`, page.url().endsWith(home), page.url());
    await ctx.close();
  }

  // ---------- Administrateur, données réelles de l'API locale ----------
  for (const [name, vp] of Object.entries(VIEWPORTS)) {
    const { ctx, page } = await newPage(vp);
    const tag = `[${name}]`;
    await login(page, ADMIN);
    check(`${tag} administrateur : arrive sur le tableau de bord`, page.url().endsWith('admin.html'), page.url());
    await settled(page);

    const token = await page.evaluate(() => JSON.parse(sessionStorage.getItem('survey.session')).token);
    const get = async (p) => (await (await fetch(API + '/api/v1/survey' + p, { headers: { Authorization: 'Bearer ' + token } })).json()).data;
    const accounts = await get('/accounts');
    const responses = await get('/responses?limit=100');
    const expectedResp = responses.filter((r) => ['submitted', 'valid', 'flagged'].includes(r.status) && r.questionnaire_version).length;
    const inv = accounts.filter((a) => a.role === 'investigator');
    const act = inv.filter((a) => a.status === 'active').length;

    const logo = await page.locator('.logo-plate img').evaluate((i) => ({ ok: i.complete && i.naturalWidth > 0, nw: i.naturalWidth, nh: i.naturalHeight, w: i.getBoundingClientRect().width, h: i.getBoundingClientRect().height }));
    check(`${tag} logo officiel chargé, proportions respectées (${Math.round(logo.w)}x${Math.round(logo.h)})`, logo.ok && Math.abs(logo.w / logo.h - logo.nw / logo.nh) < 0.02 && logo.w >= 150, JSON.stringify(logo));
    check(`${tag} libellé « Survey » conservé`, /Survey/.test(await text(page, '.wm-tag')));
    check(`${tag} carte « Entretiens soumis » (pas « finalisés »)`, (await text(page, '.kpi-blue h2')) === 'Entretiens soumis');
    check(`${tag} titre et sous-titre`, (await text(page, 'h1')) === 'Tableau de bord' && /Suivi de la collecte et de la mobilisation des GP/.test(await text(page, '.head-title p')));
    const kpiResp = (await text(page, '#kpi-resp')).replace(/[\s ]/g, '');
    check(`${tag} répondants = données de l'API (${expectedResp})`, kpiResp === String(expectedResp), kpiResp);
    check(`${tag} enquêteurs actifs = ${act} / ${inv.length}`, (await text(page, '#kpi-inv')) === `${act} / ${inv.length}`, await text(page, '#kpi-inv'));
    check(`${tag} 4 cartes d'indicateurs`, (await page.locator('.kpi').count()) === 4);
    check(`${tag} voyageurs fréquents et intérêt : « Données indisponibles »`, (await page.locator('.kpi .is-na').count()) === 2);
    check(`${tag} graphiques sans API : état « Données indisponibles »`, (await page.locator('.grid-2 .empty').count()) === 2);
    check(`${tag} objectif non défini, aucune barre inventée`, /non défini/.test(await text(page, '.target')) && (await page.locator('progress, .bar').count()) === 0);
    const rows = await page.locator('#teams-body tr').count();
    check(`${tag} tableau des équipes rempli`, rows >= 1, String(rows));
    check(`${tag} aucune valeur de la maquette (1 248 / 2 000 / Aéroport)`, !/1[\s ]248|2[\s ]000|Aéroport/.test(await page.locator('main').innerText()));
    check(`${tag} lien actif « Tableau de bord »`, (await page.locator('.nav-item.is-active').getAttribute('aria-current')) === 'page');
    await layout(page, tag);

    const wide = vp.width >= 1100;
    const sideVisible = await page.locator('#sidebar').evaluate((el) => el.getBoundingClientRect().right > 0);
    check(`${tag} menu latéral ${wide ? 'visible en permanence' : 'escamoté par défaut'}`, sideVisible === wide);
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(SHOTS, `${name}-01-donnees-api.png`), fullPage: true });

    if (!wide) {
      await page.click('#menu-toggle');
      await page.waitForTimeout(350);
      check(`${tag} le bouton ouvre le menu`, (await page.locator('#sidebar').evaluate((el) => el.getBoundingClientRect().left >= 0)) && (await page.getAttribute('#menu-toggle', 'aria-expanded')) === 'true');
      await page.screenshot({ path: path.join(SHOTS, `${name}-02-menu-ouvert.png`) });
      await page.keyboard.press('Escape');
      await page.waitForTimeout(350);
      check(`${tag} Échap ferme le menu`, (await page.locator('#sidebar').evaluate((el) => el.getBoundingClientRect().right <= 0)));
    }

    // Menu utilisateur et déconnexion
    await page.click('#user-btn');
    check(`${tag} menu du compte ouvert`, await page.locator('#user-menu').isVisible());
    if (name === 'desktop1440') await page.screenshot({ path: path.join(SHOTS, `${name}-03-menu-compte.png`) });
    await page.click('#logout');
    await page.waitForURL(/connexion\.html/);
    check(`${tag} déconnexion`, /connexion\.html/.test(page.url()) && !(await page.evaluate(() => sessionStorage.getItem('survey.session'))));
    check(`${tag} aucune erreur console`, page.errors.length === 0, page.errors.join(' | '));
    await ctx.close();
  }

  // ---------- États : chargement, erreur, vide, données simulées (API interceptée) ----------
  async function withMock(vp, handlers, fn) {
    const { ctx, page } = await newPage(vp);
    await login(page, ADMIN);
    await page.goto(base + '/enqueteur.html').catch(() => {}); // neutralise l'API réelle avant les interceptions
    await page.route('**/api/v1/survey/accounts', handlers.accounts);
    await page.route('**/api/v1/survey/responses**', handlers.responses);
    await page.goto(base + '/admin.html');
    await fn(page);
    await ctx.close();
  }
  const DESK = VIEWPORTS.desktop1440;

  // Chargement
  await withMock(DESK, {
    accounts: async (route) => { await new Promise((r) => setTimeout(r, 1500)); await route.fulfill(ok(MOCK_ACCOUNTS)); },
    responses: async (route) => { await new Promise((r) => setTimeout(r, 1500)); await route.fulfill(ok(MOCK_RESPONSES)); },
  }, async (page) => {
    await page.waitForSelector('#loading');
    check('chargement : message visible pendant la requête', await page.locator('#loading').isVisible());
    check('chargement : aucun faux chiffre affiché', (await text(page, '#kpi-resp')) === '—');
    await page.screenshot({ path: path.join(SHOTS, 'etat-01-chargement.png') });
    await settled(page);
    check('chargement : message retiré à la fin', !(await page.locator('#loading').isVisible()));
  });

  // Erreur puis nouvel essai
  let fail = true;
  await withMock(DESK, {
    accounts: async (route) => { if (fail) await route.fulfill({ status: 500, headers: CORS, body: JSON.stringify({ success: false, message: 'Erreur' }) }); else await route.fulfill(ok(MOCK_ACCOUNTS)); },
    responses: async (route) => { if (fail) await route.fulfill({ status: 500, headers: CORS, body: JSON.stringify({ success: false, message: 'Erreur' }) }); else await route.fulfill(ok(MOCK_RESPONSES)); },
  }, async (page) => {
    await settled(page);
    check('erreur : bandeau d\'alerte visible', await page.locator('#banner').isVisible());
    check('erreur : message précis', /Impossible de charger les comptes et les entretiens/.test(await text(page, '#banner-text')));
    check('erreur : indicateurs « Données indisponibles », pas de zéro trompeur', (await text(page, '#kpi-resp')) === '—' && (await text(page, '#kpi-inv')) === '—' && /indisponibles/.test(await text(page, '#kpi-resp-sub')));
    check('erreur : tableau des équipes indisponible', /indisponibles/.test(await text(page, '#teams-body')));
    await page.screenshot({ path: path.join(SHOTS, 'etat-02-erreur.png') });
    fail = false;
    await page.click('#retry');
    await page.waitForFunction(() => document.getElementById('banner').hidden);
    check('erreur : « Réessayer » recharge et retire le bandeau', (await text(page, '#kpi-inv')) === '2 / 3');
  });

  // Aucune donnée
  await withMock(DESK, { accounts: (route) => route.fulfill(ok([])), responses: (route) => route.fulfill(ok([])) }, async (page) => {
    await settled(page);
    check('vide : répondants = 0 et message', (await text(page, '#kpi-resp')) === '0' && /Aucun entretien/.test(await text(page, '#kpi-resp-sub')));
    check('vide : aucun enquêteur', (await text(page, '#kpi-inv')) === '0' && /Aucun enquêteur/.test(await text(page, '#kpi-inv-sub')));
    check('vide : tableau des équipes', /Aucune équipe/.test(await text(page, '#teams-body')));
    check('vide : pas de bandeau d\'erreur', !(await page.locator('#banner').isVisible()));
    await page.screenshot({ path: path.join(SHOTS, 'etat-03-aucune-donnee.png'), fullPage: true });
  });

  // Données simulées : calculs et filtre de période
  await withMock(DESK, { accounts: (route) => route.fulfill(ok(MOCK_ACCOUNTS)), responses: (route) => route.fulfill(ok(MOCK_RESPONSES)) }, async (page) => {
    await settled(page);
    check('simulé : 6 entretiens soumis', (await text(page, '#kpi-resp')) === '6');
    check('simulé : 2 comptes activés sur 3, 2 ont réalisé des entretiens', (await text(page, '#kpi-inv')) === '2 / 3' && /^2 ont réalisé au moins un entretien$/.test(await text(page, '#kpi-inv-sub')), await text(page, '#kpi-inv-sub'));
    check('simulé : période « toutes les dates » annoncée', /Depuis le début/.test(await text(page, '#period-note')));
    const t = await text(page, '#teams-body');
    check('simulé : équipe « Zone test A » : 2 enquêteurs, 5 entretiens', /Zone test A 2 5/.test(t), t);
    check('simulé : enquêteur sans superviseur regroupé à part', /Sans superviseur 1 1/.test(t), t);
    await page.selectOption('#period', '7');
    check('période 7 jours : 4 répondants, variation calculée (4 contre 2 = +100 %)', (await text(page, '#kpi-resp')) === '4' && /\+100 %/.test(await text(page, '#kpi-resp-sub')), await text(page, '#kpi-resp-sub'));
    check('période 7 jours : fenêtre affichée en heure de Dakar', /^Du \d\d\/\d\d\/\d{4} au \d\d\/\d\d\/\d{4} \(heure de Dakar\)$/.test(await text(page, '#period-note')), await text(page, '#period-note'));
    check('période 7 jours : enquêteurs avec entretien sur la période', /^2 ont réalisé au moins un entretien sur la période$/.test(await text(page, '#kpi-inv-sub')), await text(page, '#kpi-inv-sub'));
    check('période : le tableau suit le filtre', /Zone test A 2 4/.test(await text(page, '#teams-body')));
    await page.screenshot({ path: path.join(SHOTS, 'etat-04-donnees-simulees-7j.png'), fullPage: true });
  });

  // Limite de lecture : 20 pages pleines = données partielles
  const bigPage = (total) => async (route) => {
    const u = new URL(route.request().url());
    const limit = Number(u.searchParams.get('limit') || 50);
    const offset = Number(u.searchParams.get('offset') || 0);
    const n = Math.max(0, Math.min(limit, total - offset));
    await route.fulfill(ok(Array.from({ length: n }, (_, i) => R(['i1', 'i2'][(offset + i) % 2], 1 + ((offset + i) % 6)))));
  };
  const digits = (t) => t.replace(/[\s\u202f]/g, '');
  await withMock(DESK, { accounts: (route) => route.fulfill(ok(MOCK_ACCOUNTS)), responses: bigPage(2500) }, async (page) => {
    await settled(page);
    check('partiel : bandeau « Données partielles » visible', (await page.locator('#partial').isVisible()) && /Données partielles/.test(await text(page, '#partial')));
    check('partiel : minimums, période non garantie', /minimums et ne couvrent pas nécessairement toute la période/.test(await text(page, '#partial-text')), await text(page, '#partial-text'));
    check('partiel : 2 000 lus au plus (≥ 2 000)', digits(await text(page, '#kpi-resp')) === '≥2000', await text(page, '#kpi-resp'));
    await page.selectOption('#period', '30');
    check('partiel : aucune variation sur 30 jours', (await text(page, '#kpi-resp-sub')) === 'Données partielles : variation non calculée', await text(page, '#kpi-resp-sub'));
    check('partiel : enquêteurs « Au moins … (données partielles) »', /^Au moins \d+ ont réalisé un entretien sur la période \(données partielles\)$/.test(await text(page, '#kpi-inv-sub')), await text(page, '#kpi-inv-sub'));
    check('partiel : équipes en minimum « ≥ »', /Zone test A 2 ≥/.test(await text(page, '#teams-body')), await text(page, '#teams-body'));
    await page.screenshot({ path: path.join(SHOTS, 'etat-05-donnees-partielles.png'), fullPage: true });
  });
  await withMock(DESK, { accounts: (route) => route.fulfill(ok(MOCK_ACCOUNTS)), responses: bigPage(1999) }, async (page) => {
    await settled(page);
    check('1 999 entretiens : pas de bandeau, nombre exact', !(await page.locator('#partial').isVisible()) && digits(await text(page, '#kpi-resp')) === '1999', await text(page, '#kpi-resp'));
    await page.selectOption('#period', '7');
    check('1 999 entretiens : pas de mention « partielle »', !/partiel/i.test(await text(page, '#kpi-resp-sub') + await text(page, '#kpi-inv-sub')));
  });

  await browser.close();
  server.close();
  const failed = results.filter((r) => !r.ok);
  fs.writeFileSync(path.join(SHOTS, 'e2e-results.json'), JSON.stringify({ total: results.length, failed: failed.length, results }, null, 2));
  console.log(`\n${results.length - failed.length}/${results.length} vérifications réussies`);
  process.exit(failed.length ? 1 : 0);
}

run().catch((e) => { console.error(e); server.close(); process.exit(2); });
