'use strict';
/* Gestion des campagnes (phase 3, interface 02) : requêtes, périodes, libellés, accès, absence de données fictives,
 * actions non branchées, responsive. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const src = path.join(root, 'src');
const read = (f) => fs.readFileSync(path.join(src, f), 'utf8');
global.window = undefined;
const D = require(path.join(src, 'js', 'dashboard.js'));
globalThis.SurveyDashboard = D;
const C = require(path.join(src, 'js', 'campaigns.js'));

const NOW = Date.parse('2026-06-30T12:00:00Z');

test('requête : paramètres par défaut, recherche nettoyée, filtres absents s’ils sont vides', () => {
  assert.deepEqual(C.buildParams({}, NOW), { limit: 10, offset: 0, sort: 'created', dir: 'desc' });
  const p = C.buildParams({ q: '  dakar  ', status: 'active', period: 'all', sort: 'name', dir: 'asc', offset: 20, limit: 10 }, NOW);
  assert.deepEqual(p, { limit: 10, offset: 20, sort: 'name', dir: 'asc', q: 'dakar', status: 'active' });
  assert.ok(!('q' in C.buildParams({ q: '   ' }, NOW)));
  assert.ok(!('status' in C.buildParams({ status: '' }, NOW)));
});

test('périodes : jours calendaires de Dakar, aujourd’hui inclus, bornes exactes', () => {
  assert.equal(C.periodRange('all', NOW), null);
  assert.equal(C.periodRange(undefined, NOW), null);
  assert.deepEqual(C.periodRange('30', NOW), { from: '2026-06-01', to: '2026-06-30' });
  assert.deepEqual(C.periodRange('90', NOW), { from: '2026-04-02', to: '2026-06-30' });
  assert.deepEqual(C.periodRange('365', NOW), { from: '2025-07-01', to: '2026-06-30' });
  assert.deepEqual(C.periodRange('year', NOW), { from: '2026-01-01', to: '2026-12-31' });
  assert.equal(C.periodRange('abc', NOW), null);
  // Le jour est celui de Dakar, pas celui de l'appareil : 23h30 UTC le 30/06 reste le 30/06 pour tous les fuseaux.
  const late = Date.parse('2026-06-30T23:30:00Z');
  const prev = process.env.TZ;
  try {
    for (const tz of ['Europe/Paris', 'Pacific/Auckland', 'America/Los_Angeles']) {
      process.env.TZ = tz;
      assert.equal(C.periodRange('30', late).to, '2026-06-30', tz);
    }
  } finally {
    if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev;
  }
  // Début d'année et année bissextile
  assert.deepEqual(C.periodRange('30', Date.parse('2028-03-01T00:00:00Z')), { from: '2028-02-01', to: '2028-03-01' });
  assert.equal(C.periodRange('year', Date.parse('2027-01-01T00:00:00Z')).from, '2027-01-01');
  const p = C.buildParams({ period: '30' }, NOW);
  assert.equal(p.from, '2026-06-01');
  assert.equal(p.to, '2026-06-30');
});

test('filtres actifs : détecte recherche, statut et période', () => {
  assert.equal(C.hasFilters({}), false);
  assert.equal(C.hasFilters({ period: 'all', q: '  ', status: '' }), false);
  assert.equal(C.hasFilters({ q: 'a' }), true);
  assert.equal(C.hasFilters({ status: 'draft' }), true);
  assert.equal(C.hasFilters({ period: '30' }), true);
});

test('dates : format français sans décalage de fuseau, cas partiels et absents explicites', () => {
  assert.equal(C.formatDate('2025-01-31'), '31 janv. 2025');
  assert.equal(C.formatDate('2025-12-01'), '01 déc. 2025');
  assert.equal(C.formatDate('2025-08-09'), '09 août 2025');
  assert.equal(C.formatDate(null), '');
  assert.equal(C.formatDate('31/01/2025'), '');
  assert.deepEqual(C.periodLines({ starts_on: '2025-01-01', ends_on: '2025-01-31' }), ['01 janv. 2025 –', '31 janv. 2025']);
  assert.deepEqual(C.periodLines({ starts_on: '2025-03-01', ends_on: null }), ['Dès le 01 mars 2025', 'Fin non définie']);
  assert.deepEqual(C.periodLines({ starts_on: null, ends_on: '2025-01-15' }), ['Début non défini', 'Jusqu’au 15 janv. 2025']);
  assert.deepEqual(C.periodLines({ starts_on: null, ends_on: null }), ['Dates non définies']);
  const prev = process.env.TZ;
  try {
    process.env.TZ = 'Pacific/Auckland';
    assert.equal(C.formatDate('2025-01-01'), '01 janv. 2025');
  } finally {
    if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev;
  }
});

test('statuts : libellés du PDF de maquette, trois statuts seulement', () => {
  assert.deepEqual(Object.keys(C.STATUS).sort(), ['active', 'closed', 'draft', 'paused']);
  assert.equal(C.STATUS.active.label, 'En cours');
  assert.equal(C.STATUS.draft.label, 'Brouillon');
  assert.equal(C.STATUS.closed.label, 'Terminée');
  assert.deepEqual(C.STATUS_OPTIONS.map((o) => o.label), ['Tous les statuts', 'En cours', 'En pause', 'Brouillons', 'Terminées']);
  assert.deepEqual(C.PERIOD_OPTIONS.map((o) => o.value), ['all', '30', '90', '365', 'year']);
});

test('cartes : valeurs du récapitulatif de l’API, rien sans récapitulatif', () => {
  assert.equal(C.cards(null), null);
  assert.equal(C.cards(undefined), null);
  const c = C.cards({ total: 6, active: 2, draft: 1, closed: 3 });
  assert.deepEqual(c.map((x) => [x.label, x.value]), [['Campagnes au total', 6], ['En cours', 2], ['Brouillons', 1], ['Terminées', 3]]);
  assert.equal(C.cards({ total: 0, active: 0, draft: 0, closed: 0 })[0].value, 0);
});

test('pagination : libellé de la plage', () => {
  assert.equal(C.rangeLabel(0, 10, 23), '1–10 sur 23');
  assert.equal(C.rangeLabel(20, 3, 23), '21–23 sur 23');
  assert.equal(C.rangeLabel(0, 0, 0), '0 résultat');
  assert.equal(C.rangeLabel(0, 4, 1248), '1–4 sur 1 248');
});

test('accès : page réservée à l’administrateur, protégée par le garde, indexation interdite', () => {
  const h = read('campagnes.html');
  assert.ok(h.includes('data-roles="survey_admin"'));
  assert.ok(h.indexOf('js/guard.js') > h.indexOf('js/session.js'));
  assert.match(h, /name="robots" content="noindex/);
  assert.match(read('js/api.js'), /campaigns: function/);
  const js = read('js/campagnes.js');
  const calls = [...js.matchAll(/SurveyApi\.(\w+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(calls)], ['campaigns']);
});

test('menu : « Campagnes » sélectionnée sur sa page, lien actif depuis le tableau de bord', () => {
  const h = read('campagnes.html');
  assert.match(h, /<a class="nav-item is-active" href="campagnes\.html" aria-current="page">[\s\S]*?<span>Campagnes<\/span>/);
  assert.equal((h.match(/aria-current="page"/g) || []).length, 1);
  assert.match(read('admin.html'), /<a class="nav-item" href="campagnes\.html">[\s\S]*?<span>Campagnes<\/span>/);
  assert.match(h, /logo-officiel-sengp\.webp/);
  assert.match(h, /<span class="wm-tag">Survey<\/span>/);
  assert.ok(fs.existsSync(path.join(src, 'img', 'logo-officiel-sengp.webp')));
});

test('aucune donnée fictive de la maquette dans la page ni dans ses scripts', () => {
  const files = ['campagnes.html', 'js/campagnes.js', 'js/campaigns.js'];
  const mock = [/Voyageurs\s&\smobilisation des GP/, /Collecte Dakar et régions/, /Pilote diaspora France/, /1[\s ]?248/, /\b2[\s ]000\b/, /756/, /\b800\b/, /Enquête nationale sur les voyageurs/];
  for (const f of files) for (const p of mock) assert.ok(!p.test(read(f)), `${f} : ${p}`);
  // Les cartes démarrent sans chiffre.
  const h = read('campagnes.html');
  for (const id of ['total', 'active', 'draft', 'closed']) assert.match(h, new RegExp(`id="card-${id}" class="kpi-val">—<`));
  assert.ok(!/class="bar"|<progress/.test(h + read('js/campagnes.js')), 'pas de barre de progression sans objectif de campagne');
});

test('effectifs observés, jamais présentés comme des équipes affectées', () => {
  const h = read('campagnes.html');
  assert.match(h, /Superviseurs<small>ayant collecté<\/small>/);
  assert.match(h, /Enquêteurs<small>ayant collecté<\/small>/);
  assert.match(h, /Entretiens<small>soumis<\/small>/);
  assert.match(h, /ne représentent pas des équipes affectées/);
  assert.match(read('js/campagnes.js'), /Aucun entretien soumis : aucune équipe observée/);
});

test('« Nouvelle campagne » mène au formulaire ; « Voir » ouvre le détail ; « ⋮ » reste inerte (aucun écran inventé)', () => {
  const h = read('campagnes.html');
  const js = read('js/campagnes.js');
  assert.match(h, /<a id="new-campaign" class="btn-orange" href="nouvelle-campagne\.html">[\s\S]*?Nouvelle campagne/);
  assert.ok(!/id="new-campaign"[^>]*data-action/.test(h));
  assert.ok(fs.existsSync(path.join(src, 'nouvelle-campagne.html')));
  assert.ok(fs.existsSync(path.join(src, 'detail-campagne.html')));
  // « Voir » : vrai lien vers le détail, avec l'identifiant de LA campagne de la ligne (échappé), pas un bouton inerte.
  assert.match(js, /el\('a', 'btn-line'\)/);
  assert.match(js, /view\.href = 'detail-campagne\.html\?id=' \+ encodeURIComponent\(c\.id\)/);
  assert.ok(!/'data-action', 'view'/.test(js));
  assert.ok(!/aria-disabled', 'true'[\s\S]{0,80}Voir/.test(js));
  // « ⋮ » reste inerte et annoncé comme tel.
  assert.match(js, /'data-action', 'more'/);
  assert.match(js, /pas encore disponible/);
  assert.match(js, /e\.preventDefault\(\);\s*notice/);
  assert.ok(!/create:/.test(js), 'plus de message « création indisponible »');
  // La page liste ne fait elle-même aucune écriture, navigation programmée ni ouverture de fenêtre.
  assert.ok(!/location\.(href|assign|replace)|window\.open|\.showModal|method: 'POST'|request\('(POST|PATCH|DELETE)'/.test(js));
  assert.ok(!/<dialog|class="modal"/.test(h));
  // Côté application : création (formulaire) et objectif (détail, brouillon seulement). Ni suppression, ni changement de statut, ni modification générale.
  const api = read('js/api.js');
  assert.ok(!/updateCampaign|deleteCampaign|activateCampaign|campaigns\/.*(DELETE|status)/.test(api));
  assert.equal((api.match(/request\('POST', '\/campaigns'/g) || []).length, 1);
  // Modifications côté application : objectif d'une campagne (détail) et fiche d'un enquêteur (phase 3.5) ; jamais la campagne elle-même.
  assert.equal((api.match(/request\('PATCH', '\/campaigns\//g) || []).length, 1);
  assert.match(api, /request\('PATCH', '\/campaigns\/' \+ encodeURIComponent\(id\) \+ '\/target'/);
});

test('états : chargement, erreur avec nouvel essai, liste vide, filtre sans résultat', () => {
  const h = read('campagnes.html');
  assert.match(h, /id="state"[^>]*role="status"[^>]*>Chargement des campagnes…/);
  assert.match(h, /id="banner"[^>]*role="alert"/);
  assert.match(h, /id="retry"/);
  const js = read('js/campagnes.js');
  assert.match(js, /Impossible de charger les campagnes/);
  assert.match(js, /Données indisponibles/);
  assert.match(js, /Aucune campagne pour l’instant/);
  assert.match(js, /Aucune campagne ne correspond à votre recherche/);
  assert.match(js, /Réinitialiser les filtres/);
  assert.match(js, /mine !== seq/); // ignore une réponse périmée
  assert.match(js, /clearTimeout\(timer\)/); // recherche différée
});

test('tri accessible (aria-sort) et pagination côté serveur', () => {
  const h = read('campagnes.html');
  assert.equal((h.match(/aria-sort="none"/g) || []).length, 2);
  assert.match(h, /data-sort="name"/);
  assert.match(h, /data-sort="period"/);
  assert.match(h, /id="prev"/);
  assert.match(h, /id="next"/);
  assert.match(read('js/campagnes.js'), /state\.offset \+= state\.limit/);
});

test('responsive : tableau en cartes sous 900 px et entre 1100 et 1279 px, filtres empilés, bouton pleine largeur', () => {
  const css = read('css/admin.css');
  assert.match(css, /@media \(max-width: 899px\), \(min-width: 1100px\) and \(max-width: 1279px\)/);
  assert.match(css, /content: attr\(data-label\)/);
  assert.match(css, /\.filters \{ grid-template-columns: 1fr; gap: 10px; \}/);
  assert.match(css, /\.btn-orange \{ width: 100%/);
  assert.match(read('campagnes.html'), /<main id="contenu"/);
  for (const col of ['Campagne', 'Période', 'Statut', 'Actions']) assert.match(read('campagnes.html'), new RegExp(`>${col}`));
  const js = read('js/campagnes.js');
  for (const l of ['Campagne', 'Période', 'Superviseurs', 'Enquêteurs', 'Entretiens', 'Statut', 'Actions']) assert.match(js, new RegExp(`cell\\(tr, '${l}'`));
});

test('sécurité du rendu : aucune injection HTML, scripts et styles externes interdits', () => {
  for (const f of ['js/campagnes.js', 'js/campaigns.js', 'js/shell.js']) {
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/.test(read(f)), f);
  }
  const h = read('campagnes.html');
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(h));
  assert.ok(!/\sstyle\s*=/i.test(h) && !/\son[a-z]+\s*=/i.test(h));
  assert.ok(!/\.\.\/frontend|\.\.\/website|sengp\.vercel\.app/.test(h + read('js/campagnes.js')));
});

test('service worker : la page, ses scripts et le logo sont précachés', () => {
  const sw = read('sw.js');
  for (const f of ['campagnes.html', 'js/campaigns.js', 'js/campagnes.js', 'js/shell.js', 'img/logo-officiel-sengp.webp']) assert.ok(sw.includes(`'${f}'`), f);
});

test('effectif indisponible (null) : « N/D » avec explication, jamais 0 ni « — »', () => {
  const js = read('js/campagnes.js');
  assert.match(js, /n === null \|\| n === undefined/);
  assert.match(js, /'N\/D'/);
  assert.match(js, /le rattachement des enquêteurs a changé depuis le début de la campagne/);
  assert.match(read('css/admin.css'), /\.cnt\.na/);
  // Seuls les superviseurs peuvent être indisponibles ; enquêteurs et entretiens viennent d'un comptage direct.
  assert.match(js, /count\(cell\(tr, 'Superviseurs'\), 'i-users', c\.supervisors, none, '/);
  assert.match(js, /count\(cell\(tr, 'Enquêteurs'\), 'i-users', c\.investigators, none\)/);
});

test('mise en page : la colonne Superviseurs précise « ayant collecté » (observé, pas affecté)', () => {
  assert.match(read('campagnes.html'), /Superviseurs<small>ayant collecté<\/small>/);
  assert.match(read('campagnes.html'), /title="Superviseurs des enquêteurs ayant soumis des entretiens dans cette campagne"/);
});

