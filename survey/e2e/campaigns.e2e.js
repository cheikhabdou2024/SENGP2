'use strict';
/* Test de bout en bout de « Gestion des campagnes » (navigateur réel, API locale) + captures.
 * NON lancé par `npm test` (demande Playwright, l'API locale avec le module Enquête et des comptes de démonstration).
 * Variables : PLAYWRIGHT_MODULE, SURVEY_E2E_CHANNEL (ex. msedge), SURVEY_E2E_API, SURVEY_E2E_ADMIN / _SUPERVISOR /
 *             _INVESTIGATOR, SURVEY_E2E_PASSWORD, SHOT_DIR. Prérequis : `npm run build` dans survey/.
 * Les jeux « simulés » (API interceptée) ne servent qu'à ce test d'affichage : états, pagination, course entre requêtes. */
const http = require('http');
const fs = require('fs');
const path = require('path');

const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const DIST = path.resolve(__dirname, '..', 'dist');
const SHOTS = process.env.SHOT_DIR || path.resolve(__dirname, '..', '..', 'docs', 'survey', 'screenshots', 'phase3', 'campaigns');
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
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'content-type': 'application/json' };
const ok = (data) => ({ status: 200, headers: CORS, body: JSON.stringify({ success: true, data }) });

/** Faux serveur de campagnes (test d'affichage seulement) : applique q, statut, tri et pagination comme l'API. */
function fakeCampaigns(items, opt = {}) {
  return async (route) => {
    if (opt.delay) await new Promise((r) => setTimeout(r, typeof opt.delay === 'function' ? opt.delay(new URL(route.request().url())) : opt.delay));
    if (opt.fail) return route.fulfill({ status: 500, headers: CORS, body: JSON.stringify({ success: false, message: 'Erreur' }) });
    const u = new URL(route.request().url());
    const q = (u.searchParams.get('q') || '').toLowerCase();
    const status = u.searchParams.get('status');
    const limit = Number(u.searchParams.get('limit') || 10);
    const offset = Number(u.searchParams.get('offset') || 0);
    let rows = items.filter((c) => (!q || c.name.toLowerCase().includes(q)) && (!status || c.status === status));
    const sort = u.searchParams.get('sort');
    if (sort === 'name') rows = [...rows].sort((a, b) => a.name.localeCompare(b.name)) ;
    if (u.searchParams.get('dir') === 'desc' && sort === 'name') rows.reverse();
    const summary = { total: items.length, active: items.filter((c) => c.status === 'active').length, draft: items.filter((c) => c.status === 'draft').length, closed: items.filter((c) => c.status === 'closed').length };
    return route.fulfill(ok({ items: rows.slice(offset, offset + limit), total: rows.length, limit, offset, summary }));
  };
}
const mkItem = (i, over = {}) => ({ id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, name: `Campagne simulée ${String(i).padStart(2, '0')}`, description: i % 2 ? 'Description simulée' : null, status: ['active', 'draft', 'closed'][i % 3], starts_on: '2026-03-01', ends_on: '2026-03-31', created_at: '2026-01-01T00:00:00Z', interviews: i, investigators: i % 4, supervisors: i % 2, ...over });

async function run() {
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const browser = await chromium.launch({ channel: process.env.SURVEY_E2E_CHANNEL || undefined });

  async function newPage(vp) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: vp.deviceScaleFactor, isMobile: vp.isMobile, hasTouch: vp.hasTouch, locale: 'fr-FR' });
    const page = await ctx.newPage();
    page.errors = [];
    page.writes = [];
    page.on('request', (r) => { if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method()) && /\/api\/v1\/survey\//.test(r.url()) && !/\/auth\/login/.test(r.url())) page.writes.push(r.method() + ' ' + r.url()); });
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
  const idle = (page) => page.waitForFunction(() => { const s = document.getElementById('state'); return s && !/Chargement/.test(s.textContent); }, null, { timeout: 10000 });
  const names = (page) => page.locator('#rows .camp-name b').allInnerTexts();
  const tokenOf = (page) => page.evaluate(() => JSON.parse(sessionStorage.getItem('survey.session')).token);
  const callApi = async (page, p, token) => page.evaluate(async ([url, t]) => { const r = await fetch(url, { headers: { Authorization: 'Bearer ' + t } }); return { status: r.status, body: await r.json().catch(() => null) }; }, [API + '/api/v1/survey' + p, token]);

  // ---------- Permissions ----------
  {
    const { ctx, page } = await newPage(VIEWPORTS.desktop1440);
    await page.goto(base + '/campagnes.html');
    await page.waitForURL(/connexion\.html/);
    check('sans session : campagnes.html renvoie à la connexion', /connexion\.html/.test(page.url()));
    await ctx.close();
  }
  for (const [label, email, home] of [['enquêteur', INV, 'enqueteur.html'], ['superviseur', SUP, 'supervision.html']]) {
    const { ctx, page } = await newPage(VIEWPORTS.desktop1440);
    await login(page, email);
    const token = await tokenOf(page);
    await page.goto(base + '/campagnes.html');
    await page.waitForURL(new RegExp(home.replace('.', '\\.')), { timeout: 5000 }).catch(() => {});
    check(`${label} : campagnes.html est refusée (redirection)`, page.url().endsWith(home), page.url());
    check(`${label} : aucune interface de campagnes affichée`, (await page.locator('table.camp, #new-campaign, .side').count()) === 0);
    const r = await callApi(page, '/campaigns', token);
    check(`${label} : appel direct GET /campaigns = 403`, r.status === 403, String(r.status));
    const w = await page.evaluate(async ([url, t]) => (await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Intrus' }) })).status, [API + '/api/v1/survey/campaigns', token]);
    check(`${label} : appel direct POST /campaigns = 403`, w === 403, String(w));
    await ctx.close();
  }

  // ---------- Administrateur, données réelles de l'API locale ----------
  let reference = null;
  for (const [name, vp] of Object.entries(VIEWPORTS)) {
    const { ctx, page } = await newPage(vp);
    const tag = `[${name}]`;
    await login(page, ADMIN);
    await page.goto(base + '/campagnes.html');
    await idle(page);
    const token = await tokenOf(page);
    const api = (await callApi(page, '/campaigns?limit=50&sort=created&dir=desc', token)).body.data;

    check(`${tag} titre, sous-titre et bouton « Nouvelle campagne »`, (await text(page, 'h1')) === 'Gestion des campagnes' && /Organisez les campagnes et suivez leur collecte/.test(await text(page, '.head-title p')) && /Nouvelle campagne/.test(await text(page, '#new-campaign')));
    check(`${tag} entrée « Campagnes » sélectionnée dans le menu`, (await text(page, '.nav-item.is-active')) === 'Campagnes' && (await page.locator('.nav-item.is-active').getAttribute('aria-current')) === 'page');
    const logo = await page.locator('.logo-plate img').evaluate((i) => ({ ok: i.complete && i.naturalWidth > 0, r: i.getBoundingClientRect().width / i.getBoundingClientRect().height, nr: i.naturalWidth / i.naturalHeight }));
    check(`${tag} logo officiel chargé, proportions respectées`, logo.ok && Math.abs(logo.r - logo.nr) < 0.02, JSON.stringify(logo));
    const cards = [await text(page, '#card-total'), await text(page, '#card-active'), await text(page, '#card-draft'), await text(page, '#card-closed')];
    check(`${tag} quatre cartes = récapitulatif de l'API (${JSON.stringify(api.summary)})`, JSON.stringify(cards) === JSON.stringify([api.summary.total, api.summary.active, api.summary.draft, api.summary.closed].map(String)), cards.join(','));
    check(`${tag} cartes cohérentes : en cours + brouillons + terminées = total`, Number(cards[1]) + Number(cards[2]) + Number(cards[3]) === Number(cards[0]));
    const rowCount = await page.locator('#rows tr').count();
    check(`${tag} tableau = campagnes de l'API (${api.items.length})`, rowCount === api.items.length && api.total === api.summary.total, `${rowCount} / ${api.items.length}`);
    check(`${tag} les noms affichés sont ceux de l'API, dans le même ordre`, JSON.stringify(await names(page)) === JSON.stringify(api.items.map((c) => c.name)));

    // Une campagne avec entretiens, une sans équipe ni entretien, une terminée.
    const withInt = api.items.find((c) => c.interviews > 0 && c.status === 'active');
    const noInt = api.items.find((c) => c.interviews === 0);
    const rowOf = (n) => page.locator('#rows tr', { hasText: n }).first();
    if (withInt) {
      const t = await rowOf(withInt.name).innerText();
      check(`${tag} « ${withInt.name} » : ${withInt.interviews} entretiens, ${withInt.investigators} enquêteurs, ${withInt.supervisors} superviseur(s)`, new RegExp(`\\b${withInt.interviews}\\b`).test(t) && /En cours/.test(t), t.replace(/\s+/g, ' '));
    }
    if (noInt) {
      const cells = await rowOf(noInt.name).locator('td.num .cnt').allInnerTexts();
      check(`${tag} campagne sans entretien ni équipe : « — — 0 », aucune valeur inventée`, cells.map((c) => c.trim()).join('|') === '—|—|0', cells.join('|'));
    }
    const dates = await text(page, '#rows tr:first-child .camp-period');
    check(`${tag} période affichée en français (« ${dates} »)`, /\d{2} (janv\.|févr\.|mars|avr\.|mai|juin|juil\.|août|sept\.|oct\.|nov\.|déc\.) \d{4}|Dates non définies/.test(dates));

    // Mise en page
    const m = await page.evaluate(() => {
      const vw = window.innerWidth;
      const small = [];
      document.querySelectorAll('button:not(:disabled), a[href], select:not(:disabled), input').forEach((el) => {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && r.height < 44 && !el.closest('.skip') && !el.closest('.sr')) small.push(`${el.tagName}.${(el.className || el.textContent || '').toString().trim().slice(0, 20)}:${Math.round(r.height)}`);
      });
      const clipped = [];
      document.querySelectorAll('.kpi, .card-w, .field, #rows tr').forEach((el) => { const r = el.getBoundingClientRect(); if (r.right > vw + 1 || r.left < -1) clipped.push(el.className); });
      return { overflowX: document.documentElement.scrollWidth - vw, small, clipped, font: getComputedStyle(document.body).fontFamily };
    });
    check(`${tag} aucun défilement horizontal`, m.overflowX <= 1, `débord ${m.overflowX}px`);
    check(`${tag} aucun élément rogné`, m.clipped.length === 0, m.clipped.join(','));
    check(`${tag} cibles actives >= 44 px`, m.small.length === 0, m.small.join(', '));
    check(`${tag} police Inter`, /Inter/.test(m.font));
    const wide = vp.width >= 1100;
    const tableMode = await page.locator('.camp thead').evaluate((e) => e.getBoundingClientRect().width > 10);
    const wantTable = vp.width >= 1280 || (vp.width >= 900 && vp.width < 1100);
    check(`${tag} ${wantTable ? 'tableau' : 'liste de cartes'} selon la largeur`, tableMode === wantTable);
    check(`${tag} menu latéral ${wide ? 'visible' : 'escamoté'}`, (await page.locator('#sidebar').evaluate((el) => el.getBoundingClientRect().right > 0)) === wide);
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(SHOTS, `${name}-01-liste.png`), fullPage: true });
    if (name === 'desktop1440') reference = { names: await names(page), api };

    // Actions non branchées : apparence conservée, aucun écran inventé
    const urlBefore = page.url();
    await page.locator('#rows [data-action="view"]').first().click({ force: true });
    check(`${tag} « Voir » : message d'indisponibilité, aucune navigation ni fenêtre`, /n’est pas encore disponible/.test(await text(page, '#notice')) && page.url() === urlBefore && (await page.locator('dialog[open], .modal').count()) === 0);
    check(`${tag} « Voir » et « ⋮ » : aucune requête d'écriture déclenchée`, page.writes.length === 0, page.writes.join(' | '));
    check(`${tag} « Nouvelle campagne » est un lien vers le formulaire`, (await page.locator('#new-campaign').getAttribute('href')) === 'nouvelle-campagne.html');
    await page.locator('#new-campaign').click();
    await page.waitForURL(/nouvelle-campagne\.html/, { timeout: 8000 });
    check(`${tag} « Nouvelle campagne » ouvre le formulaire de création`, /nouvelle-campagne\.html$/.test(page.url()) && (await text(page, 'h1')) === 'Nouvelle campagne');
    check(`${tag} aucune erreur console`, page.errors.length === 0, page.errors.join(' | '));
    await ctx.close();
  }

  // ---------- Recherche, filtres, tri : données réelles ----------
  {
    const { ctx, page } = await newPage(VIEWPORTS.desktop1440);
    await login(page, ADMIN);
    await page.goto(base + '/campagnes.html');
    await idle(page);
    const token = await tokenOf(page);
    const totalRows = (await names(page)).length;
    const cardsBefore = await text(page, '#card-total');

    await page.fill('#q', 'dakar');
    await page.waitForFunction(() => document.querySelectorAll('#rows tr').length === 1);
    check('recherche « dakar » : une seule campagne, insensible à la casse', (await names(page)).join() === 'Collecte Dakar et régions');
    check('recherche : les cartes ne changent pas (toutes les campagnes)', (await text(page, '#card-total')) === cardsBefore);
    await page.fill('#q', 'zzzz');
    await page.waitForFunction(() => /Aucune campagne ne correspond/.test(document.getElementById('state').textContent));
    check('recherche sans résultat : message et bouton « Réinitialiser les filtres »', (await page.locator('#state button').count()) === 1 && (await page.locator('#pager').isHidden()));
    await page.screenshot({ path: path.join(SHOTS, 'etat-filtre-vide.png') });
    await page.click('#state button');
    await page.waitForFunction((n) => document.querySelectorAll('#rows tr').length === n, totalRows);
    check('réinitialisation : toutes les campagnes reviennent, champs vidés', (await page.inputValue('#q')) === '' && (await page.inputValue('#status')) === '' && (await page.inputValue('#period')) === 'all');

    for (const [value, label] of [['active', 'En cours'], ['draft', 'Brouillon'], ['closed', 'Terminée']]) {
      await page.selectOption('#status', value);
      await idle(page);
      await page.waitForTimeout(150);
      const pills = await page.locator('#rows .status').allInnerTexts();
      const expected = (await callApi(page, `/campaigns?status=${value}&limit=50`, token)).body.data;
      check(`filtre « ${label} » : ${expected.total} ligne(s), toutes au bon statut`, pills.length === expected.total && pills.every((p) => p.trim() === label), pills.join(','));
    }
    await page.selectOption('#status', '');
    await idle(page);

    await page.selectOption('#period', '30');
    await idle(page);
    await page.waitForTimeout(150);
    const p30 = await names(page);
    const apiNames = async (qs) => (await callApi(page, `/campaigns?limit=50&sort=created&dir=desc&${qs}`, token)).body.data.items.map((c) => c.name);
    const today = new Date();
    const iso = (d) => d.toISOString().slice(0, 10);
    const from = iso(new Date(today.getTime() - 29 * 86400000));
    check('filtre « 30 derniers jours » : même résultat que l\'API pour la fenêtre calculée', JSON.stringify(p30) === JSON.stringify(await apiNames(`from=${from}&to=${iso(today)}`)), p30.join('|'));
    check('filtre de période : une campagne sans dates n\'apparaît pas', !p30.includes('Idée sans dates'));
    await page.selectOption('#period', 'all');
    await idle(page);
    check('« Toutes les périodes » : la campagne sans dates réapparaît', (await names(page)).includes('Idée sans dates'));

    await page.click('button.sort[data-sort="name"]');
    await idle(page);
    await page.waitForTimeout(150);
    const asc = await names(page);
    check('tri par nom croissant (aria-sort)', (await page.locator('th[aria-sort="ascending"]').count()) === 1 && JSON.stringify(asc) === JSON.stringify([...asc].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase(), 'fr'))), asc.join('|'));
    await page.click('button.sort[data-sort="name"]');
    await idle(page);
    await page.waitForTimeout(150);
    check('second clic : tri décroissant', (await page.locator('th[aria-sort="descending"]').count()) === 1 && (await names(page))[0] === asc[asc.length - 1]);
    await ctx.close();
  }

  // ---------- États et comportements : API interceptée ----------
  async function withMock(vp, handler, fn) {
    const { ctx, page } = await newPage(vp);
    await login(page, ADMIN);
    await page.route('**/api/v1/survey/campaigns**', handler);
    await page.goto(base + '/campagnes.html');
    await fn(page);
    await ctx.close();
  }
  const DESK = VIEWPORTS.desktop1440;

  await withMock(DESK, fakeCampaigns([mkItem(1)], { delay: 1500 }), async (page) => {
    await page.waitForSelector('#state');
    check('chargement : message visible, aucun faux chiffre', /Chargement des campagnes/.test(await text(page, '#state')) && (await text(page, '#card-total')) === '—' && (await page.locator('#rows tr').count()) === 0);
    await page.screenshot({ path: path.join(SHOTS, 'etat-chargement.png') });
    await idle(page);
    check('chargement : terminé, la ligne apparaît', (await page.locator('#rows tr').count()) === 1);
  });

  let failing = true;
  await withMock(DESK, async (route) => { if (failing) return route.fulfill({ status: 500, headers: CORS, body: JSON.stringify({ success: false, message: 'Erreur' }) }); return fakeCampaigns([mkItem(1), mkItem(2)])(route); }, async (page) => {
    await idle(page);
    check('erreur : bandeau d\'alerte et « Réessayer »', (await page.locator('#banner').isVisible()) && /Impossible de charger les campagnes/.test(await text(page, '#banner-text')));
    check('erreur : cartes « — » et tableau « Données indisponibles », pas de zéro trompeur', (await text(page, '#card-total')) === '—' && /Données indisponibles/.test(await text(page, '#state')) && (await page.locator('#rows tr').count()) === 0);
    await page.screenshot({ path: path.join(SHOTS, 'etat-erreur.png') });
    failing = false;
    await page.click('#retry');
    await page.waitForFunction(() => document.getElementById('banner').hidden);
    check('erreur : « Réessayer » recharge les campagnes', (await page.locator('#rows tr').count()) === 2 && (await text(page, '#card-total')) === '2');
  });

  await withMock(DESK, fakeCampaigns([]), async (page) => {
    await idle(page);
    check('aucune campagne : message dédié, cartes à 0, pas de pagination', /Aucune campagne pour l’instant/.test(await text(page, '#state')) && (await text(page, '#card-total')) === '0' && (await page.locator('#pager').isHidden()) && (await page.locator('#state button').count()) === 0);
    await page.screenshot({ path: path.join(SHOTS, 'etat-aucune-campagne.png') });
  });

  const many = Array.from({ length: 23 }, (_, i) => mkItem(i + 1));
  await withMock(DESK, fakeCampaigns(many), async (page) => {
    await idle(page);
    check('pagination : 10 lignes, « 1–10 sur 23 », Précédent désactivé', (await page.locator('#rows tr').count()) === 10 && (await text(page, '#range')) === '1–10 sur 23' && (await page.locator('#prev').isDisabled()) && !(await page.locator('#next').isDisabled()));
    await page.screenshot({ path: path.join(SHOTS, 'pagination-page1.png'), fullPage: true });
    await page.click('#next'); await idle(page); await page.waitForFunction(() => /11–20/.test(document.getElementById('range').textContent));
    await page.click('#next'); await page.waitForFunction(() => /21–23/.test(document.getElementById('range').textContent));
    check('pagination : dernière page « 21–23 sur 23 », 3 lignes, Suivant désactivé', (await page.locator('#rows tr').count()) === 3 && (await page.locator('#next').isDisabled()));
    await page.click('#prev'); await page.waitForFunction(() => /11–20/.test(document.getElementById('range').textContent));
    check('pagination : Précédent revient à la page 2', (await page.locator('#rows tr').count()) === 10);
    await page.selectOption('#status', 'active');
    await page.waitForFunction(() => /1–7 sur 7/.test(document.getElementById('range').textContent));
    check('un filtre ramène à la première page, total filtré', (await page.locator('#pager').isVisible()));
    check('cartes inchangées par le filtre (23 campagnes)', (await text(page, '#card-total')) === '23');
  });

  // Course entre requêtes : la réponse lente d'une ancienne recherche ne doit pas écraser la récente.
  await withMock(DESK, fakeCampaigns([mkItem(1, { name: 'Alpha lente' }), mkItem(2, { name: 'Bravo rapide' })], { delay: (u) => (u.searchParams.get('q') === 'alpha' ? 1800 : 100) }), async (page) => {
    await idle(page);
    await page.fill('#q', 'alpha');
    await page.waitForTimeout(450); // la recherche « alpha » part (lente)
    await page.fill('#q', 'bravo');
    await page.waitForTimeout(2600);
    check('requêtes concurrentes : le résultat affiché est celui de la dernière saisie', (await names(page)).join() === 'Bravo rapide', (await names(page)).join());
  });

  // Tous les statuts et textes longs
  await withMock(DESK, fakeCampaigns([
    mkItem(1, { status: 'active', name: 'Un nom de campagne particulièrement long pour vérifier le retour à la ligne sans rogner la mise en page', description: 'Une description tout aussi longue pour tester la largeur maximale accordée au texte secondaire dans le tableau.' }),
    mkItem(2, { status: 'draft', starts_on: null, ends_on: null, interviews: 0, investigators: 0, supervisors: 0 }),
    mkItem(3, { status: 'closed', starts_on: '2025-12-01', ends_on: null, interviews: 12345, investigators: 40, supervisors: 6 }),
    mkItem(4, { status: 'active', starts_on: null, ends_on: '2026-01-15' }),
    mkItem(5, { status: 'closed', supervisors: null, investigators: 3, interviews: 9 }),
  ]), async (page) => {
    await idle(page);
    const t = await text(page, '#rows');
    check('dates partielles et absentes : libellés explicites', /Dates non définies/.test(t) && /Dès le 01 déc\. 2025/.test(t) && /Fin non définie/.test(t) && /Jusqu’au 15 janv\. 2026/.test(t) && /Début non défini/.test(t), t);
    const na = await page.locator('#rows .cnt.na').allInnerTexts();
    check('effectif indisponible : « N/D » (et non 0), enquêteurs et entretiens conservés', na.length === 1 && na[0].trim() === 'N/D' && /N\/D 3 9/.test((await page.locator('#rows tr', { hasText: 'Campagne simulée 05' }).innerText()).replace(/\s+/g, ' ')), na.join('|'));
    check('grands nombres : séparateur de milliers (12 345)', /12\s?345/.test(t));
    check('texte long : aucun débordement horizontal', (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 1);
    await page.screenshot({ path: path.join(SHOTS, 'cas-limites.png'), fullPage: true });
  });

  await browser.close();
  server.close();
  const failed = results.filter((r) => !r.ok);
  fs.writeFileSync(path.join(SHOTS, 'e2e-results.json'), JSON.stringify({ total: results.length, failed: failed.length, results }, null, 2));
  console.log(`\n${results.length - failed.length}/${results.length} vérifications réussies`);
  process.exit(failed.length ? 1 : 0);
}

run().catch((e) => { console.error(e); server.close(); process.exit(2); });
