'use strict';
/* Gestion des superviseurs (phase 3.6) : fonctions pures, structure des trois pages, absence de données de la maquette, et exécution
 * réelle des scripts de page avec un DOM simulé (liste, création, fiche + équipe). Les tests d'API sont dans backend/tests-survey/integration. */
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
globalThis.SurveyInvestigators = I;
const S = require(path.join(src, 'js', 'supervisors.js'));

const ID = '3f2b8c1e-5d4a-4b6f-9a7e-1c2d3e4f5a6b';
const INV = '9a8b7c6d-1111-4222-8333-444455556666';
const team = (o = {}) => ({ total: 3, active: 1, suspended: 1, disabled: 1, ...o });
const sup = (o = {}) => ({ id: ID, email: 'sup.un@exemple.invalide', full_name: 'Sup Un', role: 'supervisor', status: 'active', zone: 'Zone A', supervisor_id: null, must_change_password: true, team: team(), ...o });
const member = (o = {}) => ({ id: INV, full_name: 'Enq Un', zone: 'Zone A', status: 'active', ...o });
const detail = (o = {}) => sup({ team: { ...team(), members: [member(), member({ id: '22222222-2222-4222-8222-222222222222', full_name: 'Enq Deux', zone: null, status: 'suspended' })], truncated: false }, ...o });
const summary = (o = {}) => ({ total: 8, active: 6, suspended: 1, disabled: 1, ...o });
const listData = (items, o = {}) => ({ items, total: items.length, limit: 10, offset: 0, summary: summary(), zones: ['Zone A', 'Zone B'], ...o });

// ------------------------------------------------------------------ fonctions pures
test('indicateurs et plage : superviseurs, agrégats serveur, rien sans eux', () => {
  assert.equal(S.cards(null), null);
  assert.deepEqual(S.cards(summary()).map((c) => [c.key, c.label, c.value]), [['total', 'Tous les superviseurs', 8], ['active', 'Actifs', 6], ['suspended', 'Suspendus', 1], ['disabled', 'Désactivés', 1]]);
  assert.equal(S.rangeLabel(0, 6, 8), '1–6 sur 8 superviseurs');
  assert.equal(S.rangeLabel(0, 1, 1), '1–1 sur 1 superviseur');
  assert.equal(S.rangeLabel(0, 0, 0), '0 résultat');
});

test('effectifs d’équipe : libellé et répartition par statut', () => {
  assert.equal(S.teamLabel({ total: 12 }), '12 enquêteurs');
  assert.equal(S.teamLabel({ total: 1 }), '1 enquêteur');
  assert.equal(S.teamLabel({ total: 0 }), 'Aucun enquêteur');
  assert.equal(S.teamLabel(null), 'Aucun enquêteur');
  assert.equal(S.teamBreakdown({ total: 3, active: 1, suspended: 1, disabled: 1 }), 'dont 1 actif, 1 suspendu, 1 désactivé');
  assert.equal(S.teamBreakdown({ total: 12, active: 10, suspended: 2, disabled: 0 }), 'dont 10 actifs, 2 suspendus');
  assert.equal(S.teamBreakdown({ total: 0, active: 0, suspended: 0, disabled: 0 }), '');
});

test('création : nom complet, e-mail, zone et mot de passe ; ni rôle ni rattachement dans la requête', () => {
  const v = S.validateCreate({ name: '  Sup   Un ', email: ' Sup@Exemple.Invalide ', zone: '', password: 'Provisoire-2026' });
  assert.deepEqual(v.errors, {});
  assert.deepEqual(v.payload, { email: 'Sup@Exemple.Invalide', full_name: 'Sup Un', password: 'Provisoire-2026' });
  for (const k of ['role', 'status', 'supervisor_id']) assert.ok(!(k in v.payload), k);
  assert.deepEqual(S.validateCreate({ name: 'Sup Un', email: 'a@b.cd', zone: ' Zone A ', password: 'Provisoire-2026' }).payload.zone, 'Zone A');
  const bad = S.validateCreate({ name: '', email: 'x', zone: 'z'.repeat(121), password: 'court' });
  assert.deepEqual(Object.keys(bad.errors).sort(), ['email', 'name', 'password', 'zone']);
  assert.equal(bad.payload, null);
  assert.match(S.validateCreate({ name: 'A', email: 'a@b.cd', password: 'Provisoire-2026' }).errors.name, /au moins 2/);
  assert.match(S.validateCreate({ name: 'Sup Un', email: '', password: 'Provisoire-2026' }).errors.email, /Saisissez/);
  assert.match(S.validateCreate({ name: 'Sup Un', email: 'a@b.cd', password: 'é'.repeat(37) }).errors.password, /trop long/);
});

test('fiche : trois champs modifiables, zone vide = retirée, jamais de rôle, de statut ni de rattachement ; seuls les changements partent', () => {
  const p = S.validateProfile({ name: 'Sup Un', email: 'a@b.cd', zone: '  ' });
  assert.deepEqual(p.payload, { full_name: 'Sup Un', email: 'a@b.cd', zone: null });
  for (const k of ['role', 'status', 'supervisor_id']) assert.ok(!(k in p.payload), k);
  const cur = { full_name: 'Sup Un', email: 'a@b.cd', zone: null };
  assert.equal(S.diffProfile(p.payload, cur), null);
  assert.deepEqual(S.diffProfile({ ...p.payload, zone: 'Z' }, cur), { zone: 'Z' });
  assert.deepEqual(S.diffProfile({ ...p.payload, zone: null }, { ...cur, zone: 'Z' }), { zone: null });
  assert.equal(S.diffProfile({ ...p.payload, email: 'A@B.CD' }, cur), null);
  assert.deepEqual(Object.keys(S.validateProfile({ name: '', email: 'x', zone: '' }).errors).sort(), ['email', 'name']);
});

test('messages d’erreur : e-mail déjà utilisé, mot de passe, droits, réseau, serveur, désactivé', () => {
  assert.equal(S.saveError({ status: 409 }, 'create').field, 'email');
  assert.equal(S.saveError({ status: 400, message: 'Password must be at least 10 characters long' }, 'create').field, 'password');
  assert.match(S.saveError({ status: 0 }, 'create').message, /superviseur a peut-être déjà été créé/);
  assert.doesNotMatch(S.saveError({ status: 0 }, 'update').message, /créé/);
  assert.match(S.saveError({ status: 403 }, 'create').message, /superviseurs/);
  assert.match(S.saveError({ status: 401 }, 'create').message, /session a expiré/);
  assert.match(S.saveError({ status: 500 }, 'create').message, /n’a pas été créé/);
  assert.match(S.statusError({ status: 409, code: 'ACCOUNT_DISABLED' }), /désactivé/);
  assert.match(S.resetError({ status: 500 }), /pas été réinitialisé/);
  assert.equal(S.loadError({ status: 404 }).kind, 'notfound');
  assert.match(S.loadError({ status: 404 }).message, /superviseur/);
  assert.equal(S.loadError({ status: 500 }).kind, 'error');
  assert.match(S.listError({ status: 500 }), /superviseurs/);
});

// ------------------------------------------------------------------ structure statique
test('pages : accès réservé à l’administrateur, garde, navigation « Superviseurs » active, aucune donnée de la maquette', () => {
  for (const f of ['superviseurs.html', 'nouveau-superviseur.html', 'profil-superviseur.html']) {
    const h = read(f);
    assert.ok(h.includes('data-roles="survey_admin"'), `${f} : réservée à survey_admin`);
    assert.ok(h.indexOf('js/guard.js') > h.indexOf('js/session.js'), `${f} : garde après la session`);
    assert.ok(h.indexOf('js/supervisors.js') > h.indexOf('js/investigators.js'), `${f} : bibliothèque commune d’abord`);
    assert.match(h, /logo-officiel-sengp\.webp/);
    assert.match(h, /<a class="nav-item is-active" href="superviseurs\.html" aria-current="page">[\s\S]*?<span>Superviseurs<\/span>/);
    assert.match(h, /<li><a class="nav-item" href="comptes\.html">[\s\S]*?<span>Enquêteurs<\/span>/);
    assert.ok(!/MAQUETTE|DONNÉES ILLUSTRATIVES/i.test(h), `${f} : pas de bandeau de maquette`);
    for (const m of h.matchAll(/src="(js\/[\w-]+\.js)"/g)) assert.ok(fs.existsSync(path.join(src, m[1])), `${f} : ${m[1]}`);
  }
  for (const f of ['admin.html', 'campagnes.html', 'detail-campagne.html', 'nouvelle-campagne.html', 'comptes.html', 'nouvel-enqueteur.html', 'profil-enqueteur.html']) {
    assert.match(read(f), /<li><a class="nav-item" href="superviseurs\.html">[\s\S]*?<span>Superviseurs<\/span><\/a><\/li>/, f);
  }
  const mock = [/Mouhamed Sarr/, /A[ïi]ssatou Diop/, /Ibrahima Fall/, /Fatou Ndiaye/, /Cheikh Ba/, /Mariama Sy/, /Awa Ndiaye/, /@example\.test/, /Dakar A[ée]roport/, /Saint-Louis/, /Ziguinchor/, /Admin Enquête/];
  for (const f of ['superviseurs.html', 'nouveau-superviseur.html', 'profil-superviseur.html', 'js/superviseurs.js', 'js/nouveau-superviseur.js', 'js/profil-superviseur.js', 'js/supervisors.js']) {
    for (const p of mock) assert.ok(!p.test(read(f)), `${f} : ${p}`);
  }
  const list = read('superviseurs.html');
  for (const id of ['card-total', 'card-active', 'card-suspended', 'card-disabled']) assert.match(list, new RegExp(`id="${id}" class="kpi-val">—<`), id);
  assert.match(list, /href="nouveau-superviseur\.html"/);
  assert.match(list, /id="confirm"[^>]*role="alertdialog"[^>]*hidden/);
  assert.match(read('profil-superviseur.html'), /id="team-empty"[^>]*hidden/);
});

test('création : ni champ de rôle ni de rattachement ; fiche : rôle affiché non modifiable, équipe en lecture seule', () => {
  const c = read('nouveau-superviseur.html');
  assert.ok(!/name="role"|id="f-role"|id="f-supervisor"/.test(c));
  assert.match(c, /Le compte sera créé avec le rôle Superviseur/);
  assert.match(c, /id="f-name"/);
  assert.ok(!/id="f-first"|id="f-last"/.test(c), 'un seul champ « nom complet »');
  assert.match(c, /id="f-password-toggle"[^>]*aria-pressed="false"/);
  const p = read('profil-superviseur.html');
  assert.match(p, /Rôle : Superviseur/);
  assert.ok(!/id="f-role"|name="role"|id="f-supervisor"/.test(p));
  assert.match(p, /La gestion individuelle des enquêteurs reste dans la rubrique Enquêteurs/);
  const teamHtml = p.slice(p.indexOf('id="t-team"'), p.indexOf('id="t-sec"'));
  assert.ok(!/<input|<button|<select/.test(teamHtml), 'équipe : aucune action ni champ (lecture seule)');
  for (const f of ['js/nouveau-superviseur.js', 'js/profil-superviseur.js', 'js/supervisors.js']) {
    assert.ok(!/\brole\s*:|supervisor_id\s*:/.test(read(f).replace(/\/\*[\s\S]*?\*\//g, '')), `${f} : aucun envoi de rôle ni de rattachement`);
  }
  assert.ok(!/innerHTML|insertAdjacentHTML|document\.write|outerHTML/.test(['js/superviseurs.js', 'js/nouveau-superviseur.js', 'js/profil-superviseur.js'].map(read).join('')));
});

test('API de l’application et service worker : routes superviseurs, aucune suppression de compte', () => {
  const api = read('js/api.js');
  assert.match(api, /request\('GET', '\/supervisors'/);
  assert.match(api, /request\('POST', '\/supervisors', payload\)/);
  assert.match(api, /request\('PATCH', '\/supervisors\/' \+ encodeURIComponent\(id\), payload\)/);
  assert.match(api, /'\/supervisors\/' \+ encodeURIComponent\(id\) \+ '\/status', \{ status: status \}/);
  assert.ok(!/DELETE/.test(api), 'aucune suppression de compte');
  const sw = read('sw.js');
  for (const f of ['superviseurs.html', 'nouveau-superviseur.html', 'profil-superviseur.html', 'js/supervisors.js', 'js/superviseurs.js', 'js/nouveau-superviseur.js', 'js/profil-superviseur.js']) assert.ok(sw.includes(`'${f}'`), f);
});

// ------------------------------------------------------------------ page : liste
const libs = () => ({ SurveyInvestigators: I, SurveySupervisors: S });
const listBoot = (api) => boot({ src, htmlFile: 'superviseurs.html', scriptFile: 'superviseurs.js', api, libs: libs() });
const rowsOf = (nodes) => nodes.rows.children;
const menuOf = (row) => row.find('row-menu')[0];
const itemsOf = (row) => menuOf(row).children.map((li) => li.firstChild);

test('liste : chargement, lignes issues de l’API, effectifs d’équipe, indicateurs serveur, zones, pagination', async () => {
  let resolve; const pending = new Promise((r) => { resolve = r; });
  const { nodes } = listBoot({ supervisors: () => pending });
  assert.match(nodes.state.textContent, /Chargement/);
  assert.equal(nodes.contenu.attrs['aria-busy'], 'true');
  const items = [sup({ team: team({ total: 12, active: 10, suspended: 2, disabled: 0 }) }), sup({ id: INV, full_name: 'Sup Deux', status: 'suspended', zone: null, team: { total: 0, active: 0, suspended: 0, disabled: 0 } })];
  resolve({ ok: true, status: 200, data: listData(items, { total: 8 }) }); await settle();
  assert.equal(rowsOf(nodes).length, 2);
  const r0 = rowsOf(nodes)[0];
  assert.match(r0.textContent, /Sup Un/);
  assert.match(r0.textContent, /Zone A/);
  assert.match(r0.textContent, /sup\.un@exemple\.invalide/);
  assert.match(r0.textContent, /Actif/);
  assert.match(r0.find('sup-team')[0].textContent, /12/);
  assert.match(r0.find('sup-team')[0].textContent, /dont 10 actifs, 2 suspendus/);
  assert.equal(r0.find('inv-name')[0].href, `profil-superviseur.html?id=${ID}`);
  assert.match(rowsOf(nodes)[1].textContent, /Suspendu/);
  assert.match(rowsOf(nodes)[1].find('sup-team')[0].textContent, /0/);
  assert.equal(nodes['card-total'].textContent, '8');
  assert.equal(nodes['card-active'].textContent, '6');
  assert.equal(nodes['card-suspended'].textContent, '1');
  assert.equal(nodes['card-disabled'].textContent, '1');
  assert.deepEqual(nodes.zone.children.map((o) => o.value), ['', 'Zone A', 'Zone B']);
  assert.match(nodes.range.textContent, /1–2 sur 8 superviseurs/);
  assert.deepEqual(nodes.pages.children.map((b) => b.textContent), ['1']);
  assert.equal(nodes.contenu.attrs['aria-busy'], 'false');
});

test('liste : recherche (debounce), filtres statut et zone, pagination → paramètres envoyés à l’API des superviseurs', async () => {
  const calls = [];
  const { nodes } = listBoot({ supervisors: (p) => { calls.push(p); return ok(listData([sup()], { total: 45 })); } }); await settle();
  assert.deepEqual(calls[0], { limit: 10, offset: 0 });
  nodes.q.value = 'sup'; nodes.q.fire('input'); nodes.q.value = 'sup u'; nodes.q.fire('input');
  await wait(380); await settle();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { limit: 10, offset: 0, q: 'sup u' });
  nodes.status.value = 'suspended'; nodes.status.fire('change'); await settle();
  assert.deepEqual(calls[2], { limit: 10, offset: 0, q: 'sup u', status: 'suspended' });
  nodes.zone.value = 'Zone B'; nodes.zone.fire('change'); await settle();
  assert.deepEqual(calls[3], { limit: 10, offset: 0, q: 'sup u', status: 'suspended', zone: 'Zone B' });
  nodes.next.fire('click'); await settle();
  assert.equal(calls[4].offset, 10);
  nodes.pages.children[3].fire('click'); await settle();
  assert.equal(calls[5].offset, 30);
});

test('liste : vide, sans résultat après filtre, erreur avec nouvel essai, droits', async () => {
  const empty = listBoot({ supervisors: () => ok(listData([], { total: 0, summary: summary({ total: 0, active: 0, suspended: 0, disabled: 0 }), zones: [] })) }); await settle();
  assert.match(empty.nodes.state.textContent, /Aucun superviseur pour l’instant/);
  assert.equal(empty.nodes.pager.hidden, true);
  assert.equal(empty.nodes['card-total'].textContent, '0');
  const filtered = listBoot({ supervisors: (p) => ok(listData(p.q ? [] : [sup()], { total: p.q ? 0 : 1 })) }); await settle();
  filtered.nodes.q.value = 'zzz'; filtered.nodes.q.fire('input'); await wait(380); await settle();
  assert.match(filtered.nodes.state.textContent, /Aucun superviseur ne correspond/);
  filtered.nodes.state.children.find((c) => /Réinitialiser/.test(c.textContent)).fire('click'); await settle();
  assert.equal(rowsOf(filtered.nodes).length, 1);
  let k = 0;
  const err = listBoot({ supervisors: () => (++k === 1 ? fail(500) : ok(listData([sup()]))) }); await settle();
  assert.equal(err.nodes.banner.hidden, false);
  assert.match(err.nodes['banner-text'].textContent, /Impossible de charger les superviseurs/);
  assert.equal(err.nodes['card-total'].textContent, '—');
  err.nodes.retry.fire('click'); await settle();
  assert.equal(err.nodes.banner.hidden, true);
  assert.equal(rowsOf(err.nodes).length, 1);
  const denied = listBoot({ supervisors: () => fail(403) }); await settle();
  assert.match(denied.nodes['banner-text'].textContent, /Accès refusé/);
});

test('liste : une valeur dynamique n’est jamais interprétée comme du HTML', async () => {
  const evil = '<img src=x onerror=alert(1)>';
  const { nodes } = listBoot({ supervisors: () => ok(listData([sup({ full_name: evil, email: evil, zone: evil })])) }); await settle();
  assert.equal(rowsOf(nodes)[0].find('inv-name')[0].textContent, evil);
});

test('liste : menu d’actions ; superviseur désactivé sans suspension ni réactivation', async () => {
  const { nodes } = listBoot({ supervisors: () => ok(listData([sup(), sup({ id: INV, status: 'suspended' }), sup({ id: '44444444-4444-4444-8444-444444444444', status: 'disabled' })])) }); await settle();
  const labels = (i) => itemsOf(rowsOf(nodes)[i]).map((x) => x.textContent);
  assert.deepEqual(labels(0), ['Voir la fiche', 'Suspendre le compte', 'Réinitialiser le mot de passe']);
  assert.deepEqual(labels(1), ['Voir la fiche', 'Réactiver le compte', 'Réinitialiser le mot de passe']);
  assert.deepEqual(labels(2), ['Voir la fiche', 'Réinitialiser le mot de passe']);
  assert.equal(itemsOf(rowsOf(nodes)[0])[2].href, `profil-superviseur.html?id=${ID}#mot-de-passe`);
});

test('liste : suspension avec confirmation qui rappelle que l’équipe est conservée ; double clic = un seul appel', async () => {
  const calls = []; let loads = 0; let release;
  const api = { supervisors: () => { loads += 1; return ok(listData([sup()])); }, setSupervisorStatus: (id, to) => { calls.push([id, to]); return new Promise((r) => { release = r; }); } };
  const { nodes } = listBoot(api); await settle();
  const open = () => { rowsOf(nodes)[0].find('more')[0].fire('click'); itemsOf(rowsOf(nodes)[0])[1].fire('click'); };
  open();
  assert.match(nodes['confirm-title'].textContent, /Suspendre le compte de Sup Un/);
  assert.match(nodes['confirm-text'].textContent, /enquêteurs restent rattachés et ne sont pas modifiés/);
  nodes['confirm-cancel'].fire('click');
  assert.equal(calls.length, 0);
  open(); nodes['confirm-ok'].fire('click'); nodes['confirm-ok'].fire('click');
  assert.deepEqual(calls, [[ID, 'suspended']]);
  release({ ok: true, status: 200, data: sup({ status: 'suspended' }) }); await settle();
  assert.match(nodes.notice.textContent, /enquêteurs restent rattachés/);
  assert.equal(loads, 2);
});

test('liste : échec d’un changement de statut → message précis après rechargement', async () => {
  let loads = 0;
  const { nodes } = listBoot({ supervisors: () => { loads += 1; return ok(listData([sup({ status: 'suspended' })])); }, setSupervisorStatus: () => fail(409, 'ACCOUNT_DISABLED') }); await settle();
  rowsOf(nodes)[0].find('more')[0].fire('click'); itemsOf(rowsOf(nodes)[0])[1].fire('click');
  nodes['confirm-ok'].fire('click'); await settle(10);
  assert.equal(nodes.banner.hidden, false);
  assert.match(nodes['banner-text'].textContent, /désactivé/);
  assert.equal(loads, 2);
});

// ------------------------------------------------------------------ page : création
const createBoot = (api) => boot({ src, htmlFile: 'nouveau-superviseur.html', scriptFile: 'nouveau-superviseur.js', api, libs: libs() });
const fillCreate = (nodes, o = {}) => {
  const v = { name: 'Sup Un', email: 'sup.un@exemple.invalide', zone: 'Zone A', password: 'Provisoire-2026', ...o };
  nodes['f-name'].value = v.name; nodes['f-email'].value = v.email; nodes['f-zone'].value = v.zone; nodes['f-password'].value = v.password;
};

test('création : zones proposées ; validation (messages par champ, focus, aucun appel) ; mot de passe affichable', async () => {
  let calls = 0;
  const { nodes } = createBoot({ supervisors: () => ok(listData([], { zones: ['Zone A', 'Zone B'] })), createSupervisor: () => { calls += 1; return ok(sup()); } }); await settle();
  assert.deepEqual(nodes.zones.children.map((o) => o.value), ['Zone A', 'Zone B']);
  nodes.form.fire('submit');
  assert.equal(calls, 0);
  for (const f of ['name', 'email', 'password']) assert.equal(nodes[`err-${f}`].hidden, false, f);
  assert.equal(nodes['err-zone'].hidden, true);
  assert.ok(nodes['f-name'].focused > 0);
  nodes['f-name'].fire('input');
  assert.equal(nodes['err-name'].hidden, true);
  fillCreate(nodes, { password: 'court' }); nodes.form.fire('submit');
  assert.match(nodes['err-password'].textContent, /au moins 10/);
  assert.equal(calls, 0);
  assert.equal(nodes['f-password'].type, 'password');
  nodes['f-password-toggle'].fire('click');
  assert.equal(nodes['f-password'].type, 'text');
  nodes['f-password-toggle'].fire('click');
  assert.equal(nodes['f-password'].type, 'password');
});

test('création : envoi sans rôle ni rattachement, mot de passe effacé, confirmation, lien vers la fiche, aucun faux envoi de message', async () => {
  const sent = [];
  const { nodes } = createBoot({ supervisors: () => ok(listData([])), createSupervisor: (p) => { sent.push(p); return ok(sup({ id: ID })); } }); await settle();
  fillCreate(nodes); nodes.form.fire('submit'); await settle();
  assert.deepEqual(sent, [{ email: 'sup.un@exemple.invalide', full_name: 'Sup Un', password: 'Provisoire-2026', zone: 'Zone A' }]);
  for (const k of ['role', 'supervisor_id', 'status']) assert.ok(!(k in sent[0]), k);
  assert.equal(nodes['f-password'].value, '');
  assert.equal(nodes.form.hidden, true);
  assert.equal(nodes.done.hidden, false);
  assert.match(nodes['done-text'].textContent, /rôle Superviseur/);
  assert.doesNotMatch(nodes['done-text'].textContent, /Provisoire-2026/);
  assert.equal(nodes['open-profile'].href, `profil-superviseur.html?id=${ID}`);
  assert.match(read('nouveau-superviseur.html'), /Aucun e-mail ni SMS n’a été envoyé/);
  nodes.another.fire('click');
  assert.equal(nodes.form.hidden, false);
  assert.equal(nodes.done.hidden, true);
});

test('création : double soumission = un seul appel ; zone facultative absente du payload ; e-mail déjà utilisé ; erreurs serveur et réseau', async () => {
  const sent = []; let release;
  const a = createBoot({ supervisors: () => ok(listData([])), createSupervisor: (p) => { sent.push(p); return new Promise((r) => { release = r; }); } }); await settle();
  fillCreate(a.nodes, { zone: '' }); a.nodes.form.fire('submit'); a.nodes.form.fire('submit'); a.nodes.form.fire('submit');
  assert.equal(sent.length, 1);
  assert.ok(!('zone' in sent[0]));
  assert.equal(a.nodes.save.disabled, true);
  release({ ok: true, status: 201, data: sup() }); await settle();
  const answers = [fail(409), fail(500), fail(0)];
  const b = createBoot({ supervisors: () => ok(listData([])), createSupervisor: () => answers.shift() }); await settle();
  fillCreate(b.nodes); b.nodes.form.fire('submit'); await settle();
  assert.match(b.nodes['err-email'].textContent, /déjà utilisée/);
  b.nodes.form.fire('submit'); await settle();
  assert.match(b.nodes['form-error-text'].textContent, /n’a pas été créé/);
  b.nodes.form.fire('submit'); await settle();
  assert.match(b.nodes['form-error-text'].textContent, /Réseau indisponible[\s\S]*peut-être déjà été créé/);
  assert.equal(b.nodes['f-password'].value, 'Provisoire-2026');
  assert.equal(b.nodes.form.hidden, false);
});

// ------------------------------------------------------------------ page : fiche
const profileBoot = (api, o = {}) => boot({ src, htmlFile: 'profil-superviseur.html', scriptFile: 'profil-superviseur.js', api, libs: libs(), search: o.search === undefined ? `?id=${ID}` : o.search, hash: o.hash || '' });
const baseApi = (d, extra = {}) => ({ supervisor: () => ok(d), supervisors: () => ok(listData([])), ...extra });

test('fiche : chargement puis données réelles, équipe rattachée en lecture seule, rôle non modifiable', async () => {
  let resolve; const pending = new Promise((r) => { resolve = r; });
  const { nodes, doc } = profileBoot({ ...baseApi(null), supervisor: () => pending });
  assert.equal(nodes['load-state'].hidden, false);
  assert.equal(nodes.detail.hidden, true);
  resolve({ ok: true, status: 200, data: detail() }); await settle();
  assert.equal(nodes.detail.hidden, false);
  assert.equal(nodes['p-name'].textContent, 'Sup Un');
  assert.equal(nodes['p-email'].textContent, 'sup.un@exemple.invalide');
  assert.equal(nodes['f-name'].value, 'Sup Un');
  assert.equal(nodes['f-email'].value, 'sup.un@exemple.invalide');
  assert.equal(nodes['f-zone'].value, 'Zone A');
  assert.match(nodes['p-status'].textContent, /Actif/);
  assert.match(nodes['s-text'].textContent, /encadrer son équipe/);
  assert.equal(nodes['team-badge'].textContent, '3 enquêteurs');
  assert.equal(nodes['team-breakdown'].textContent, 'dont 1 actif, 1 suspendu, 1 désactivé');
  assert.equal(nodes['team-empty'].hidden, true);
  assert.equal(nodes['team-wrap'].hidden, false);
  const rows = nodes['team-rows'].children;
  assert.equal(rows.length, 2);
  assert.match(rows[0].textContent, /Enq Un/);
  assert.match(rows[0].textContent, /Zone A/);
  assert.match(rows[0].textContent, /Actif/);
  assert.match(rows[1].textContent, /Enq Deux/);
  assert.match(rows[1].textContent, /—/);
  assert.match(rows[1].textContent, /Suspendu/);
  assert.equal(rows[0].find('inv-name')[0].href, `profil-enqueteur.html?id=${INV}`);
  assert.equal(nodes['team-more'].hidden, true);
  assert.equal(nodes['s-toggle-label'].textContent, 'Suspendre le compte');
  assert.match(doc.title, /Sup Un/);
});

test('fiche : équipe vide, équipe tronquée, superviseur suspendu avec équipe conservée', async () => {
  const empty = profileBoot(baseApi(detail({ team: { total: 0, active: 0, suspended: 0, disabled: 0, members: [], truncated: false } }))); await settle();
  assert.equal(empty.nodes['team-empty'].hidden, false);
  assert.equal(empty.nodes['team-wrap'].hidden, true);
  assert.equal(empty.nodes['team-badge'].textContent, 'Aucun enquêteur');
  assert.equal(empty.nodes['team-breakdown'].hidden, true);
  const members = Array.from({ length: 50 }, (_, i) => member({ id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, full_name: `M ${i}` }));
  const big = profileBoot(baseApi(detail({ team: { total: 53, active: 53, suspended: 0, disabled: 0, members, truncated: true } }))); await settle();
  assert.equal(big.nodes['team-badge'].textContent, '53 enquêteurs');
  assert.equal(big.nodes['team-rows'].children.length, 50);
  assert.equal(big.nodes['team-more'].hidden, false);
  assert.match(big.nodes['team-more'].textContent, /50 premiers enquêteurs sur 53/);
  const susp = profileBoot(baseApi(detail({ status: 'suspended' }))); await settle();
  assert.match(susp.nodes['p-status'].textContent, /Suspendu/);
  assert.match(susp.nodes['s-text'].textContent, /enquêteurs restent rattachés/);
  assert.equal(susp.nodes['s-toggle-label'].textContent, 'Réactiver le compte');
  assert.equal(susp.nodes['team-rows'].children.length, 2);
});

test('fiche : introuvable (aussi pour un enquêteur), identifiant invalide, erreur avec nouvel essai', async () => {
  let calls = 0;
  const nf = profileBoot({ ...baseApi(null), supervisor: () => { calls += 1; return fail(404); } }); await settle();
  assert.equal(nf.nodes['load-error'].hidden, false);
  assert.match(nf.nodes['load-error-text'].textContent, /superviseur est introuvable/);
  assert.equal(nf.nodes.retry.hidden, true);
  assert.equal(nf.nodes.detail.hidden, true);
  const bad = profileBoot({ ...baseApi(null), supervisor: () => { calls += 1; return ok(detail()); } }, { search: "?id=x'><script>" }); await settle();
  assert.equal(calls, 1);
  assert.equal(bad.nodes['load-error'].hidden, false);
  let n = 0;
  const e = profileBoot({ ...baseApi(null), supervisor: () => (++n === 1 ? fail(500) : ok(detail())) }); await settle();
  assert.equal(e.nodes.retry.hidden, false);
  e.nodes.retry.fire('click'); await settle();
  assert.equal(e.nodes.detail.hidden, false);
});

test('fiche : modification (seuls les champs changés, jamais le rôle ni un rattachement), page mise à jour, aucune modification = aucun appel', async () => {
  const sent = [];
  const api = baseApi(detail(), { updateSupervisor: (id, p) => { sent.push([id, p]); return ok(detail({ full_name: 'Sup Sall', zone: 'Zone B', email: 'sup.sall@exemple.invalide' })); } });
  const { nodes } = profileBoot(api); await settle();
  nodes.form.fire('submit');
  assert.equal(sent.length, 0);
  assert.match(nodes.notice.textContent, /Aucune modification/);
  nodes['f-name'].value = 'Sup Sall'; nodes['f-email'].value = 'sup.sall@exemple.invalide'; nodes['f-zone'].value = 'Zone B';
  nodes.form.fire('submit'); await settle();
  assert.deepEqual(sent, [[ID, { full_name: 'Sup Sall', email: 'sup.sall@exemple.invalide', zone: 'Zone B' }]]);
  for (const k of ['role', 'status', 'supervisor_id']) assert.ok(!(k in sent[0][1]), k);
  assert.match(nodes.notice.textContent, /Modifications enregistrées/);
  assert.equal(nodes['p-name'].textContent, 'Sup Sall');
  assert.equal(nodes['team-rows'].children.length, 2, 'l’équipe reste affichée après modification');
});

test('fiche : validation côté page, e-mail pris (409), zone vidée (null), « Annuler », double soumission', async () => {
  const sent = []; let release; let step = 0;
  const api = baseApi(detail(), { updateSupervisor: (id, p) => { sent.push(p); step += 1; return step === 1 ? fail(409) : new Promise((r) => { release = r; }); } });
  const { nodes } = profileBoot(api); await settle();
  nodes['f-name'].value = ''; nodes.form.fire('submit');
  assert.equal(sent.length, 0);
  assert.equal(nodes['err-name'].hidden, false);
  nodes['f-name'].value = 'Sup Un'; nodes['f-email'].value = 'pris@exemple.invalide'; nodes.form.fire('submit'); await settle();
  assert.match(nodes['err-email'].textContent, /déjà utilisée/);
  nodes.cancel.fire('click');
  assert.equal(nodes['f-email'].value, 'sup.un@exemple.invalide');
  nodes['f-zone'].value = ''; nodes.form.fire('submit'); nodes.form.fire('submit');
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], { zone: null });
  assert.equal(nodes.save.disabled, true);
  release({ ok: true, status: 200, data: detail({ zone: null }) }); await settle();
  assert.equal(nodes.save.disabled, false);
});

test('fiche : suspension puis réactivation avec confirmation qui rappelle que l’équipe est conservée ; désactivé : aucun bouton', async () => {
  const calls = [];
  let status = 'active';
  const api = baseApi(null, { supervisor: () => ok(detail({ status })), setSupervisorStatus: (id, to) => { calls.push([id, to]); status = to; return ok(detail({ status: to })); } });
  const { nodes } = profileBoot(api); await settle();
  nodes['s-toggle'].fire('click');
  assert.match(nodes['s-confirm-title'].textContent, /Suspendre le compte de Sup Un/);
  assert.match(nodes['s-confirm-title'].textContent, /enquêteurs restent rattachés et ne sont pas modifiés/);
  nodes['s-confirm-cancel'].fire('click');
  assert.equal(calls.length, 0);
  nodes['s-toggle'].fire('click'); nodes['s-confirm-ok'].fire('click'); nodes['s-confirm-ok'].fire('click'); await settle();
  assert.deepEqual(calls, [[ID, 'suspended']]);
  assert.match(nodes['p-status'].textContent, /Suspendu/);
  assert.match(nodes.notice.textContent, /enquêteurs restent rattachés et inchangés/);
  assert.equal(nodes['team-rows'].children.length, 2, 'équipe toujours affichée');
  nodes['s-toggle'].fire('click');
  assert.match(nodes['s-confirm-title'].textContent, /Réactiver/);
  assert.match(nodes['s-confirm-title'].textContent, /rattachements ne changent pas/);
  nodes['s-confirm-ok'].fire('click'); await settle();
  assert.deepEqual(calls[1], [ID, 'active']);
  assert.match(nodes['p-status'].textContent, /Actif/);
  const off = profileBoot(baseApi(detail({ status: 'disabled' }))); await settle();
  assert.equal(off.nodes['s-toggle'].hidden, true);
  assert.match(off.nodes['s-text'].textContent, /désactivé/);
});

test('fiche : refus du changement de statut (409) → message, état réel rechargé', async () => {
  let loads = 0;
  const api = baseApi(null, { supervisor: () => { loads += 1; return ok(detail({ status: loads === 1 ? 'active' : 'disabled' })); }, setSupervisorStatus: () => fail(409, 'ACCOUNT_DISABLED') });
  const { nodes } = profileBoot(api); await settle();
  nodes['s-toggle'].fire('click'); nodes['s-confirm-ok'].fire('click'); await settle(10);
  assert.equal(loads, 2);
  assert.equal(nodes['s-toggle'].hidden, true);
});

test('fiche : réinitialisation du mot de passe (validation, un seul appel, effacé et jamais affiché, aucun faux envoi) ; échec ; lien #mot-de-passe ; Échap', async () => {
  const calls = []; let release;
  const api = baseApi(detail(), { resetPassword: (id, pw) => { calls.push([id, pw]); return new Promise((r) => { release = r; }); } });
  const { nodes } = profileBoot(api); await settle();
  nodes['r-open'].fire('click');
  assert.equal(nodes['r-form'].hidden, false);
  nodes['r-password'].value = 'court'; nodes['r-form'].fire('submit');
  assert.equal(calls.length, 0);
  assert.match(nodes['r-error'].textContent, /au moins 10/);
  nodes['r-password'].value = 'Nouveau-Provisoire-1'; nodes['r-form'].fire('submit'); nodes['r-form'].fire('submit');
  assert.deepEqual(calls, [[ID, 'Nouveau-Provisoire-1']]);
  release({ ok: true, status: 200, data: undefined }); await settle();
  assert.equal(nodes['r-password'].value, '');
  assert.equal(nodes['r-form'].hidden, true);
  assert.match(nodes['r-done'].textContent, /Aucun message ne lui a été envoyé/);
  assert.doesNotMatch(nodes['r-done'].textContent, /Nouveau-Provisoire-1/);
  const f = profileBoot(baseApi(detail(), { resetPassword: () => fail(500) })); await settle();
  f.nodes['r-open'].fire('click'); f.nodes['r-password'].value = 'Nouveau-Provisoire-1'; f.nodes['r-form'].fire('submit'); await settle();
  assert.match(f.nodes['r-error'].textContent, /pas été réinitialisé/);
  assert.equal(f.nodes['r-form'].hidden, false);
  f.nodes['r-form'].fire('keydown', { key: 'Escape' });
  assert.equal(f.nodes['r-form'].hidden, true);
  assert.equal(f.nodes['r-password'].value, '');
  const link = profileBoot(baseApi(detail()), { hash: '#mot-de-passe' }); await settle();
  assert.equal(link.nodes['r-form'].hidden, false);
});

test('fiche : une valeur dynamique n’est jamais interprétée comme du HTML (nom, e-mail, équipe)', async () => {
  const evil = '<img src=x onerror=alert(1)>';
  const d = detail({ full_name: evil, email: evil, zone: evil });
  d.team.members = [member({ full_name: evil, zone: evil })];
  const { nodes } = profileBoot(baseApi(d)); await settle();
  assert.equal(nodes['p-name'].textContent, evil);
  assert.equal(nodes['f-zone'].value, evil);
  assert.ok(nodes['team-rows'].children[0].textContent.includes(evil));
});
