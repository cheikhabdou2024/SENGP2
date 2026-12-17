'use strict';
/* Tableau de bord administrateur (phase 3, interface 01) : calculs, accès par rôle, absence de données fabriquées,
 * règles de période (Africa/Dakar) et signalement des données partielles. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const src = path.join(root, 'src');
const read = (f) => fs.readFileSync(path.join(src, f), 'utf8');
const D = require(path.join(src, 'js', 'dashboard.js'));

const DAY = 24 * 3600 * 1000;
const NOW = Date.parse('2026-06-30T12:00:00Z');
const ago = (d) => new Date(NOW - d * DAY).toISOString();
const resp = (investigator_id, status, daysAgo, v = 1) => ({ investigator_id, status, questionnaire_version: v, created_at: ago(daysAgo), submitted_at: ago(daysAgo) });

const accounts = [
  { id: 's1', role: 'supervisor', status: 'active', full_name: 'Awa Diop', zone: 'Dakar – Centre', supervisor_id: null },
  { id: 's2', role: 'supervisor', status: 'active', full_name: 'Moussa Fall', zone: null, supervisor_id: null },
  { id: 'i1', role: 'investigator', status: 'active', full_name: 'Ibrahima Ndiaye', supervisor_id: 's1' },
  { id: 'i2', role: 'investigator', status: 'active', full_name: 'Fatou Sow', supervisor_id: 's1' },
  { id: 'i3', role: 'investigator', status: 'suspended', full_name: 'Omar Ba', supervisor_id: 's2' },
  { id: 'i4', role: 'investigator', status: 'active', full_name: 'Sans Chef', supervisor_id: null },
  { id: 'a1', role: 'survey_admin', status: 'active', full_name: 'Admin', supervisor_id: null },
];

test('seuls les entretiens soumis sont comptés (ni brouillon, ni rejeté, ni simple consentement)', () => {
  const rows = [
    resp('i1', 'submitted', 1), resp('i1', 'valid', 2), resp('i2', 'flagged', 3),
    resp('i1', 'draft', 1), resp('i2', 'rejected', 1),
    { investigator_id: 'i1', status: 'submitted', questionnaire_version: null, created_at: ago(1) },
  ];
  assert.equal(D.interviews(rows, null, NOW).count, 3);
  assert.equal(D.interviews([], null, NOW).count, 0);
  assert.equal(D.interviews(null, null, NOW).count, 0);
});

test('entretiens soumis : envoyé, validé et à vérifier comptent ; brouillon et rejeté jamais', () => {
  const one = (status) => D.interviews([resp('i1', status, 1)], null, NOW).count;
  assert.equal(one('submitted'), 1);
  assert.equal(one('valid'), 1);
  assert.equal(one('flagged'), 1);
  assert.equal(one('draft'), 0);
  assert.equal(one('rejected'), 0);
  assert.match(read('admin.html'), /statut envoyé, validé ou à vérifier/);
});

test('le compteur dénombre des entretiens, pas des personnes distinctes (deux entretiens = deux)', () => {
  const same = [resp('i1', 'submitted', 1), resp('i1', 'submitted', 1)];
  assert.equal(D.interviews(same, null, NOW).count, 2);
  const h = read('admin.html');
  assert.match(h, /<h2>Entretiens soumis<\/h2>/);
  assert.ok(!/finalisé/i.test(h + read('js/admin.js')), 'l’ancien libellé « finalisés » ne doit plus apparaître');
  assert.ok(!/<h2>Répondants<\/h2>/.test(h), 'le libellé ne doit pas promettre des personnes uniques');
  assert.match(h, /Ce n'est pas un nombre de personnes distinctes/);
});

test('période : jours calendaires en heure de Dakar, bornes incluses, comparaison avec la période précédente', () => {
  // NOW = 30/06 12:00 à Dakar. 7 jours = du 24/06 00:00 au 30/06 23:59:59.999 ; précédente = 17/06 au 23/06.
  const at = (iso) => ({ investigator_id: 'i1', status: 'submitted', questionnaire_version: 1, created_at: iso, submitted_at: iso });
  const rows = [
    at('2026-06-30T23:59:59.999Z'), // dernier instant du jour courant (même après « maintenant ») : inclus
    at('2026-06-24T00:00:00.000Z'), // premier instant de la fenêtre : inclus
    at('2026-06-23T23:59:59.999Z'), // dernier instant de la précédente
    at('2026-06-17T00:00:00.000Z'), // premier instant de la précédente
    at('2026-06-16T23:59:59.999Z'), // trop ancien : dans aucune des deux
    at('2026-07-01T00:00:00.000Z'), // demain : dans aucune
  ];
  const r = D.interviews(rows, 7, NOW);
  assert.equal(r.count, 2);
  assert.equal(r.previous, 2);
  assert.equal(r.delta, 0);
  assert.deepEqual(D.windows(7, NOW), { cur: [D.dayNumber(Date.parse('2026-06-24T00:00:00Z')), D.dayNumber(NOW)], prev: [D.dayNumber(Date.parse('2026-06-17T00:00:00Z')), D.dayNumber(Date.parse('2026-06-23T00:00:00Z'))] });
  assert.equal(D.describe(7, NOW), 'Du 24/06/2026 au 30/06/2026 (heure de Dakar)');
  assert.equal(D.describe(null, NOW), 'Depuis le début de la collecte');
  // Fenêtres adjacentes sans trou ni chevauchement.
  const w = D.windows(30, NOW);
  assert.equal(w.prev[1] + 1, w.cur[0]);
  assert.equal(w.cur[1] - w.cur[0] + 1, 30);
  assert.equal(w.prev[1] - w.prev[0] + 1, 30);
});

test('période : changement de mois et d’année', () => {
  const now = Date.parse('2027-01-03T08:00:00Z');
  assert.equal(D.describe(7, now), 'Du 28/12/2026 au 03/01/2027 (heure de Dakar)');
  const leap = Date.parse('2028-03-02T10:00:00Z');
  assert.equal(D.describe(3, leap), 'Du 29/02/2028 au 02/03/2028 (heure de Dakar)');
});

test('fuseau : Africa/Dakar (UTC+0), quel que soit le fuseau de l’appareil', () => {
  const instant = Date.parse('2026-06-30T23:30:00Z'); // 30/06 à Dakar ; déjà le 01/07 à Paris et à Auckland
  const expected = D.dayNumber(Date.parse('2026-06-30T00:00:00Z'));
  const prevTZ = process.env.TZ;
  try {
    for (const tz of ['Europe/Paris', 'Pacific/Auckland', 'America/Los_Angeles', 'UTC']) {
      process.env.TZ = tz;
      assert.equal(D.dayNumber(instant), expected, `fuseau ${tz}`);
      assert.equal(D.describe(1, instant), 'Du 30/06/2026 au 30/06/2026 (heure de Dakar)', `fuseau ${tz}`);
    }
  } finally {
    if (prevTZ === undefined) delete process.env.TZ; else process.env.TZ = prevTZ;
  }
  assert.equal(D.TZ, 'Africa/Dakar');
  assert.ok(Number.isNaN(D.dayNumber(NaN)));
  assert.ok(Number.isNaN(D.dayNumber(Date.parse('pas une date'))));
  // Une date invalide n'entre dans aucune période.
  assert.equal(D.interviews([{ investigator_id: 'i1', status: 'submitted', questionnaire_version: 1, created_at: 'n/a' }], 7, NOW).count, 0);
});

test('période : variation calculée seulement si la période précédente compte des entretiens', () => {
  const rows = [resp('i1', 'submitted', 1), resp('i1', 'submitted', 2), resp('i1', 'submitted', 3), resp('i1', 'submitted', 9)];
  const r = D.interviews(rows, 7, NOW);
  assert.equal(r.count, 3);
  assert.equal(r.previous, 1);
  assert.equal(r.delta, 200);
  const none = D.interviews([resp('i1', 'submitted', 1)], 7, NOW);
  assert.equal(none.delta, null);
  assert.equal(none.previous, 0);
  assert.equal(D.interviews(rows, null, NOW).delta, null);
  // Baisse
  assert.equal(D.interviews([resp('i1', 'submitted', 1), resp('i1', 'submitted', 8), resp('i1', 'submitted', 9), resp('i1', 'submitted', 10)], 7, NOW).delta, -67);
  assert.equal(D.periodByKey('30').days, 30);
  assert.equal(D.periodByKey('inconnu').days, null);
});

test('enquêteurs : comptes activés et enquêteurs ayant réellement réalisé des entretiens sont deux nombres distincts', () => {
  const rows = [resp('i1', 'submitted', 1), resp('i1', 'valid', 2), resp('i3', 'submitted', 1), resp('i2', 'draft', 1), resp('i2', 'rejected', 1), resp('i1', 'submitted', 40)];
  // i3 est suspendu : son entretien ne le rend pas « actif ».
  assert.deepEqual(D.investigators(accounts, rows, null, NOW), { activated: 3, total: 4, withInterviews: 1, partial: false });
  assert.equal(D.investigators(accounts, rows, 7, NOW).withInterviews, 1);
  assert.equal(D.investigators(accounts, [resp('i4', 'submitted', 80)], 7, NOW).withInterviews, 0);
  assert.equal(D.investigators(accounts, [resp('i4', 'submitted', 80)], 90, NOW).withInterviews, 1);
  // Sans réponses chargées : le second nombre est indisponible, jamais 0.
  assert.deepEqual(D.investigators(accounts, null, 7, NOW), { activated: 3, total: 4, withInterviews: null, partial: false });
  assert.deepEqual(D.investigators([], [], null, NOW), { activated: 0, total: 0, withInterviews: 0, partial: false });
  assert.equal(D.investigators(null, null, null, NOW).total, 0);
});

test('équipes : enquêteurs regroupés par superviseur, entretiens attribués, jamais de progression inventée', () => {
  const rows = [resp('i1', 'submitted', 1), resp('i1', 'submitted', 2), resp('i2', 'valid', 3), resp('i4', 'submitted', 1), resp('i1', 'draft', 1)];
  const t = D.teams(accounts, rows, null, NOW);
  const by = Object.fromEntries(t.map((x) => [x.name, x]));
  assert.deepEqual(by['Dakar – Centre'], { name: 'Dakar – Centre', investigators: 2, interviews: 3, partial: false });
  assert.equal(by['Équipe de Moussa Fall'].investigators, 1);
  assert.equal(by['Équipe de Moussa Fall'].interviews, 0);
  assert.equal(by['Sans superviseur'].interviews, 1);
  assert.equal(t[0].name, 'Dakar – Centre', 'trié par nombre d’entretiens');
  for (const x of t) assert.deepEqual(Object.keys(x).sort(), ['interviews', 'investigators', 'name', 'partial']);
  // Sur une période, seuls les entretiens de la période comptent.
  const week = D.teams(accounts, [resp('i1', 'submitted', 1), resp('i1', 'submitted', 30)], 7, NOW);
  assert.equal(week.find((x) => x.name === 'Dakar – Centre').interviews, 1);
});

test('formats : séparateur de milliers fin et initiales', () => {
  assert.equal(D.formatInt(1248), '1 248');
  assert.equal(D.formatInt(12), '12');
  assert.equal(D.initials('Admin Enquête'), 'AE');
  assert.equal(D.initials('Madonna'), 'M');
  assert.equal(D.initials(''), '?');
});

test('accès : la page est réservée à l’administrateur et protégée par le garde', () => {
  for (const f of ['admin.html', 'comptes.html']) {
    const h = read(f);
    assert.ok(h.includes('data-roles="survey_admin"'), `${f} : réservée à survey_admin`);
    assert.ok(h.indexOf('js/guard.js') > h.indexOf('js/session.js'), `${f} : garde après la session`);
  }
  const guard = read('js/guard.js');
  assert.match(guard, /indexOf\(s\.account\.role\) === -1/);
  assert.match(guard, /homeFor\(s\.account\.role\)/);
  // Exécution réelle du garde avec un enquêteur, un superviseur et un administrateur.
  const vm = require('node:vm');
  const S = require(path.join(src, 'js', 'session.js'));
  for (const [role, home] of [['investigator', 'enqueteur.html'], ['supervisor', 'supervision.html'], ['survey_admin', null]]) {
    const mem = new Map([['survey.session', JSON.stringify({ token: 't', account: { role, full_name: 'X' }, permissions: [] })]]);
    let redirected = null;
    const sandbox = {
      sessionStorage: { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem() {}, removeItem() {} },
      location: { replace: (u) => { redirected = u; } },
      document: { documentElement: { getAttribute: () => 'survey_admin' }, addEventListener() {}, getElementById: () => null },
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(src, 'js', 'session.js'), 'utf8'), sandbox);
    vm.runInContext(read('js/guard.js'), sandbox);
    assert.equal(redirected, home, `rôle ${role}`);
  }
  assert.ok(S.homeFor('investigator') === 'enqueteur.html');
});

test('aucune donnée de la maquette n’est reprise comme donnée réelle', () => {
  const files = ['admin.html', 'js/admin.js', 'js/dashboard.js'];
  const illustrative = [/1[\s  ]?248/, /2[\s  ]?000\s+répondants/, /\b62\s?%/, /\b78\s?%/, /\b86\s?%/, /\b24\s?\/\s?28/, /Dakar\s?[–-]\s?Aéroport/, /\b225\b/, /\b399\b/];
  for (const f of files) {
    const t = read(f);
    for (const p of illustrative) assert.ok(!p.test(t), `${f} : valeur illustrative de la maquette (${p})`);
  }
  const h = read('admin.html');
  // Les anciens graphiques « maquette » (âge, intérêt, voyageurs fréquents) ne sont plus codés en dur : ils viennent de l'API de résultats.
  assert.equal((h.match(/Données indisponibles/g) || []).length, 0);
  assert.match(read('js/admin.js'), /Données indisponibles/);
  assert.ok(!/tranche d.âge|Voyageurs fréquents|Intérêt pour/.test(h), 'plus de widget fixe lié à une question précise');
  assert.ok(!/<canvas|chart\.js|d3\b/i.test(h + read('js/admin.js')), 'pas de graphique alimenté sans API');
});

test('la page n’appelle que les API prévues (comptes, réponses, vue d’ensemble des résultats) et ne lit pas les réponses une à une', () => {
  const js = read('js/admin.js');
  const calls = [...js.matchAll(/SurveyApi\.(\w+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(calls)].sort(), ['accounts', 'reportingOverview', 'responses']);
  assert.ok(!/fetch\(/.test(js), 'les appels passent par SurveyApi');
});

test('états : chargement, erreur avec nouvel essai et absence de données sont gérés', () => {
  const h = read('admin.html');
  assert.match(h, /id="loading"[^>]*role="status"/);
  assert.match(h, /id="banner"[^>]*role="alert"/);
  assert.match(h, /id="retry"/);
  const js = read('js/admin.js');
  assert.match(js, /Impossible de charger/);
  assert.match(js, /Aucun entretien pour l/);
  assert.match(js, /Aucune équipe/);
  assert.match(js, /\$\('retry'\)\.addEventListener\('click'/);
});

test('navigation : seules les rubriques existantes sont actives, les autres sont annoncées « Bientôt »', () => {
  const h = read('admin.html');
  const items = [...h.matchAll(/<li><(a|span) class="nav-item([^"]*)"([^>]*)>[\s\S]*?<span>([^<]+)<\/span>/g)]
    .map((m) => ({ tag: m[1], cls: m[2], href: (/href="([^"]+)"/.exec(m[3]) || [])[1], label: m[4] }));
  assert.deepEqual(items.map((i) => i.label), ['Tableau de bord', 'Enquêtes', 'Campagnes', 'Contrôle qualité', 'Enquêteurs', 'Superviseurs', 'Inviter des comptes', 'Questionnaires', 'Conformité', 'Statistiques', 'Exports', 'Paramètres']);
  for (const i of items) {
    if (i.tag === 'span') assert.match(i.cls, /is-soon/, `${i.label} sans page doit être inactive`);
    else assert.ok(fs.existsSync(path.join(src, i.href.split('#')[0])), `${i.label} : ${i.href} introuvable`);
  }
});

test('mise en page responsive : tablette, mobile et menu escamotable', () => {
  const css = read('css/admin.css');
  assert.match(css, /@media \(max-width: 1099px\)/);
  assert.match(css, /@media \(max-width: 719px\)/);
  assert.match(css, /\.kpis \{[^}]*grid-template-columns: repeat\(4/);
  assert.match(css, /prefers-reduced-motion/);
  assert.ok(!/url\(['"]?https?:/.test(css), 'aucune ressource externe');
  assert.ok(read('admin.html').includes('css/admin.css'));
});

test('aucun fichier de frontend/ ni de website/ n’est concerné par cette interface', () => {
  const files = ['admin.html', 'comptes.html', 'js/admin.js', 'js/dashboard.js', 'css/admin.css'];
  for (const f of files) assert.ok(!/\.\.\/frontend|\.\.\/website|sengp\.vercel\.app/.test(read(f)), f);
});

// ---- Limite de lecture : 20 pages de 100 ----
const fakeApi = (total, opts = {}) => {
  const calls = [];
  const fn = (limit, offset) => {
    calls.push([limit, offset]);
    if (opts.failAt === offset) return Promise.resolve({ ok: false, message: 'boom' });
    const n = Math.max(0, Math.min(limit, total - offset));
    return Promise.resolve({ ok: true, data: Array.from({ length: n }, (_, i) => ({ id: offset + i })) });
  };
  fn.calls = calls;
  return fn;
};

test('lecture paginée : 100 par page, 20 pages au plus, partiel dès que la limite est atteinte', async () => {
  assert.equal(D.PAGE, 100);
  assert.equal(D.MAX_PAGES, 20);
  const small = fakeApi(150);
  const a = await D.loadAll(small);
  assert.deepEqual([a.ok, a.rows.length, a.partial], [true, 150, false]);
  assert.equal(small.calls.length, 2);
  const almost = fakeApi(1999);
  const b = await D.loadAll(almost);
  assert.deepEqual([b.rows.length, b.partial], [1999, false]);
  assert.equal(almost.calls.length, 20);
  const full = fakeApi(5000);
  const c = await D.loadAll(full);
  assert.deepEqual([c.rows.length, c.partial], [2000, true]);
  assert.equal(full.calls.length, 20, 'jamais plus de 20 appels');
  // 2 000 exactement : on ne peut pas savoir s'il en reste, donc partiel par prudence.
  const exact = await D.loadAll(fakeApi(2000));
  assert.deepEqual([exact.rows.length, exact.partial], [2000, true]);
  // Erreur en cours de route : aucune donnée à moitié affichée.
  const bad = await D.loadAll(fakeApi(500, { failAt: 200 }));
  assert.equal(bad.ok, false);
  assert.equal(bad.rows, undefined);
  const none = await D.loadAll(fakeApi(0));
  assert.deepEqual([none.ok, none.rows.length, none.partial], [true, 0, false]);
});

test('données partielles : aucune variation, jamais présentée comme exhaustive', () => {
  const rows = [resp('i1', 'submitted', 1), resp('i1', 'submitted', 2), resp('i1', 'submitted', 9), resp('i1', 'submitted', 10)];
  const complete = D.interviews(rows, 7, NOW, false);
  assert.equal(complete.delta, 0);
  assert.equal(complete.partial, false);
  const partial = D.interviews(rows, 7, NOW, true);
  assert.equal(partial.count, 2, 'le compte reste un minimum utilisable');
  assert.equal(partial.delta, null, 'variation supprimée');
  assert.equal(partial.partial, true);
  const up = [resp('i1', 'submitted', 1), resp('i1', 'submitted', 2), resp('i1', 'submitted', 3), resp('i1', 'submitted', 9)];
  assert.equal(D.interviews(up, 7, NOW, false).delta, 200);
  assert.equal(D.interviews(up, 7, NOW, true).delta, null);
  assert.equal(D.interviews(up, null, NOW, true).partial, true);
});

test('données partielles : équipes et activité des enquêteurs signalées comme des minimums', () => {
  const rows = [resp('i1', 'submitted', 1), resp('i3', 'submitted', 1)];
  const t = D.teams(accounts, rows, 7, NOW, true);
  assert.ok(t.length > 0 && t.every((x) => x.partial === true));
  assert.ok(D.teams(accounts, rows, 7, NOW, false).every((x) => x.partial === false));
  assert.equal(D.investigators(accounts, rows, 7, NOW, true).partial, true);
  assert.equal(D.investigators(accounts, rows, 7, NOW, false).partial, false);
  assert.equal(D.investigators(accounts, null, 7, NOW, true).partial, false);
  assert.equal(D.investigators(accounts, null, 7, NOW, true).withInterviews, null);
});

test('plus ancienne date lue (heure de Dakar)', () => {
  assert.equal(D.oldestDate([resp('i1', 'submitted', 3), resp('i1', 'submitted', 40)]), D.describe(1, NOW - 40 * DAY).split(' ')[1]);
  assert.equal(D.oldestDate([]), null);
  assert.equal(D.oldestDate([{ created_at: 'n/a' }]), null);
});

test('interface : les données partielles sont annoncées clairement', () => {
  const h = read('admin.html');
  assert.match(h, /id="partial"[^>]*role="status"[^>]*hidden/);
  assert.match(h, /Données partielles/);
  const js = read('js/admin.js');
  assert.match(js, /sont des minimums et ne couvrent pas nécessairement toute la période/);
  assert.match(js, /Aucune variation n.{1,8}est affichée/);
  assert.match(js, /D\.interviews\(state\.responses, p\.days, now, partial\)/);
  assert.match(js, /D\.investigators\([^)]*partial\)/);
  assert.match(js, /D\.teams\([^)]*partial\)/);
  assert.match(js, /Données partielles : variation non calculée/);
  assert.ok(!/\bPAGE \* MAX_PAGES/.test(js.replace(/D\.PAGE \* D\.MAX_PAGES/g, '')), 'constantes lues dans dashboard.js');
});
