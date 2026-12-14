'use strict';
/* Gestion des enquêteurs (phase 3.5) : fonctions pures, structure des trois pages, absence de données de la maquette, et exécution
 * réelle des scripts de page avec un DOM simulé (liste, création, fiche). Les tests d'API sont dans backend/tests-survey/integration. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { boot, settle, wait, ok, fail } = require('./fake-dom');

const src = path.resolve(__dirname, '..', 'src');
const read = (f) => fs.readFileSync(path.join(src, f), 'utf8');
global.window = undefined;
const D = require(path.join(src, 'js', 'dashboard.js'));
globalThis.SurveyDashboard = D;
const I = require(path.join(src, 'js', 'investigators.js'));

const ID = '3f2b8c1e-5d4a-4b6f-9a7e-1c2d3e4f5a6b';
const SUP = '9a8b7c6d-1111-4222-8333-444455556666';
const acc = (o = {}) => ({ id: ID, email: 'awa.diop@exemple.invalide', full_name: 'Awa Diop', role: 'investigator', status: 'active', zone: 'Zone A', supervisor_id: null, must_change_password: true, supervisor: null, ...o });
const summary = (o = {}) => ({ total: 28, active: 24, suspended: 2, disabled: 2, ...o });
const listData = (items, o = {}) => ({ items, total: items.length, limit: 10, offset: 0, summary: summary(), zones: ['Zone A', 'Zone B'], ...o });
const sups = [
  { id: SUP, full_name: 'Sup Actif', role: 'supervisor', status: 'active' },
  { id: '11111111-1111-4111-8111-111111111111', full_name: 'Sup Suspendu', role: 'supervisor', status: 'suspended' },
  { id: '22222222-2222-4222-8222-222222222222', full_name: 'Sup Désactivé', role: 'supervisor', status: 'disabled' },
  { id: '33333333-3333-4333-8333-333333333333', full_name: 'Un Admin', role: 'survey_admin', status: 'active' },
];

// ------------------------------------------------------------------ fonctions pures
test('requête : paramètres par défaut, recherche nettoyée, filtres absents s’ils sont vides', () => {
  assert.deepEqual(I.buildParams({}), { limit: 10, offset: 0 });
  assert.deepEqual(I.buildParams({ q: '  awa ', status: 'suspended', zone: 'Zone A', offset: 20 }), { limit: 10, offset: 20, q: 'awa', status: 'suspended', zone: 'Zone A' });
  assert.ok(!('q' in I.buildParams({ q: '   ' })));
  assert.equal(I.hasFilters({}), false);
  assert.equal(I.hasFilters({ zone: 'Z' }), true);
});

test('indicateurs : viennent du récapitulatif serveur, rien sans lui', () => {
  assert.equal(I.cards(null), null);
  const c = I.cards(summary());
  assert.deepEqual(c.map((x) => [x.key, x.value]), [['total', 28], ['active', 24], ['suspended', 2], ['disabled', 2]]);
  assert.deepEqual(c.map((x) => x.label), ['Tous les enquêteurs', 'Actifs', 'Suspendus', 'Désactivés']);
});

test('statuts : libellés du modèle métier (active, suspended, disabled)', () => {
  assert.equal(I.statusInfo('active').label, 'Actif');
  assert.equal(I.statusInfo('suspended').label, 'Suspendu');
  assert.equal(I.statusInfo('disabled').label, 'Désactivé');
  assert.deepEqual(I.STATUS_OPTIONS.map((o) => o.value), ['', 'active', 'suspended', 'disabled']);
});

test('pagination : plage affichée et numéros de page', () => {
  assert.equal(I.rangeLabel(0, 6, 28), '1–6 sur 28 enquêteurs');
  assert.equal(I.rangeLabel(0, 1, 1), '1–1 sur 1 enquêteur');
  assert.equal(I.rangeLabel(0, 0, 0), '0 résultat');
  assert.deepEqual(I.pageWindow(1, 3), [1, 2, 3]);
  assert.deepEqual(I.pageWindow(1, 10), [1, 2, 3, 4, 5]);
  assert.deepEqual(I.pageWindow(5, 10), [3, 4, 5, 6, 7]);
  assert.deepEqual(I.pageWindow(10, 10), [6, 7, 8, 9, 10]);
  assert.deepEqual(I.pageWindow(1, 0), []);
});

test('nom : prénom / nom séparés au premier espace et recollés sans perte', () => {
  assert.deepEqual(I.splitName('Awa Diop'), { first: 'Awa', last: 'Diop' });
  assert.deepEqual(I.splitName('Marie Claire Ndiaye'), { first: 'Marie', last: 'Claire Ndiaye' });
  assert.deepEqual(I.splitName('Madonna'), { first: 'Madonna', last: '' });
  assert.deepEqual(I.splitName('  Awa   Diop '), { first: 'Awa', last: 'Diop' });
  for (const n of ['Awa Diop', 'Marie Claire Ndiaye']) { const s = I.splitName(n); assert.equal(I.joinName(s.first, s.last), n); }
});

test('mot de passe : 10 caractères au moins, 72 octets au plus (comme le serveur)', () => {
  assert.match(I.passwordError(''), /Saisissez/);
  assert.match(I.passwordError('123456789'), /au moins 10/);
  assert.equal(I.passwordError('1234567890'), '');
  assert.equal(I.passwordError('a'.repeat(72)), '');
  assert.match(I.passwordError('a'.repeat(73)), /trop long/);
  assert.match(I.passwordError('é'.repeat(37)), /trop long/); // 74 octets
  assert.equal(I.passwordError('é'.repeat(36)), '');
  assert.equal(I.byteLength('é'), 2); assert.equal(I.byteLength('€'), 3); assert.equal(I.byteLength('😀'), 4);
});

test('création : champs requis, e-mail, zone et superviseur facultatifs ; le rôle n’est JAMAIS envoyé', () => {
  const base = { first: ' Awa ', last: 'Diop', email: ' Awa@Exemple.Invalide ', zone: '', supervisor_id: '', password: 'Provisoire-2026' };
  const v = I.validateCreate(base);
  assert.deepEqual(v.errors, {});
  assert.deepEqual(v.payload, { email: 'Awa@Exemple.Invalide', full_name: 'Awa Diop', password: 'Provisoire-2026' });
  assert.ok(!('role' in v.payload) && !('status' in v.payload));
  const full = I.validateCreate({ ...base, zone: ' Zone A ', supervisor_id: SUP });
  assert.deepEqual(full.payload, { email: 'Awa@Exemple.Invalide', full_name: 'Awa Diop', password: 'Provisoire-2026', zone: 'Zone A', supervisor_id: SUP });
  const bad = I.validateCreate({ first: '', last: ' ', email: 'x', zone: 'z'.repeat(121), supervisor_id: 'pas-un-uuid', password: 'court' });
  assert.deepEqual(Object.keys(bad.errors).sort(), ['email', 'first', 'last', 'password', 'supervisor_id', 'zone']);
  assert.equal(bad.payload, null);
  assert.match(I.validateCreate({ ...base, email: '' }).errors.email, /Saisissez/);
});

test('fiche : quatre champs modifiables seulement, vides = retirés, jamais de rôle ni de statut ; seuls les changements sont envoyés', () => {
  const p = I.validateProfile({ first: 'Awa', last: 'Diop', email: 'a@b.cd', zone: '  ', supervisor_id: '' });
  assert.deepEqual(p.payload, { full_name: 'Awa Diop', email: 'a@b.cd', zone: null, supervisor_id: null });
  assert.ok(!('role' in p.payload) && !('status' in p.payload));
  const cur = { full_name: 'Awa Diop', email: 'a@b.cd', zone: null, supervisor_id: null };
  assert.equal(I.diffProfile(p.payload, cur), null);
  assert.deepEqual(I.diffProfile({ ...p.payload, zone: 'Z' }, cur), { zone: 'Z' });
  assert.deepEqual(I.diffProfile({ ...p.payload, supervisor_id: SUP }, cur), { supervisor_id: SUP });
  assert.deepEqual(I.diffProfile({ ...p.payload, supervisor_id: null }, { ...cur, supervisor_id: SUP }), { supervisor_id: null });
  assert.equal(I.diffProfile({ ...p.payload, email: 'A@B.CD' }, cur), null, 'l’e-mail se compare sans la casse');
  assert.deepEqual(Object.keys(I.validateProfile({ first: '', last: '', email: 'x', zone: '', supervisor_id: 'x' }).errors).sort(), ['email', 'first', 'last', 'supervisor_id']);
});

test('superviseurs proposés : rôle supervisor ET statut actif uniquement', () => {
  assert.deepEqual(I.activeSupervisors(sups).map((s) => s.full_name), ['Sup Actif']);
  assert.deepEqual(I.activeSupervisors(null), []);
});

test('messages d’erreur : e-mail déjà utilisé, superviseur, mot de passe, droits, réseau, serveur', () => {
  assert.deepEqual(I.saveError({ status: 409 }, 'create').field, 'email');
  assert.equal(I.saveError({ status: 400, message: 'supervisor_id must reference an active supervisor' }, 'create').field, 'supervisor_id');
  assert.equal(I.saveError({ status: 400, message: 'Password must be at least 10 characters long' }, 'create').field, 'password');
  assert.match(I.saveError({ status: 0 }, 'create').message, /peut-être déjà été créé/);
  assert.doesNotMatch(I.saveError({ status: 0 }, 'update').message, /créé/);
  assert.match(I.saveError({ status: 403 }, 'create').message, /administrateur/);
  assert.match(I.saveError({ status: 401 }, 'create').message, /session a expiré/);
  assert.match(I.saveError({ status: 500 }, 'create').message, /n’a pas été créé/);
  assert.match(I.saveError({ status: 500 }, 'update').message, /pas été enregistrées/);
  assert.match(I.statusError({ status: 409, code: 'ACCOUNT_DISABLED' }), /désactivé/);
  assert.match(I.statusError({ status: 409, code: 'STATUS_CONFLICT' }), /vient de changer/);
  assert.match(I.resetError({ status: 400 }), /10 caractères/);
  assert.match(I.resetError({ status: 500 }), /pas été réinitialisé/);
  assert.equal(I.loadError({ status: 404 }).kind, 'notfound');
  assert.equal(I.loadError({ status: 500 }).kind, 'error');
  assert.equal(I.isUuid(ID), true); assert.equal(I.isUuid("x'><img>"), false);
});

// ------------------------------------------------------------------ structure statique
test('pages : accès réservé à l’administrateur, garde, navigation, aucune donnée de la maquette', () => {
  for (const f of ['comptes.html', 'nouvel-enqueteur.html', 'profil-enqueteur.html']) {
    const h = read(f);
    assert.ok(h.includes('data-roles="survey_admin"'), `${f} : réservée à survey_admin`);
    assert.ok(h.indexOf('js/guard.js') > h.indexOf('js/session.js'), `${f} : garde après la session`);
    assert.match(h, /logo-officiel-sengp\.webp/);
    assert.match(h, /<a class="nav-item is-active" href="comptes\.html" aria-current="page">[\s\S]*?<span>Enquêteurs<\/span>/);
    assert.match(h, /<li><a class="nav-item" href="superviseurs\.html">[\s\S]*?<span>Superviseurs<\/span><\/a><\/li>/); // phase 3.6 : « Superviseurs » est un vrai lien
    assert.ok(!/MAQUETTE|DONNÉES ILLUSTRATIVES/i.test(h), `${f} : pas de bandeau de maquette`);
    for (const m of h.matchAll(/src="(js\/[\w-]+\.js)"/g)) assert.ok(fs.existsSync(path.join(src, m[1])), `${f} : ${m[1]}`);
  }
  const mock = [/Aminata Ndiaye/, /Mamadou Fall/, /Fatou Sarr/, /Ibrahima Diallo/, /A[ïi]ssatou Ba\b/, /Ousmane Diop/, /@example\.test/, /Dakar A[ée]roport/, /Saint-Louis/, /Ziguinchor/, /Mamadou Sarr/, /Admin Enquête/];
  for (const f of ['comptes.html', 'nouvel-enqueteur.html', 'profil-enqueteur.html', 'js/enqueteurs.js', 'js/nouvel-enqueteur.js', 'js/profil-enqueteur.js', 'js/investigators.js']) {
    for (const p of mock) assert.ok(!p.test(read(f)), `${f} : ${p}`);
  }
  const list = read('comptes.html');
  for (const id of ['card-total', 'card-active', 'card-suspended', 'card-disabled']) assert.match(list, new RegExp(`id="${id}" class="kpi-val">—<`), id);
  assert.match(list, /href="nouvel-enqueteur\.html"/);
  assert.match(list, /id="confirm"[^>]*role="alertdialog"[^>]*hidden/);
});

test('création : le rôle n’est pas un champ du formulaire ; fiche : le rôle est affiché mais non modifiable', () => {
  const c = read('nouvel-enqueteur.html');
  assert.ok(!/name="role"|id="f-role"|<select[^>]*role/i.test(c));
  assert.match(c, /Le compte sera créé avec le rôle Enquêteur/);
  assert.match(c, /type="password"/);
  assert.match(c, /id="f-password-toggle"[^>]*aria-pressed="false"/);
  const p = read('profil-enqueteur.html');
  assert.match(p, /Rôle : Enquêteur/);
  assert.ok(!/id="f-role"|name="role"/.test(p));
  for (const f of ['js/nouvel-enqueteur.js', 'js/profil-enqueteur.js', 'js/investigators.js']) {
    assert.ok(!/\brole\s*:/.test(read(f).replace(/\/\*[\s\S]*?\*\//g, '')), `${f} : aucun envoi de rôle`);
  }
  assert.ok(!/innerHTML|insertAdjacentHTML|document\.write|outerHTML/.test(['js/enqueteurs.js', 'js/nouvel-enqueteur.js', 'js/profil-enqueteur.js'].map(read).join('')));
});

test('API de l’application : routes enquêteurs, réinitialisation par la route existante', () => {
  const api = read('js/api.js');
  assert.match(api, /request\('GET', '\/investigators'/);
  assert.match(api, /request\('POST', '\/investigators', payload\)/);
  assert.match(api, /request\('PATCH', '\/investigators\/' \+ encodeURIComponent\(id\), payload\)/);
  assert.match(api, /'\/investigators\/' \+ encodeURIComponent\(id\) \+ '\/status', \{ status: status \}/);
  assert.match(api, /'\/accounts\/' \+ encodeURIComponent\(id\) \+ '\/reset-password', \{ password: password \}/);
  assert.ok(!/DELETE/.test(api), 'aucune suppression de compte');
  const sw = read('sw.js');
  for (const f of ['nouvel-enqueteur.html', 'profil-enqueteur.html', 'js/investigators.js', 'js/enqueteurs.js', 'js/nouvel-enqueteur.js', 'js/profil-enqueteur.js']) assert.ok(sw.includes(`'${f}'`), f);
});

test('supervision.html (page du superviseur) garde son script de liste d’équipe', () => {
  assert.match(read('supervision.html'), /js\/comptes\.js/);
  assert.ok(fs.existsSync(path.join(src, 'js', 'comptes.js')));
});

// ------------------------------------------------------------------ page : liste
const listBoot = (api) => boot({ src, htmlFile: 'comptes.html', scriptFile: 'enqueteurs.js', api, libs: { SurveyInvestigators: I } });
const rowsOf = (nodes) => nodes.rows.children;

test('liste : chargement, lignes issues de l’API (liens vers la fiche), indicateurs serveur, zones, pagination', async () => {
  let resolve; const pending = new Promise((r) => { resolve = r; });
  const { nodes } = listBoot({ investigators: () => pending });
  assert.match(nodes.state.textContent, /Chargement/); assert.equal(nodes.contenu.attrs['aria-busy'], 'true');
  const items = [acc(), acc({ id: SUP, full_name: 'Mamadou Fall', email: 'mfall@exemple.invalide', status: 'suspended', zone: null })];
  resolve({ ok: true, status: 200, data: listData(items, { total: 28, summary: summary({ total: 28 }) }) }); await settle();
  assert.equal(rowsOf(nodes).length, 2);
  const r0 = rowsOf(nodes)[0];
  assert.match(r0.textContent, /Awa Diop/); assert.match(r0.textContent, /Zone A/); assert.match(r0.textContent, /awa\.diop@exemple\.invalide/); assert.match(r0.textContent, /Actif/);
  assert.equal(r0.find('inv-name')[0].href, `profil-enqueteur.html?id=${ID}`);
  assert.match(rowsOf(nodes)[1].textContent, /Suspendu/); assert.match(rowsOf(nodes)[1].textContent, /—/);
  assert.equal(nodes['card-total'].textContent, '28'); assert.equal(nodes['card-active'].textContent, '24');
  assert.equal(nodes['card-suspended'].textContent, '2'); assert.equal(nodes['card-disabled'].textContent, '2');
  assert.deepEqual(nodes.zone.children.map((o) => o.value), ['', 'Zone A', 'Zone B']);
  assert.equal(nodes.pager.hidden, false); assert.match(nodes.range.textContent, /1–2 sur 28 enquêteurs/);
  assert.deepEqual(nodes.pages.children.map((b) => b.textContent), ['1', '2', '3']);
  assert.equal(nodes.prev.disabled, true); assert.equal(nodes.next.disabled, false);
  assert.equal(nodes.contenu.attrs['aria-busy'], 'false');
});

test('liste : recherche (debounce), filtres statut et zone, pagination → paramètres envoyés à l’API', async () => {
  const calls = [];
  const { nodes } = listBoot({ investigators: (p) => { calls.push(p); return ok(listData([acc()], { total: 45 })); } });
  await settle();
  assert.deepEqual(calls[0], { limit: 10, offset: 0 });
  nodes.q.value = 'awa'; nodes.q.fire('input'); nodes.q.value = 'awa d'; nodes.q.fire('input');
  await wait(380); await settle();
  assert.equal(calls.length, 2); assert.deepEqual(calls[1], { limit: 10, offset: 0, q: 'awa d' });
  nodes.status.value = 'suspended'; nodes.status.fire('change'); await settle();
  assert.deepEqual(calls[2], { limit: 10, offset: 0, q: 'awa d', status: 'suspended' });
  nodes.zone.value = 'Zone B'; nodes.zone.fire('change'); await settle();
  assert.deepEqual(calls[3], { limit: 10, offset: 0, q: 'awa d', status: 'suspended', zone: 'Zone B' });
  nodes.next.fire('click'); await settle();
  assert.equal(calls[4].offset, 10);
  nodes.pages.children[3].fire('click'); await settle();
  assert.equal(calls[5].offset, 30);
  nodes.prev.fire('click'); await settle();
  assert.equal(calls[6].offset, 20);
});

test('liste : vide, sans résultat après filtre (réinitialisation), erreur avec nouvel essai', async () => {
  const empty = listBoot({ investigators: () => ok(listData([], { total: 0, summary: summary({ total: 0, active: 0, suspended: 0, disabled: 0 }), zones: [] })) }); await settle();
  assert.match(empty.nodes.state.textContent, /Aucun enquêteur pour l’instant/); assert.equal(empty.nodes.pager.hidden, true);
  assert.equal(empty.nodes['card-total'].textContent, '0');
  let n = 0;
  const filtered = listBoot({ investigators: (p) => { n += 1; return ok(listData(p.q ? [] : [acc()], { total: p.q ? 0 : 1 })); } }); await settle();
  filtered.nodes.q.value = 'zzz'; filtered.nodes.q.fire('input'); await wait(380); await settle();
  assert.match(filtered.nodes.state.textContent, /Aucun enquêteur ne correspond/);
  const reset = filtered.nodes.state.children.find((c) => /Réinitialiser/.test(c.textContent));
  assert.ok(reset); reset.fire('click'); await settle();
  assert.equal(filtered.nodes.q.value, ''); assert.equal(rowsOf(filtered.nodes).length, 1);
  let k = 0;
  const err = listBoot({ investigators: () => (++k === 1 ? fail(500) : ok(listData([acc()]))) }); await settle();
  assert.equal(err.nodes.banner.hidden, false); assert.match(err.nodes['banner-text'].textContent, /Impossible de charger/);
  assert.equal(err.nodes['card-total'].textContent, '—'); assert.equal(rowsOf(err.nodes).length, 0);
  err.nodes.retry.fire('click'); await settle();
  assert.equal(err.nodes.banner.hidden, true); assert.equal(rowsOf(err.nodes).length, 1);
  const net = listBoot({ investigators: () => fail(0, undefined, { message: 'Réseau indisponible. Vérifiez votre connexion.' }) }); await settle();
  assert.match(net.nodes['banner-text'].textContent, /Réseau indisponible/);
  const denied = listBoot({ investigators: () => fail(403) }); await settle();
  assert.match(denied.nodes['banner-text'].textContent, /Accès refusé/);
});

test('liste : une valeur dynamique n’est jamais interprétée comme du HTML', async () => {
  const evil = '<img src=x onerror=alert(1)>';
  const { nodes } = listBoot({ investigators: () => ok(listData([acc({ full_name: evil, email: evil, zone: evil })])) }); await settle();
  assert.equal(rowsOf(nodes)[0].find('inv-name')[0].textContent, evil);
  assert.ok(rowsOf(nodes)[0].textContent.includes(evil));
});

const menuOf = (row) => row.find('row-menu')[0];
const itemsOf = (row) => menuOf(row).children.map((li) => li.firstChild);

test('liste : menu d’actions (voir, suspendre/réactiver, mot de passe) ; compte désactivé sans suspension ni réactivation', async () => {
  const { nodes } = listBoot({ investigators: () => ok(listData([acc(), acc({ id: SUP, status: 'suspended' }), acc({ id: '44444444-4444-4444-8444-444444444444', status: 'disabled' })])) }); await settle();
  const labels = (i) => itemsOf(rowsOf(nodes)[i]).map((x) => x.textContent);
  assert.deepEqual(labels(0), ['Voir la fiche', 'Suspendre le compte', 'Réinitialiser le mot de passe']);
  assert.deepEqual(labels(1), ['Voir la fiche', 'Réactiver le compte', 'Réinitialiser le mot de passe']);
  assert.deepEqual(labels(2), ['Voir la fiche', 'Réinitialiser le mot de passe']);
  assert.equal(itemsOf(rowsOf(nodes)[0])[2].href, `profil-enqueteur.html?id=${ID}#mot-de-passe`);
  const btn = rowsOf(nodes)[0].find('more')[0];
  assert.equal(menuOf(rowsOf(nodes)[0]).hidden, true);
  btn.fire('click'); assert.equal(menuOf(rowsOf(nodes)[0]).hidden, false); assert.equal(btn.attrs['aria-expanded'], 'true');
  btn.fire('click'); assert.equal(menuOf(rowsOf(nodes)[0]).hidden, true);
});

test('liste : suspension avec confirmation (annulation sans appel, double clic = un seul appel, message, rechargement)', async () => {
  const calls = []; let loads = 0; let release;
  const api = {
    investigators: () => { loads += 1; return ok(listData([acc()])); },
    setInvestigatorStatus: (id, to) => { calls.push([id, to]); return new Promise((r) => { release = r; }); },
  };
  const { nodes } = listBoot(api); await settle();
  const open = () => { const b = rowsOf(nodes)[0].find('more')[0]; b.fire('click'); itemsOf(rowsOf(nodes)[0])[1].fire('click'); };
  open();
  assert.equal(nodes.confirm.hidden, false);
  assert.match(nodes['confirm-title'].textContent, /Suspendre le compte de Awa Diop/);
  nodes['confirm-cancel'].fire('click'); assert.equal(nodes.confirm.hidden, true); assert.equal(calls.length, 0);
  open();
  nodes['confirm-ok'].fire('click'); nodes['confirm-ok'].fire('click'); nodes['confirm-ok'].fire('click');
  assert.equal(calls.length, 1); assert.deepEqual(calls[0], [ID, 'suspended']); assert.equal(nodes['confirm-ok'].disabled, true);
  release({ ok: true, status: 200, data: acc({ status: 'suspended' }) }); await settle();
  assert.equal(nodes.confirm.hidden, true); assert.match(nodes.notice.textContent, /est suspendu/); assert.equal(nodes.notice.hidden, false);
  assert.equal(loads, 2, 'la liste est rechargée depuis le serveur');
});

test('liste : échec d’un changement de statut → message précis, liste rechargée', async () => {
  let loads = 0;
  const { nodes } = listBoot({ investigators: () => { loads += 1; return ok(listData([acc({ status: 'suspended' })])); }, setInvestigatorStatus: () => fail(409, 'ACCOUNT_DISABLED') }); await settle();
  rowsOf(nodes)[0].find('more')[0].fire('click'); itemsOf(rowsOf(nodes)[0])[1].fire('click');
  assert.match(nodes['confirm-title'].textContent, /Réactiver/);
  nodes['confirm-ok'].fire('click'); await settle();
  assert.equal(nodes.banner.hidden, false); assert.match(nodes['banner-text'].textContent, /désactivé/); assert.equal(loads, 2);
});

// ------------------------------------------------------------------ page : création
const createBoot = (api) => boot({ src, htmlFile: 'nouvel-enqueteur.html', scriptFile: 'nouvel-enqueteur.js', api, libs: { SurveyInvestigators: I } });
const fillCreate = (nodes, o = {}) => {
  const v = { first: 'Awa', last: 'Diop', email: 'awa@exemple.invalide', zone: 'Zone A', password: 'Provisoire-2026', ...o };
  nodes['f-first'].value = v.first; nodes['f-last'].value = v.last; nodes['f-email'].value = v.email; nodes['f-zone'].value = v.zone;
  nodes['f-password'].value = v.password; if (v.sup !== undefined) nodes['f-supervisor'].value = v.sup;
};

test('création : superviseurs actifs seulement, zones proposées, aucun rôle dans le formulaire', async () => {
  const { nodes } = createBoot({ accounts: () => ok(sups), investigators: () => ok(listData([], { zones: ['Zone A', 'Zone B'] })) }); await settle();
  assert.deepEqual(nodes['f-supervisor'].children.map((o) => o.textContent), ['Aucun superviseur', 'Sup Actif — Actif']);
  assert.equal(nodes['f-supervisor'].disabled, false);
  assert.deepEqual(nodes.zones.children.map((o) => o.value), ['Zone A', 'Zone B']);
});

test('création : validation (messages par champ, focus sur le premier champ en erreur, aucun appel)', async () => {
  let calls = 0;
  const { nodes } = createBoot({ accounts: () => ok(sups), investigators: () => ok(listData([])), createInvestigator: () => { calls += 1; return ok(acc()); } }); await settle();
  nodes.form.fire('submit');
  assert.equal(calls, 0);
  for (const f of ['first', 'last', 'email', 'password']) assert.equal(nodes[`err-${f}`].hidden, false, f);
  assert.equal(nodes['err-zone'].hidden, true); assert.equal(nodes['err-supervisor_id'].hidden, true);
  assert.ok(nodes['f-first'].focused > 0); assert.equal(nodes['f-first'].attrs['aria-invalid'], 'true');
  nodes['f-first'].fire('input'); assert.equal(nodes['err-first'].hidden, true);
  fillCreate(nodes, { password: 'court' }); nodes.form.fire('submit');
  assert.match(nodes['err-password'].textContent, /au moins 10/); assert.equal(calls, 0);
});

test('création : envoi sans rôle, mot de passe effacé après succès, confirmation, lien vers la fiche, aucun faux envoi de message', async () => {
  const sent = [];
  const { nodes } = createBoot({ accounts: () => ok(sups), investigators: () => ok(listData([])), createInvestigator: (p) => { sent.push(p); return ok(acc({ id: ID, full_name: 'Awa Diop', email: 'awa@exemple.invalide' })); } }); await settle();
  fillCreate(nodes, { sup: SUP }); nodes.form.fire('submit'); await settle();
  assert.deepEqual(sent, [{ email: 'awa@exemple.invalide', full_name: 'Awa Diop', password: 'Provisoire-2026', zone: 'Zone A', supervisor_id: SUP }]);
  assert.ok(!('role' in sent[0]));
  assert.equal(nodes['f-password'].value, '', 'le mot de passe ne reste pas dans la page');
  assert.equal(nodes.form.hidden, true); assert.equal(nodes.done.hidden, false);
  assert.match(nodes['done-text'].textContent, /Awa Diop/); assert.doesNotMatch(nodes['done-text'].textContent, /Provisoire-2026/);
  assert.equal(nodes['open-profile'].href, `profil-enqueteur.html?id=${ID}`);
  assert.match(read('nouvel-enqueteur.html'), /Aucun e-mail ni SMS n’a été envoyé/);
  nodes.another.fire('click');
  assert.equal(nodes.form.hidden, false); assert.equal(nodes.done.hidden, true); assert.equal(nodes['f-password'].type, 'password');
});

test('création : superviseur et zone facultatifs absents du payload ; double soumission = un seul appel', async () => {
  const sent = []; let release;
  const { nodes } = createBoot({ accounts: () => ok(sups), investigators: () => ok(listData([])), createInvestigator: (p) => { sent.push(p); return new Promise((r) => { release = r; }); } }); await settle();
  fillCreate(nodes, { zone: '', sup: '' });
  nodes.form.fire('submit'); nodes.form.fire('submit'); nodes.form.fire('submit');
  assert.equal(sent.length, 1); assert.deepEqual(sent[0], { email: 'awa@exemple.invalide', full_name: 'Awa Diop', password: 'Provisoire-2026' });
  assert.equal(nodes.save.disabled, true); assert.equal(nodes['save-label'].textContent, 'Création en cours…');
  release({ ok: true, status: 201, data: acc() }); await settle();
  assert.equal(nodes.save.disabled, false);
});

test('création : e-mail déjà utilisé (409) sous le champ ; erreur serveur et réseau en bandeau ; le formulaire reste rempli', async () => {
  const answers = [fail(409), fail(500), fail(0)];
  const { nodes } = createBoot({ accounts: () => ok(sups), investigators: () => ok(listData([])), createInvestigator: () => answers.shift() }); await settle();
  fillCreate(nodes); nodes.form.fire('submit'); await settle();
  assert.match(nodes['err-email'].textContent, /déjà utilisée/); assert.ok(nodes['f-email'].focused > 0);
  nodes.form.fire('submit'); await settle();
  assert.equal(nodes['form-error'].hidden, false); assert.match(nodes['form-error-text'].textContent, /n’a pas été créé/);
  nodes.form.fire('submit'); await settle();
  assert.match(nodes['form-error-text'].textContent, /Réseau indisponible[\s\S]*peut-être déjà été créé/);
  assert.equal(nodes['f-password'].value, 'Provisoire-2026'); assert.equal(nodes.form.hidden, false);
});

test('création : liste des superviseurs indisponible → création possible sans superviseur, nouvel essai proposé', async () => {
  let n = 0;
  const { nodes } = createBoot({ accounts: () => (++n === 1 ? fail(500) : ok(sups)), investigators: () => ok(listData([])) }); await settle();
  assert.equal(nodes['sup-retry'].hidden, false); assert.equal(nodes['f-supervisor'].disabled, true);
  assert.match(nodes['sup-help'].textContent, /facultatif/);
  nodes['sup-retry'].fire('click'); await settle();
  assert.equal(nodes['sup-retry'].hidden, true); assert.equal(nodes['f-supervisor'].disabled, false);
});

test('création : afficher / masquer le mot de passe', async () => {
  const { nodes } = createBoot({ accounts: () => ok(sups), investigators: () => ok(listData([])) }); await settle();
  assert.equal(nodes['f-password'].type, 'password');
  nodes['f-password-toggle'].fire('click');
  assert.equal(nodes['f-password'].type, 'text'); assert.equal(nodes['f-password-toggle'].attrs['aria-pressed'], 'true');
  nodes['f-password-toggle'].fire('click');
  assert.equal(nodes['f-password'].type, 'password'); assert.equal(nodes['f-password-toggle'].attrs['aria-pressed'], 'false');
});

// ------------------------------------------------------------------ page : fiche
const profileBoot = (api, o = {}) => boot({ src, htmlFile: 'profil-enqueteur.html', scriptFile: 'profil-enqueteur.js', api, libs: { SurveyInvestigators: I }, search: o.search === undefined ? `?id=${ID}` : o.search, hash: o.hash || '' });
const baseApi = (detail, extra = {}) => ({ investigator: () => ok(detail), accounts: () => ok(sups), investigators: () => ok(listData([])), ...extra });

test('fiche : chargement puis affichage des données réelles (prénom/nom, e-mail, zone, superviseur, statut, rôle non modifiable)', async () => {
  let resolve; const pending = new Promise((r) => { resolve = r; });
  const { nodes, doc } = profileBoot({ ...baseApi(null), investigator: () => pending });
  assert.equal(nodes['load-state'].hidden, false); assert.equal(nodes.detail.hidden, true);
  resolve({ ok: true, status: 200, data: acc({ full_name: 'Marie Claire Ndiaye', supervisor_id: SUP, supervisor: { id: SUP, full_name: 'Sup Actif', status: 'active' } }) }); await settle();
  assert.equal(nodes.detail.hidden, false); assert.equal(nodes['load-state'].hidden, true);
  assert.equal(nodes['p-name'].textContent, 'Marie Claire Ndiaye'); assert.equal(nodes['p-email'].textContent, 'awa.diop@exemple.invalide');
  assert.equal(nodes['f-first'].value, 'Marie'); assert.equal(nodes['f-last'].value, 'Claire Ndiaye');
  assert.equal(nodes['f-email'].value, 'awa.diop@exemple.invalide'); assert.equal(nodes['f-zone'].value, 'Zone A');
  assert.equal(nodes['f-supervisor'].value, SUP);
  assert.deepEqual(nodes['f-supervisor'].children.map((o) => o.textContent), ['Aucun superviseur', 'Sup Actif — Actif']);
  assert.match(nodes['p-status'].textContent, /Actif/); assert.match(nodes['s-text'].textContent, /peut se connecter/);
  assert.equal(nodes['s-toggle'].hidden, false); assert.equal(nodes['s-toggle-label'].textContent, 'Suspendre le compte');
  assert.match(doc.title, /Marie Claire Ndiaye/);
});

test('fiche : superviseur actuel devenu inactif → visible mais jamais proposé aux autres ; introuvable, identifiant invalide, erreur', async () => {
  const inactive = acc({ supervisor_id: '11111111-1111-4111-8111-111111111111', supervisor: { id: '11111111-1111-4111-8111-111111111111', full_name: 'Sup Suspendu', status: 'suspended' } });
  const a = profileBoot(baseApi(inactive)); await settle();
  assert.deepEqual(a.nodes['f-supervisor'].children.map((o) => o.textContent), ['Aucun superviseur', 'Sup Actif — Actif', 'Sup Suspendu — Suspendu (rattachement actuel)']);
  assert.equal(a.nodes['f-supervisor'].value, '11111111-1111-4111-8111-111111111111');
  let calls = 0;
  const nf = profileBoot({ ...baseApi(null), investigator: () => { calls += 1; return fail(404); } }); await settle();
  assert.equal(nf.nodes['load-error'].hidden, false); assert.match(nf.nodes['load-error-text'].textContent, /introuvable/); assert.equal(nf.nodes.retry.hidden, true); assert.equal(nf.nodes.detail.hidden, true);
  const bad = profileBoot({ ...baseApi(null), investigator: () => { calls += 1; return ok(acc()); } }, { search: "?id=x'><script>" }); await settle();
  assert.equal(calls, 1, 'aucun appel pour un identifiant invalide'); assert.equal(bad.nodes['load-error'].hidden, false);
  let n = 0;
  const e = profileBoot({ ...baseApi(null), investigator: () => (++n === 1 ? fail(500) : ok(acc())) }); await settle();
  assert.equal(e.nodes.retry.hidden, false); e.nodes.retry.fire('click'); await settle();
  assert.equal(e.nodes.detail.hidden, false);
});

test('fiche : enregistrement des modifications (seuls les champs changés, jamais le rôle), mise à jour de la page, aucune modification = aucun appel', async () => {
  const sent = [];
  const api = baseApi(acc(), { updateInvestigator: (id, p) => { sent.push([id, p]); return ok(acc({ full_name: 'Awa Sall', zone: 'Zone B', email: 'awa.sall@exemple.invalide', supervisor_id: SUP, supervisor: { id: SUP, full_name: 'Sup Actif', status: 'active' } })); } });
  const { nodes } = profileBoot(api); await settle();
  nodes.form.fire('submit');
  assert.equal(sent.length, 0); assert.match(nodes.notice.textContent, /Aucune modification/);
  nodes['f-last'].value = 'Sall'; nodes['f-email'].value = 'awa.sall@exemple.invalide'; nodes['f-zone'].value = 'Zone B'; nodes['f-supervisor'].value = SUP;
  nodes.form.fire('submit'); await settle();
  assert.deepEqual(sent, [[ID, { full_name: 'Awa Sall', email: 'awa.sall@exemple.invalide', zone: 'Zone B', supervisor_id: SUP }]]);
  assert.ok(!('role' in sent[0][1]) && !('status' in sent[0][1]));
  assert.match(nodes.notice.textContent, /Modifications enregistrées/);
  assert.equal(nodes['p-name'].textContent, 'Awa Sall'); assert.equal(nodes['f-supervisor'].value, SUP);
});

test('fiche : détacher le superviseur et vider la zone envoie null ; validation côté page ; erreurs serveur (e-mail pris, superviseur refusé)', async () => {
  const sent = [];
  const answers = [fail(409), fail(400, undefined, { message: 'supervisor_id must reference an active supervisor' }), ok(acc({ supervisor_id: null, zone: null }))];
  const api = baseApi(acc({ supervisor_id: SUP, supervisor: { id: SUP, full_name: 'Sup Actif', status: 'active' } }), { updateInvestigator: (id, p) => { sent.push(p); return answers.shift(); } });
  const { nodes } = profileBoot(api); await settle();
  nodes['f-first'].value = ''; nodes.form.fire('submit');
  assert.equal(sent.length, 0); assert.equal(nodes['err-first'].hidden, false);
  nodes['f-first'].value = 'Awa'; nodes['f-email'].value = 'pris@exemple.invalide'; nodes.form.fire('submit'); await settle();
  assert.match(nodes['err-email'].textContent, /déjà utilisée/);
  nodes['f-email'].value = 'awa.diop@exemple.invalide'; nodes['f-supervisor'].value = ''; nodes.form.fire('submit'); await settle();
  assert.match(nodes['err-supervisor_id'].textContent, /superviseur actif/);
  nodes['f-zone'].value = ''; nodes.form.fire('submit'); await settle();
  assert.deepEqual(sent[2], { zone: null, supervisor_id: null });
});

test('fiche : « Annuler » rétablit les valeurs chargées ; double soumission = un seul appel', async () => {
  let calls = 0; let release;
  const { nodes } = profileBoot(baseApi(acc(), { updateInvestigator: () => { calls += 1; return new Promise((r) => { release = r; }); } })); await settle();
  nodes['f-first'].value = 'Autre'; nodes.cancel.fire('click');
  assert.equal(nodes['f-first'].value, 'Awa');
  nodes['f-zone'].value = 'Z'; nodes.form.fire('submit'); nodes.form.fire('submit');
  assert.equal(calls, 1); assert.equal(nodes.save.disabled, true);
  release({ ok: true, status: 200, data: acc({ zone: 'Z' }) }); await settle();
  assert.equal(nodes.save.disabled, false);
});

test('fiche : suspension puis réactivation avec confirmation ; compte désactivé : aucun bouton', async () => {
  const calls = [];
  let status = 'active';
  const api = baseApi(null, {
    investigator: () => ok(acc({ status })),
    setInvestigatorStatus: (id, to) => { calls.push([id, to]); status = to; return ok(acc({ status: to })); },
  });
  const { nodes } = profileBoot(api); await settle();
  nodes['s-toggle'].fire('click');
  assert.equal(nodes['s-confirm'].hidden, false); assert.match(nodes['s-confirm-title'].textContent, /Suspendre le compte de Awa Diop/);
  nodes['s-confirm-cancel'].fire('click'); assert.equal(nodes['s-confirm'].hidden, true); assert.equal(calls.length, 0);
  nodes['s-toggle'].fire('click'); nodes['s-confirm-ok'].fire('click'); nodes['s-confirm-ok'].fire('click'); await settle();
  assert.deepEqual(calls, [[ID, 'suspended']]);
  assert.match(nodes['p-status'].textContent, /Suspendu/); assert.equal(nodes['s-toggle-label'].textContent, 'Réactiver le compte');
  assert.match(nodes.notice.textContent, /suspendu/);
  nodes['s-toggle'].fire('click'); assert.match(nodes['s-confirm-title'].textContent, /Réactiver/);
  nodes['s-confirm-ok'].fire('click'); await settle();
  assert.deepEqual(calls[1], [ID, 'active']); assert.match(nodes['p-status'].textContent, /Actif/);
  const off = profileBoot(baseApi(acc({ status: 'disabled' }))); await settle();
  assert.equal(off.nodes['s-toggle'].hidden, true); assert.match(off.nodes['s-text'].textContent, /désactivé/);
  assert.match(off.nodes['p-status'].textContent, /Désactivé/);
});

test('fiche : refus du changement de statut (409) → message, état réel rechargé', async () => {
  let loads = 0;
  const api = baseApi(null, { investigator: () => { loads += 1; return ok(acc({ status: loads === 1 ? 'active' : 'disabled' })); }, setInvestigatorStatus: () => fail(409, 'ACCOUNT_DISABLED') });
  const { nodes } = profileBoot(api); await settle();
  nodes['s-toggle'].fire('click'); nodes['s-confirm-ok'].fire('click'); await settle(10);
  assert.equal(loads, 2); assert.equal(nodes['s-toggle'].hidden, true);
});

test('fiche : réinitialisation du mot de passe (validation, un seul appel, mot de passe effacé et jamais affiché, aucun faux envoi)', async () => {
  const calls = []; let release;
  const api = baseApi(acc(), { resetPassword: (id, pw) => { calls.push([id, pw]); return new Promise((r) => { release = r; }); } });
  const { nodes } = profileBoot(api); await settle();
  assert.equal(nodes['r-form'].hidden, true);
  nodes['r-open'].fire('click'); assert.equal(nodes['r-form'].hidden, false); assert.ok(nodes['r-password'].focused > 0);
  nodes['r-password'].value = 'court'; nodes['r-form'].fire('submit');
  assert.equal(calls.length, 0); assert.equal(nodes['r-error'].hidden, false); assert.match(nodes['r-error'].textContent, /au moins 10/);
  nodes['r-password'].value = 'Nouveau-Provisoire-1'; nodes['r-form'].fire('submit'); nodes['r-form'].fire('submit');
  assert.deepEqual(calls, [[ID, 'Nouveau-Provisoire-1']]); assert.equal(nodes['r-save'].disabled, true);
  release({ ok: true, status: 200, data: undefined }); await settle();
  assert.equal(nodes['r-password'].value, ''); assert.equal(nodes['r-form'].hidden, true);
  assert.equal(nodes['r-done'].hidden, false);
  assert.match(nodes['r-done'].textContent, /Aucun message ne lui a été envoyé/); assert.doesNotMatch(nodes['r-done'].textContent, /Nouveau-Provisoire-1/);
  assert.doesNotMatch(nodes.notice.textContent, /Nouveau-Provisoire-1/);
});

test('fiche : échec de la réinitialisation → message, mot de passe conservé pour réessayer ; lien #mot-de-passe ouvre le formulaire ; Échap ferme', async () => {
  const { nodes } = profileBoot(baseApi(acc(), { resetPassword: () => fail(500) })); await settle();
  nodes['r-open'].fire('click'); nodes['r-password'].value = 'Nouveau-Provisoire-1'; nodes['r-form'].fire('submit'); await settle();
  assert.match(nodes['r-error'].textContent, /pas été réinitialisé/); assert.equal(nodes['r-form'].hidden, false); assert.equal(nodes['r-done'].hidden, true);
  nodes['r-toggle'].fire('click'); assert.equal(nodes['r-password'].type, 'text');
  nodes['r-form'].fire('keydown', { key: 'Escape' });
  assert.equal(nodes['r-form'].hidden, true); assert.equal(nodes['r-password'].value, ''); assert.equal(nodes['r-password'].type, 'password');
  const link = profileBoot(baseApi(acc()), { hash: '#mot-de-passe' }); await settle();
  assert.equal(link.nodes['r-form'].hidden, false);
});

test('fiche : une valeur dynamique n’est jamais interprétée comme du HTML', async () => {
  const evil = '<img src=x onerror=alert(1)>';
  const { nodes } = profileBoot(baseApi(acc({ full_name: evil, email: evil, zone: evil }))); await settle();
  assert.equal(nodes['p-name'].textContent, evil); assert.equal(nodes['p-email'].textContent, evil); assert.equal(nodes['f-zone'].value, evil);
});
