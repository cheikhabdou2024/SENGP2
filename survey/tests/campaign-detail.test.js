'use strict';
/* Détail d'une campagne (phase 3.4) : modèle d'affichage, saisie de l'objectif, messages d'erreur, et comportement réel du
 * script de la page exécuté avec un DOM simulé (chargement, introuvable, erreur, lecture seule, modification, double soumission). */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = path.resolve(__dirname, '..', 'src');
const read = (f) => fs.readFileSync(path.join(src, f), 'utf8');
global.window = undefined;
const D = require(path.join(src, 'js', 'dashboard.js'));
globalThis.SurveyDashboard = D;
const C = require(path.join(src, 'js', 'campaigns.js'));

const ID = '3f2b8c1e-5d4a-4b6f-9a7e-1c2d3e4f5a6b';
const base = (over = {}) => ({
  id: ID, name: 'Campagne de test', description: 'Une description', status: 'draft', starts_on: '2026-03-01', ends_on: '2026-03-31',
  created_at: '2026-02-01T10:00:00Z', questionnaire: { id: 'q-1', version: 3, title: 'Questionnaire X', status: 'published' },
  target_interviews: 400, target_editable: true, interviews: 100, progress_percent: 25, ...over,
});

// ------------------------------------------------------------------ fonctions pures
test('progression : pourcentage réel, barre plafonnée, jamais de pourcentage sans objectif', () => {
  const p = C.progressView(100, 400);
  assert.equal(p.percent, 25); assert.equal(p.label, '25 %'); assert.equal(p.bar, 25); assert.match(p.detail, /sur/);
  const over = C.progressView(500, 400);
  assert.equal(over.percent, 125); assert.equal(over.bar, 100); assert.match(over.detail, /objectif dépassé/); assert.equal(over.label, '125 %');
  const none = C.progressView(12, null);
  assert.equal(none.defined, false); assert.equal(none.percent, null); assert.equal(none.label, 'Objectif non défini'); assert.equal(none.bar, 0);
  assert.match(none.detail, /12 entretiens soumis/);
  assert.equal(C.progressView(0, 400).percent, 0);
  assert.equal(C.progressView(1, null).detail, '1 entretien soumis');
  assert.equal(C.progressView(5, 0).defined, false);
});

test('modèle de détail : valeurs réelles, dates françaises, version exacte du questionnaire', () => {
  const v = C.detailView(base());
  assert.equal(v.start, '01 mars 2026'); assert.equal(v.end, '31 mars 2026');
  assert.equal(v.questionnaire.title, 'Questionnaire X'); assert.equal(v.questionnaire.version, 'V3');
  assert.match(v.questionnaire.note, /Version publiée/);
  assert.equal(v.editable, true); assert.equal(v.hasTarget, true); assert.equal(v.interviews, '100');
  const empty = C.detailView(base({ interviews: 0, target_interviews: null, progress_percent: null, starts_on: null, ends_on: null, description: null }));
  assert.equal(empty.interviews, '0'); assert.equal(empty.hasInterviews, false); assert.equal(empty.target, 'Objectif non défini');
  assert.equal(empty.start, 'À définir'); assert.equal(empty.description, 'Aucune description.');
  assert.equal(C.detailView(base({ questionnaire: null })).questionnaire, null);
});

test('lecture seule : campagne active ou terminée, ou verrouillée par le serveur', () => {
  for (const status of ['active', 'closed']) {
    const v = C.detailView(base({ status, target_editable: false }));
    assert.equal(v.editable, false); assert.match(v.targetNote, /verrouillé/);
  }
  // Même si un champ était incohérent, le statut prime : jamais modifiable hors brouillon.
  assert.equal(C.detailView(base({ status: 'active', target_editable: true })).editable, false);
  assert.equal(C.detailView(base({ status: 'draft', target_editable: false })).editable, false);
});

test('saisie de l’objectif : entier positif, vide = retirer, le reste est refusé', () => {
  assert.deepEqual(C.parseTarget('1200'), { ok: true, value: 1200 });
  assert.deepEqual(C.parseTarget(' 15 '), { ok: true, value: 15 });
  assert.deepEqual(C.parseTarget(''), { ok: true, value: null });
  assert.deepEqual(C.parseTarget('   '), { ok: true, value: null });
  assert.deepEqual(C.parseTarget('2147483647'), { ok: true, value: 2147483647 });
  for (const bad of ['0', '-3', '1.5', '1e3', 'abc', '12abc', '2147483648', '+5']) assert.equal(C.parseTarget(bad).ok, false, bad);
  assert.equal(C.parseTarget('', true).ok, false);
  assert.match(C.parseTarget('0').error, /entier positif/);
});

test('messages d’erreur : verrouillé, introuvable, réseau, droits, serveur', () => {
  assert.match(C.targetError({ status: 409, code: 'TARGET_LOCKED' }), /verrouillé/);
  assert.match(C.targetError({ status: 0 }), /Réseau indisponible.*pas été modifié/);
  assert.match(C.targetError({ status: 404 }), /n’existe plus/);
  assert.match(C.targetError({ status: 400 }), /entier positif/);
  assert.match(C.targetError({ status: 403 }), /administrateur/);
  assert.match(C.targetError({ status: 500 }), /pas été modifié/);
  assert.equal(C.loadError({ status: 404 }).kind, 'notfound');
  assert.equal(C.loadError({ status: 500 }).kind, 'error');
  assert.equal(C.loadError({ status: 0 }).kind, 'error');
  assert.equal(C.isUuid(ID), true); assert.equal(C.isUuid("x'><img>"), false); assert.equal(C.isUuid(''), false);
});

// ------------------------------------------------------------------ page : structure statique
test('page de détail : structure, accessibilité, aucune donnée fictive de la maquette', () => {
  const h = read('detail-campagne.html');
  assert.match(h, /data-roles="survey_admin"/);
  assert.match(h, /<title>Détail de la campagne · SEN GP Enquête<\/title>/);
  assert.match(h, /<nav class="crumbs" aria-label="Fil d’Ariane">/);
  assert.match(h, /logo-officiel-sengp\.webp/);
  for (const id of ['load-state', 'load-error', 'retry', 'camp-name', 'kpi-interviews', 'kpi-target', 'kpi-progress', 'kpi-quest', 't-edit', 't-form', 't-input', 't-save', 't-error', 't-saved', 'assoc', 'follow-empty']) assert.match(h, new RegExp(`id="${id}"`), id);
  assert.match(h, /<label class="flabel" for="t-input">/);
  assert.match(h, /id="load-state"[^>]*role="status"/); assert.match(h, /id="t-error"[^>]*role="alert"/);
  assert.match(h, /id="t-edit"[^>]*hidden/); // jamais visible avant de savoir que la campagne est un brouillon
  assert.ok(!/MAQUETTE|DONNÉES ILLUSTRATIVES/i.test(h));
  assert.ok(!/Modifier la campagne/.test(h), 'aucun bouton sans action : la modification générale n’a pas d’écran');
  for (const f of ['detail-campagne.html', 'js/detail-campagne.js']) {
    const t = read(f);
    for (const p of [/Collecte Dakar et régions/, /Voyageurs\s&\smobilisation des GP/, /\b800\b/, /Admin Enquête/, /Version publiée\s*<\/dt>\s*<dd>\s*<span[^>]*>V1/]) assert.ok(!p.test(t), `${f} : ${p}`);
  }
  // Valeurs vides au départ : rien n'est affiché avant la réponse du serveur.
  assert.match(h, /id="kpi-interviews" class="kpi-val"><\/p>/);
  assert.match(h, /<div id="detail" hidden>/);
  assert.ok(fs.readFileSync(path.join(src, 'sw.js'), 'utf8').includes("'detail-campagne.html'"));
  assert.ok(fs.readFileSync(path.join(src, 'sw.js'), 'utf8').includes("'js/detail-campagne.js'"));
});

test('la liste mène au détail : lien « Voir » avec l’identifiant de la campagne', () => {
  const js = read('js/campagnes.js');
  assert.match(js, /view\.href = 'detail-campagne\.html\?id=' \+ encodeURIComponent\(c\.id\)/);
  assert.match(read('js/api.js'), /campaign: function \(id\) \{ return request\('GET', '\/campaigns\/' \+ encodeURIComponent\(id\)\); \}/);
});

// ------------------------------------------------------------------ page : exécution avec un DOM simulé
class Node_ {
  constructor(id) { this.id = id; this.children = []; this.attrs = {}; this.listeners = {}; this._text = ''; this.hidden = false; this.className = ''; this.style = {}; this.value = ''; this.disabled = false; this.readOnly = false; this.validity = { badInput: false }; this.focused = 0; }
  get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text; }
  set textContent(v) { this.children = []; this._text = String(v); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); }
  appendChild(c) { this.children.push(c); return c; }
  removeChild(c) { this.children = this.children.filter((x) => x !== c); }
  get firstChild() { return this.children[0] || null; }
  get lastChild() { return this.children[this.children.length - 1] || null; }
  focus() { this.focused += 1; }
  fire(type, ev = {}) { const e = { type, preventDefault() { this.prevented = true; }, stopPropagation() {}, ...ev }; (this.listeners[type] || []).forEach((f) => f(e)); return e; }
}

function boot({ search = `?id=${ID}`, api }) {
  const html = read('detail-campagne.html');
  const ids = [...html.matchAll(/id="([\w-]+)"/g)].map((m) => m[1]);
  const nodes = {};
  for (const id of ids) nodes[id] = new Node_(id);
  for (const id of ['t-edit', 't-form', 'detail', 'load-error', 'follow-empty', 'follow-data', 'kpi-bar', 't-saved', 't-error', 't-unit']) if (new RegExp(`id="${id}"[^>]*hidden`).test(html) || ['load-error', 'follow-empty', 'follow-data'].includes(id)) nodes[id].hidden = true;
  nodes['t-note'].children = [new Node_('i'), new Node_('s')];
  const doc = {
    title: '',
    getElementById: (id) => nodes[id],
    createElement: (t) => new Node_(t),
    createElementNS: (_ns, t) => new Node_(t),
    createTextNode: (t) => { const n = new Node_('#text'); n._text = t; return n; },
  };
  const sandbox = {
    document: doc, location: { search }, URLSearchParams, console,
    window: { SurveyCampaigns: C, SurveyApi: api },
  };
  vm.runInNewContext(read('js/detail-campagne.js'), sandbox);
  return { nodes, doc };
}
const tick = () => new Promise((r) => setImmediate(r));
const ok = (data) => Promise.resolve({ ok: true, status: 200, data });
const fail = (status, code) => Promise.resolve({ ok: false, status, code });

test('page : chargement puis affichage des données réelles', async () => {
  let resolve; const pending = new Promise((r) => { resolve = r; });
  const { nodes, doc } = boot({ api: { campaign: () => pending } });
  assert.equal(nodes['load-state'].hidden, false); assert.equal(nodes.detail.hidden, true);
  resolve({ ok: true, status: 200, data: base() }); await tick();
  assert.equal(nodes.detail.hidden, false); assert.equal(nodes['load-state'].hidden, true);
  assert.equal(nodes['camp-name'].textContent, 'Campagne de test');
  assert.equal(nodes['kpi-interviews'].textContent, '100'); assert.equal(nodes['kpi-target'].textContent, '400');
  assert.equal(nodes['kpi-progress'].textContent, '25 %'); assert.equal(nodes['kpi-bar-fill'].style.width, '25%');
  assert.equal(nodes['i-start'].textContent, '01 mars 2026'); assert.equal(nodes['i-version'].textContent, 'V3');
  assert.equal(nodes['i-quest'].textContent, 'Questionnaire X');
  assert.equal(nodes['t-edit'].hidden, false); assert.equal(nodes['follow-data'].hidden, false); assert.equal(nodes['follow-empty'].hidden, true);
  assert.equal(doc.title, 'Campagne de test · SEN GP Enquête');
});

test('page : une valeur dynamique n’est jamais interprétée comme du HTML', async () => {
  const evil = '<img src=x onerror=alert(1)>';
  const { nodes } = boot({ api: { campaign: () => ok(base({ name: evil, description: evil, questionnaire: { id: 'q', version: 1, title: evil, status: 'published' } })) } });
  await tick();
  assert.equal(nodes['camp-name'].textContent, evil); assert.equal(nodes['i-quest'].textContent, evil);
  assert.ok(!/innerHTML|insertAdjacentHTML|document\.write|outerHTML/.test(read('js/detail-campagne.js')));
});

test('page : campagne vide (zéro entretien, objectif absent)', async () => {
  const { nodes } = boot({ api: { campaign: () => ok(base({ interviews: 0, target_interviews: null, progress_percent: null })) } });
  await tick();
  assert.equal(nodes['kpi-interviews'].textContent, '0'); assert.equal(nodes['kpi-target'].textContent, 'Objectif non défini');
  assert.equal(nodes['kpi-progress'].textContent, 'Objectif non défini'); assert.equal(nodes['kpi-bar'].hidden, true);
  assert.equal(nodes['follow-empty'].hidden, false); assert.equal(nodes['t-value'].textContent, 'Objectif non défini');
});

test('page : introuvable, identifiant invalide, erreur serveur avec nouvel essai', async () => {
  let calls = 0;
  const a = boot({ api: { campaign: () => { calls += 1; return fail(404); } } }); await tick();
  assert.equal(a.nodes['load-error'].hidden, false); assert.match(a.nodes['load-error-text'].textContent, /introuvable/); assert.equal(a.nodes.retry.hidden, true);
  assert.equal(a.nodes.detail.hidden, true);
  const b = boot({ search: "?id=abc'><script>", api: { campaign: () => { calls += 1; return ok(base()); } } }); await tick();
  assert.equal(calls, 1, 'aucun appel réseau pour un identifiant invalide');
  assert.equal(b.nodes['load-error'].hidden, false);
  let n = 0;
  const c = boot({ api: { campaign: () => (++n === 1 ? fail(500) : ok(base())) } }); await tick();
  assert.match(c.nodes['load-error-text'].textContent, /erreur du serveur/); assert.equal(c.nodes.retry.hidden, false);
  c.nodes.retry.fire('click'); await tick();
  assert.equal(c.nodes.detail.hidden, false); assert.equal(c.nodes['load-error'].hidden, true);
  const d = boot({ api: { campaign: () => fail(0) } }); await tick();
  assert.match(d.nodes['load-error-text'].textContent, /Réseau indisponible/);
});

test('page : campagne active ou terminée → objectif en lecture seule, aucun bouton, explication du verrouillage', async () => {
  for (const status of ['active', 'closed']) {
    const { nodes } = boot({ api: { campaign: () => ok(base({ status, target_editable: false })) } }); await tick();
    assert.equal(nodes['t-edit'].hidden, true, status); assert.equal(nodes['t-form'].hidden, true);
    assert.match(nodes['t-note'].lastChild.textContent, /verrouillé/);
    assert.equal(nodes['t-value'].textContent, '400');
  }
});

test('page : modification de l’objectif d’un brouillon (validation, envoi, rafraîchissement des indicateurs)', async () => {
  const sent = [];
  const api = {
    campaign: () => ok(base()),
    updateCampaignTarget: (id, v) => { sent.push([id, v]); return ok(base({ target_interviews: v, progress_percent: v ? Math.round(10000 / v) : null })); },
  };
  const { nodes } = boot({ api }); await tick();
  nodes['t-edit'].fire('click');
  assert.equal(nodes['t-form'].hidden, false); assert.equal(nodes['t-input'].value, '400'); assert.ok(nodes['t-input'].focused > 0);
  // Valeur invalide : message, aucun appel.
  nodes['t-input'].value = '0'; nodes['t-form'].fire('submit');
  assert.equal(nodes['t-error'].hidden, false); assert.match(nodes['t-error'].textContent, /entier positif/); assert.equal(sent.length, 0);
  nodes['t-input'].validity.badInput = true; nodes['t-input'].value = ''; nodes['t-form'].fire('submit');
  assert.equal(sent.length, 0); nodes['t-input'].validity.badInput = false;
  // Valeur valide.
  nodes['t-input'].value = '1000'; nodes['t-form'].fire('submit'); await tick();
  assert.deepEqual(sent, [[ID, 1000]]);
  assert.equal(nodes['kpi-target'].textContent, C.formatInt(1000)); assert.equal(nodes['kpi-progress'].textContent, '10 %');
  assert.equal(nodes['t-form'].hidden, true); assert.equal(nodes['t-saved'].hidden, false); assert.match(nodes['t-saved'].textContent, /enregistré/);
  // Retrait de l'objectif (champ vide) → null.
  nodes['t-edit'].fire('click'); nodes['t-input'].value = ''; nodes['t-form'].fire('submit'); await tick();
  assert.deepEqual(sent[1], [ID, null]);
  assert.equal(nodes['kpi-target'].textContent, 'Objectif non défini'); assert.match(nodes['t-saved'].textContent, /retiré/);
  // Valeur inchangée : aucun appel superflu.
  nodes['t-edit'].fire('click'); nodes['t-input'].value = ''; nodes['t-form'].fire('submit'); await tick();
  assert.equal(sent.length, 2); assert.match(nodes['t-saved'].textContent, /Aucun changement/);
});

test('page : double soumission impossible pendant l’enregistrement, bouton désactivé', async () => {
  let release; let calls = 0;
  const api = { campaign: () => ok(base()), updateCampaignTarget: () => { calls += 1; return new Promise((r) => { release = r; }); } };
  const { nodes } = boot({ api }); await tick();
  nodes['t-edit'].fire('click'); nodes['t-input'].value = '900';
  nodes['t-form'].fire('submit'); nodes['t-form'].fire('submit'); nodes['t-form'].fire('submit');
  assert.equal(calls, 1); assert.equal(nodes['t-save'].disabled, true); assert.equal(nodes['t-save-label'].textContent, 'Enregistrement…');
  nodes['t-cancel'].fire('click'); assert.equal(nodes['t-form'].hidden, false, 'ne se ferme pas pendant l’envoi');
  release({ ok: true, status: 200, data: base({ target_interviews: 900, progress_percent: 11 }) }); await tick();
  assert.equal(nodes['t-save'].disabled, false); assert.equal(nodes['t-form'].hidden, true);
});

test('page : refus du serveur (verrouillé, erreur) → message clair, valeur affichée inchangée', async () => {
  const err = boot({ api: { campaign: () => ok(base()), updateCampaignTarget: () => fail(500) } }); await tick();
  err.nodes['t-edit'].fire('click'); err.nodes['t-input'].value = '900'; err.nodes['t-form'].fire('submit'); await tick();
  assert.match(err.nodes['t-error'].textContent, /pas été modifié/); assert.equal(err.nodes['t-form'].hidden, false);
  assert.equal(err.nodes['kpi-target'].textContent, '400');
  // Campagne activée entre-temps : le serveur répond 409, la page recharge l'état réel et passe en lecture seule.
  let active = false;
  const lock = boot({ api: { campaign: () => ok(base(active ? { status: 'active', target_editable: false } : {})), updateCampaignTarget: () => { active = true; return fail(409, 'TARGET_LOCKED'); } } }); await tick();
  lock.nodes['t-edit'].fire('click'); lock.nodes['t-input'].value = '900'; lock.nodes['t-form'].fire('submit'); await tick(); await tick();
  assert.equal(lock.nodes['t-edit'].hidden, true); assert.equal(lock.nodes['t-form'].hidden, true);
  assert.match(lock.nodes['t-saved'].textContent, /verrouillé/); assert.equal(lock.nodes['kpi-target'].textContent, '400');
});

test('page : Échap ferme le formulaire et rend le focus au bouton', async () => {
  const { nodes } = boot({ api: { campaign: () => ok(base()) } }); await tick();
  nodes['t-edit'].fire('click');
  nodes['t-form'].fire('keydown', { key: 'Escape' });
  assert.equal(nodes['t-form'].hidden, true); assert.equal(nodes['t-edit'].hidden, false); assert.ok(nodes['t-edit'].focused > 0);
});
