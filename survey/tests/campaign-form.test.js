'use strict';
/* Création d'une campagne (phase 3, interface 03) : validation de saisie, messages d'erreur serveur, structure fidèle à la
 * maquette, accès, absence d'activation et d'affectation. Le serveur reste l'autorité : ces tests ne valident que l'aide à la saisie. */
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

const V1 = { id: '11111111-1111-4111-8111-111111111111', version: 1, title: 'Questionnaire voyageurs', key: 'k', published_at: '2026-01-01T00:00:00Z', origin_campaign: 'X' };
const V2 = { id: '22222222-2222-4222-8222-222222222222', version: 2, title: 'Questionnaire voyageurs', key: 'k', published_at: '2026-02-01T00:00:00Z', origin_campaign: 'X' };
const ok = (over = {}) => ({ name: 'Collecte Dakar', description: '', starts_on: '2026-03-01', ends_on: '2026-03-31', questionnaire_id: V1.id, target: '', targetBadInput: false, ...over });
const check = (over, versions = [V1, V2]) => C.validateForm(ok(over), versions);

test('formulaire valide : charge utile minimale, sans champ facultatif vide ni statut', () => {
  const r = check({});
  assert.deepEqual(r.errors, {});
  assert.deepEqual(r.payload, { name: 'Collecte Dakar', starts_on: '2026-03-01', ends_on: '2026-03-31', questionnaire_id: V1.id });
  assert.ok(!('status' in r.payload) && !('description' in r.payload) && !('target_interviews' in r.payload));
  assert.ok(!('questionnaire_version' in r.payload), 'la version vient du serveur, pas du navigateur');
});

test('nom : obligatoire, 3 à 160 caractères après nettoyage, accents et casse conservés', () => {
  assert.match(check({ name: '' }).errors.name, /Saisissez le nom/);
  assert.match(check({ name: '    ' }).errors.name, /Saisissez le nom/);
  assert.match(check({ name: null }).errors.name, /Saisissez le nom/);
  assert.match(check({ name: 'ab' }).errors.name, /au moins 3/);
  assert.match(check({ name: '  ab  ' }).errors.name, /au moins 3/);
  assert.equal(check({ name: 'abc' }).errors.name, undefined);
  assert.equal(check({ name: 'x'.repeat(160) }).errors.name, undefined);
  assert.match(check({ name: 'x'.repeat(161) }).errors.name, /160 caractères au plus/);
  assert.equal(check({ name: '  Réseau Diaspora Été  ' }).payload.name, 'Réseau Diaspora Été');
  assert.equal(check({ name: 'ÉDUCATION' }).payload.name, 'ÉDUCATION');
});

test('description : facultative, 300 caractères au plus, retirée si vide', () => {
  assert.equal(check({ description: '' }).errors.description, undefined);
  assert.ok(!('description' in check({ description: '   ' }).payload));
  assert.equal(check({ description: '  Périmètre Dakar  ' }).payload.description, 'Périmètre Dakar');
  assert.equal(check({ description: 'd'.repeat(300) }).errors.description, undefined);
  assert.match(check({ description: 'd'.repeat(301) }).errors.description, /300 caractères au plus/);
});

test('dates : obligatoires, valides, fin >= début (calendrier exact)', () => {
  assert.match(check({ starts_on: '' }).errors.starts_on, /Choisissez la date de début/);
  assert.match(check({ ends_on: '' }).errors.ends_on, /Choisissez la date de fin/);
  for (const bad of ['2026-02-30', '2027-02-29', '2026-13-01', '2026-00-10', '2026-3-1', '01/03/2026', 'abc', '2026-03-01T00:00']) {
    assert.match(check({ starts_on: bad, ends_on: '2030-01-01' }).errors.starts_on, /n’est pas valide/, bad);
    assert.match(check({ ends_on: bad }).errors.ends_on, /n’est pas valide/, bad);
  }
  assert.match(check({ starts_on: '2026-04-02', ends_on: '2026-04-01' }).errors.ends_on, /postérieure ou égale/);
  assert.equal(check({ starts_on: '2026-04-01', ends_on: '2026-04-01' }).errors.ends_on, undefined, 'même jour accepté');
  assert.equal(check({ starts_on: '2028-02-29', ends_on: '2028-02-29' }).errors.ends_on, undefined, 'année bissextile');
  assert.equal(check({ starts_on: '2026-12-31', ends_on: '2027-01-01' }).errors.ends_on, undefined, 'changement d’année');
  // Pas de message de cohérence tant que la date de début est elle-même invalide.
  const r = check({ starts_on: '', ends_on: '2026-01-01' });
  assert.ok(r.errors.starts_on && !r.errors.ends_on);
  assert.ok(C.isValidDate('2024-02-29') && !C.isValidDate('2023-02-29') && !C.isValidDate(''));
});

test('objectif : facultatif ; seul un entier positif est accepté ; aucune valeur par défaut', () => {
  assert.equal(check({ target: '' }).errors.target_interviews, undefined);
  assert.equal(check({ target: '   ' }).errors.target_interviews, undefined);
  assert.ok(!('target_interviews' in check({ target: '' }).payload));
  assert.equal(check({ target: '2000' }).payload.target_interviews, 2000);
  assert.equal(check({ target: ' 15 ' }).payload.target_interviews, 15);
  assert.equal(check({ target: '1' }).payload.target_interviews, 1);
  assert.equal(check({ target: '2147483647' }).payload.target_interviews, 2147483647);
  for (const bad of ['0', '-1', '-2000', '1.5', '1,5', '1e3', 'abc', '2 000', '12abc', '+5', '2147483648', '99999999999999']) {
    assert.match(check({ target: bad }).errors.target_interviews, /entier positif/, bad);
  }
  // Le navigateur refuse une saisie (« abc » dans un champ numérique) : champ vu comme vide, mais signalé.
  assert.match(check({ target: '', targetBadInput: true }).errors.target_interviews, /entier positif/);
});

test('questionnaire : une version publiée doit être sélectionnée, jamais choisie à la place de l’utilisateur', () => {
  assert.match(check({ questionnaire_id: '' }).errors.questionnaire_id, /Sélectionnez la version/);
  assert.match(check({ questionnaire_id: 'inconnu' }).errors.questionnaire_id, /plus disponible/);
  assert.match(C.validateForm(ok(), []).errors.questionnaire_id, /Aucun questionnaire publié/);
  assert.match(C.validateForm(ok(), null).errors.questionnaire_id, /Aucun questionnaire publié/);
  assert.equal(check({ questionnaire_id: V2.id }).payload.questionnaire_id, V2.id, 'la version choisie est envoyée telle quelle');
  assert.equal(check({ questionnaire_id: V1.id }).payload.questionnaire_id, V1.id, 'pas remplacée par la plus récente');
  assert.equal(C.versionLabel(V2), 'Questionnaire voyageurs — Version 2');
  assert.equal(C.versionLabel({ version: 3 }), 'Questionnaire sans titre — Version 3');
});

test('plusieurs erreurs : toutes sont renvoyées ensemble, sans charge utile', () => {
  const r = check({ name: '', starts_on: '', ends_on: '', questionnaire_id: '', target: '0' });
  assert.deepEqual(Object.keys(r.errors).sort(), ['ends_on', 'name', 'questionnaire_id', 'starts_on', 'target_interviews']);
  assert.equal(r.payload, null);
});

test('erreurs du serveur : messages compréhensibles et champ concerné', () => {
  const name = C.serverError({ status: 409, code: 'NAME_TAKEN' });
  assert.equal(name.field, 'name');
  assert.match(name.message, /déjà utilisé/);
  assert.match(name.message, /majuscules et les accents/);
  assert.equal(C.serverError({ status: 400, code: 'INVALID_DATES' }).field, 'ends_on');
  assert.equal(C.serverError({ status: 400, code: 'INVALID_QUESTIONNAIRE' }).field, 'questionnaire_id');
  assert.match(C.serverError({ status: 400, code: 'INVALID_QUESTIONNAIRE' }).message, /n’est plus publiée|pas valide/);
  assert.equal(C.serverError({ status: 400, code: 'DATES_REQUIRED' }).field, 'starts_on');
  assert.equal(C.serverError({ status: 400, code: 'INVALID_TARGET' }).field, 'target_interviews');
  assert.equal(C.serverError({ status: 400, errors: [{ field: 'name', message: 'name must be 3 to 160 characters' }] }).field, 'name');
  assert.equal(C.serverError({ status: 400, errors: [{ message: 'ends_on is required and must be a date YYYY-MM-DD' }] }).field, 'ends_on');
  assert.equal(C.serverError({ status: 400, errors: [{ field: 'target_interviews', message: 'x' }] }).field, 'target_interviews');
  assert.equal(C.serverError({ status: 400, errors: [] }).field, undefined);
  assert.match(C.serverError({ status: 401 }).message, /session a expiré/);
  assert.match(C.serverError({ status: 403 }).message, /Accès refusé/);
  assert.match(C.serverError({ status: 429 }).message, /Trop de demandes/);
  assert.match(C.serverError({ status: 500 }).message, /n’a pas été créée/);
  assert.match(C.serverError({ status: 503 }).message, /n’a pas été créée/);
  // Réseau : on ne prétend pas que rien n'a été créé (la réponse a pu se perdre).
  const net = C.serverError({ status: 0, message: 'Réseau indisponible.' });
  assert.match(net.message, /Réseau indisponible/);
  assert.match(net.message, /peut-être déjà été créée/);
  assert.equal(net.field, undefined);
});

// ---------------------------------------------------------------- structure fidèle à la maquette
test('page : titres, libellés et textes de la maquette, dans l’ordre', () => {
  const h = read('nouvelle-campagne.html');
  const order = ['<h1>Nouvelle campagne</h1>', 'Configurez une nouvelle campagne de collecte', 'Fil d’Ariane', '>Informations générales<', '>Période de collecte<', '>Questionnaire<', 'Objectif de collecte <span class="opt">(facultatif)</span>'];
  let at = -1;
  for (const t of order) { const i = h.indexOf(t); assert.ok(i > at, `${t} absent ou dans le mauvais ordre`); at = i; }
  for (const t of [
    'Nom de la campagne', 'Saisissez le nom de la campagne', 'Description', 'Décrivez brièvement l’objectif et le périmètre de la campagne',
    'Date de début', 'Date de fin', 'Questionnaire publié à associer', 'Nombre d’entretiens souhaité', 'Ex. : 2 000',
    'Vous pourrez le définir ou le modifier selon les règles de la campagne.',
    'La campagne sera créée en brouillon. Son activation sera une action séparée.', '>Annuler<', 'Enregistrer comme brouillon',
  ]) assert.ok(h.includes(t), t);
  assert.equal((h.match(/class="req"/g) || []).length, 4, 'quatre champs obligatoires marqués *');
  assert.match(h, /<span class="wm-tag">Survey<\/span>/);
  assert.match(h, /logo-officiel-sengp\.webp/);
  assert.match(h, /<a class="nav-item is-active" href="campagnes\.html" aria-current="page">/);
  assert.equal((h.match(/aria-current="page"/g) || []).length, 2, 'menu Campagnes + dernier élément du fil d’Ariane');
});

test('fil d’Ariane et Annuler reviennent à la liste des campagnes', () => {
  const h = read('nouvelle-campagne.html');
  assert.match(h, /<li><a href="campagnes\.html">Campagnes<\/a><\/li>/);
  assert.match(h, /<a id="cancel" class="btn-cancel" href="campagnes\.html">Annuler<\/a>/);
  assert.match(h, /<a id="back-list" class="btn-orange" href="campagnes\.html">/);
  assert.match(h, /<a href="admin\.html" aria-label="Tableau de bord">/);
});

test('accès : réservée à l’administrateur, protégée par le garde, formulaire sans validation native ni script en ligne', () => {
  const h = read('nouvelle-campagne.html');
  assert.ok(h.includes('data-roles="survey_admin"'));
  assert.ok(h.indexOf('js/guard.js') > h.indexOf('js/session.js'));
  assert.match(h, /<form id="form" class="form-card" novalidate/);
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(h) && !/\sstyle\s*=/i.test(h) && !/\son[a-z]+\s*=/i.test(h));
  assert.match(h, /name="robots" content="noindex/);
  for (const id of ['f-name', 'f-description', 'f-start', 'f-end', 'f-questionnaire', 'f-target']) {
    assert.match(h, new RegExp(`<label[^>]*for="${id}"`), `${id} : libellé associé`);
  }
  for (const f of ['name', 'description', 'starts_on', 'ends_on', 'questionnaire_id', 'target_interviews']) assert.match(h, new RegExp(`id="err-${f}"`));
  assert.match(h, /id="form-error"[^>]*role="alert"/);
  assert.match(h, /id="done"[^>]*role="status"/);
  assert.match(h, /id="f-start"[^>]*type="date"|type="date"[^>]*id="f-start"|id="f-start" class="finput has-ic" type="date"/);
});

test('invariants côté page : toujours un brouillon, aucune activation, aucune affectation, appels limités', () => {
  const js = read('js/nouvelle-campagne.js');
  const calls = [...js.matchAll(/SurveyApi\.(\w+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(calls)].sort(), ['createCampaign', 'publishedQuestionnaires']);
  assert.ok(!/status:|\/status|activate|active|supervisor|investigator|affect/i.test(js.replace(/\/\*[\s\S]*?\*\//g, '')), 'aucun statut, activation ni affectation dans le code de la page');
  const api = read('js/api.js');
  // Phase 4.1 : le même appel POST /campaigns, avec la clé d'idempotence en en-tête (voir campaign-idempotency.test.js).
  assert.match(api, /createCampaign: function \(payload, key\) \{\s*return request\('POST', '\/campaigns', payload, true, key \? \{ 'Idempotency-Key': key \} : undefined\);\s*\}/);
  assert.match(api, /publishedQuestionnaires: function \(\) \{ return request\('GET', '\/questionnaires\/published'\); \}/);
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/.test(js));
  assert.ok(!/\.\.\/frontend|\.\.\/website|sengp\.vercel\.app/.test(js + read('nouvelle-campagne.html')));
});

test('double soumission, états et affichage des versions : garde-fous présents', () => {
  const js = read('js/nouvelle-campagne.js');
  assert.match(js, /if \(state\.submitting \|\| state\.done\) return;/);
  assert.match(js, /\$\('save'\)\.disabled = !ready/);
  assert.match(js, /aria-busy/);
  assert.match(js, /Enregistrement…/);
  assert.match(js, /e\.preventDefault\(\);/);
  // Versions : jamais de présélection de la plus récente ; une seule version = sélectionnée visiblement ; états explicites.
  assert.match(js, /if \(list\.length > 1\) sel\.appendChild\(new Option\('Sélectionnez une version publiée', ''\)\)/);
  assert.match(js, /if \(list\.length === 1\) sel\.value = list\[0\]\.id/);
  assert.ok(!/sort\(|reverse\(|\[0\]\.id[^;]*version/.test(js.replace("list[0].id", '')), 'aucun tri ni choix implicite par version');
  assert.match(js, /Aucun questionnaire publié n’est disponible/);
  assert.match(js, /Impossible de charger les versions publiées/);
  assert.match(js, /Chargement des versions…/);
  assert.match(js, /load: 'loading'/);
  assert.match(js, /a été enregistrée en brouillon/);
});

test('responsive et style : sections en cartes, une colonne sous 900 px, boutons pleine largeur sur mobile', () => {
  const css = read('css/admin.css');
  assert.match(css, /\.form-card \{[^}]*border-radius: 22px/);
  assert.match(css, /\.fgrid \{[^}]*grid-template-columns: minmax\(0, 1fr\) minmax\(0, 1\.25fr\)/);
  assert.match(css, /@media \(max-width: 899px\) \{\s*\.fgrid \{ grid-template-columns: 1fr/);
  assert.match(css, /\.foot-btns \.btn-orange, \.foot-btns \.btn-cancel \{ width: 100%/);
  assert.match(css, /\.ver-badge/);
  assert.match(css, /\.finput\[aria-invalid="true"\]/);
  assert.ok(!/url\(['"]?https?:/.test(css));
});

test('service worker : la page et son script sont précachés ; la liste mène bien au formulaire', () => {
  const sw = read('sw.js');
  for (const f of ['nouvelle-campagne.html', 'js/nouvelle-campagne.js']) assert.ok(sw.includes(`'${f}'`), f);
  assert.match(read('campagnes.html'), /href="nouvelle-campagne\.html"/);
  assert.ok(fs.existsSync(path.join(root, '..', 'docs', 'survey', 'design', 'phase3', 'new-campaign-reference.png')));
});
