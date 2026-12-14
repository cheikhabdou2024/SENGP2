'use strict';
/* Tests de l'application de l'enquêteur (phase 2) : moteur de questionnaire, déroulement de l'entretien,
 * absence de questions codées en dur, charte graphique. Lancer : npm test (depuis survey/). */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const src = path.join(root, 'src');
const backend = path.resolve(root, '..', 'backend');
const read = (p) => fs.readFileSync(p, 'utf8');
const def = JSON.parse(read(path.join(backend, 'src', 'survey', 'questionnaire', 'v1.json')));
const fixture = JSON.parse(read(path.join(backend, 'tests-survey', 'fixtures', 'survey-conformance.json')));

const Engine = require(path.join(src, 'js', 'engine.js'));
const Flow = require(path.join(src, 'js', 'flow.js'));

const resolve = (v) => (v && typeof v === 'object' && '$repeat' in v ? String(v.$repeat).repeat(v.times) : v);
function build(c) {
  const respondent = { ...fixture.base.respondent };
  for (const [k, v] of Object.entries(c.respondent_set || {})) respondent[k] = resolve(v);
  const answers = JSON.parse(JSON.stringify(fixture.base.answers));
  for (const [k, v] of Object.entries(c.answers_set || {})) answers[k] = v;
  for (const k of c.answers_unset || []) delete answers[k];
  return { respondent, answers, contact: c.contact !== undefined ? c.contact : fixture.base.contact };
}
const baseState = (over = {}) => ({
  respondent: { first_name: 'Awa', last_name: 'Diop' },
  consent: true,
  answers: JSON.parse(JSON.stringify(fixture.base.answers)),
  contact: '',
  ...over,
});

/* ---------- le même moteur que le serveur ---------- */
for (const c of fixture.cases) {
  test(`moteur (cas partagé avec le serveur) : ${c.name}`, () => {
    const input = build(c);
    if (c.visible) assert.deepEqual(Engine.visibleQuestions(def, input.answers).map((q) => q.id), c.visible);
    const { issues } = Engine.validate(def, input);
    assert.deepEqual(issues.map((i) => `${i.field}|${i.code}`).sort(), [...c.issues].sort());
    if (c.contact_visible !== undefined) assert.equal(Engine.contactVisible(def, input.answers), c.contact_visible);
  });
}

test('tous les messages de validation sont en français', () => {
  const codes = ['required', 'invalid_type', 'invalid_option', 'too_many', 'duplicate', 'not_applicable', 'too_long', 'invalid_characters'];
  for (const code of codes) {
    const m = Engine.messageFor(code);
    assert.ok(/[a-zà-ÿ]{3,}/i.test(m) && !/This|Invalid|required\b/.test(m), `${code} : ${m}`);
  }
});

/* ---------- affichage des 14 questions et ordre des sections ---------- */
test('le parcours affiche les 14 questions dans l\'ordre A, B, C quand Q5 = Oui', () => {
  const answers = { q5: { selected: ['oui'] } };
  const steps = Flow.buildSteps(def, answers);
  const questions = steps.filter((s) => s.kind === 'question');
  assert.equal(questions.length, 14);
  assert.deepEqual(questions.map((s) => s.question.number), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
  assert.deepEqual(questions.map((s) => s.section.id), ['A', 'A', 'A', 'A', 'B', 'B', 'B', 'B', 'C', 'C', 'C', 'C', 'C', 'C']);
});

test('le parcours suit le flux demandé : identité, consentement, questions, relecture', () => {
  const steps = Flow.buildSteps(def, {});
  assert.deepEqual(steps.slice(0, 2).map((s) => s.key), ['identity', 'consent']);
  assert.equal(steps[2].key, 'q1');
  assert.equal(steps[steps.length - 1].key, 'review');
});

test('Q6, Q7 et Q8 n\'existent dans le parcours que si Q5 = Oui', () => {
  const ids = (a) => Flow.buildSteps(def, a).map((s) => s.key);
  for (const a of [{}, { q5: { selected: ['non'] } }]) {
    assert.ok(!['q6', 'q7', 'q8'].some((k) => ids(a).includes(k)));
    assert.equal(Flow.nextKey(def, a, 'q5'), 'q9', 'après Q5 on passe directement à Q9');
  }
  const yes = { q5: { selected: ['oui'] } };
  assert.deepEqual(ids(yes).filter((k) => ['q6', 'q7', 'q8'].includes(k)), ['q6', 'q7', 'q8']);
  assert.equal(Flow.nextKey(def, yes, 'q5'), 'q6');
  assert.equal(Flow.nextKey(def, yes, 'q8'), 'q9');
  assert.equal(Flow.prevKey(def, yes, 'q9'), 'q8');
  assert.equal(Flow.prevKey(def, { q5: { selected: ['non'] } }, 'q9'), 'q5');
});

test('navigation : Retour et Suivant sont bornés aux extrémités', () => {
  assert.equal(Flow.prevKey(def, {}, 'identity'), 'identity');
  assert.equal(Flow.nextKey(def, {}, 'review'), 'review');
  assert.equal(Flow.nextKey(def, {}, 'identity'), 'consent');
  assert.equal(Flow.nextKey(def, {}, 'consent'), 'q1');
  assert.equal(Flow.nextKey(def, {}, 'q14'), 'review');
});

test('la progression avance de 1 à N et s\'adapte aux questions masquées', () => {
  const no = { q5: { selected: ['non'] } };
  const yes = { q5: { selected: ['oui'] } };
  assert.deepEqual(Flow.progress(def, no, 'identity'), { current: 1, total: 14, percent: 7 });
  assert.equal(Flow.progress(def, yes, 'identity').total, 17);
  assert.equal(Flow.progress(def, no, 'review').percent, 100);
});

/* ---------- consentement, obligatoire / facultatif ---------- */
test('le consentement est obligatoire pour quitter l\'écran de consentement', () => {
  assert.equal(Flow.stepIssues(def, baseState({ consent: false }), 'consent').length, 1);
  assert.equal(Flow.stepIssues(def, baseState({ consent: true }), 'consent').length, 0);
  assert.equal(Flow.stepIssues(def, baseState({ consent: undefined }), 'consent').length, 1);
});

test('le prénom et le nom sont obligatoires', () => {
  const s = baseState({ respondent: { first_name: ' ', last_name: '' } });
  assert.deepEqual(Flow.stepIssues(def, s, 'identity').map((i) => i.field).sort(), ['respondent.first_name', 'respondent.last_name']);
  assert.equal(Flow.stepIssues(def, baseState(), 'identity').length, 0);
});

test('une question obligatoire bloque, une question facultative ou sensible ne bloque jamais', () => {
  const empty = baseState({ answers: {} });
  for (const id of ['q3', 'q4', 'q5', 'q9', 'q11', 'q12', 'q14']) {
    assert.equal(Flow.stepIssues(def, empty, id).length, 1, `${id} doit être obligatoire`);
  }
  for (const id of ['q1', 'q2', 'q10', 'q13']) {
    assert.equal(Flow.stepIssues(def, empty, id).length, 0, `${id} est facultative (question sensible)`);
  }
});

test('Q2 = Autre pays exige la précision, Q3 = Autre ne l\'exige pas', () => {
  assert.equal(Flow.stepIssues(def, baseState({ answers: { q2: { selected: ['autre_pays'] } } }), 'q2').length, 1);
  assert.equal(Flow.stepIssues(def, baseState({ answers: { q2: { selected: ['autre_pays'], text: { autre_pays: 'Italie' } } } }), 'q2').length, 0);
  assert.equal(Flow.stepIssues(def, baseState({ answers: { q3: { selected: ['autre'] } } }), 'q3').length, 0);
});

test('le contact (Q14) n\'est affiché que si la réponse est Oui, et reste facultatif', () => {
  assert.equal(Engine.contactVisible(def, {}), false);
  assert.equal(Engine.contactVisible(def, { q14: { selected: ['non'] } }), false);
  assert.equal(Engine.contactVisible(def, { q14: { selected: ['oui'] } }), true);
  const yes = baseState({ answers: { q14: { selected: ['oui'] } }, contact: '' });
  assert.equal(Flow.stepIssues(def, yes, 'q14').length, 0, 'Oui sans contact : on peut avancer');
});

test('la relecture ramène à la première étape qui bloque', () => {
  const s = baseState({ answers: { ...baseState().answers, q5: { selected: ['oui'] } } });
  assert.equal(Flow.firstBlockingStep(def, s), 'q6');
  assert.equal(Flow.firstBlockingStep(def, baseState()), null);
  assert.equal(Flow.firstBlockingStep(def, baseState({ consent: false })), 'consent');
});

/* ---------- ce qui part vers le serveur ---------- */
test('le corps envoyé retire les réponses masquées, porte la version et ne contient aucune identité d\'enquêteur', () => {
  const q = { id: '11111111-1111-4111-8111-111111111111', version: 1 };
  const s = baseState({ answers: { ...baseState().answers, q6: { selected: ['souvent'] }, q7: { selected: ['documents'] } }, contact: '+221771234567' });
  const body = Flow.buildPayload(def, q, s, '22222222-2222-4222-8222-222222222222');
  assert.equal(body.questionnaire_id, q.id);
  assert.equal(body.questionnaire_version, 1);
  assert.equal(body.consent_given, true);
  assert.equal(body.consent_text_version, 'consent-v1');
  assert.equal(body.answers.q6, undefined, 'Q5 = Non : Q6 retirée');
  assert.equal(body.answers.q7, undefined);
  assert.equal(body.contact, '', 'Q14 = Non : aucun contact envoyé');
  for (const k of Object.keys(body)) assert.ok(!/investigator|enqu[eê]teur|user|created_by/i.test(k), `champ interdit : ${k}`);
  const withContact = Flow.buildPayload(def, q, baseState({ answers: { ...baseState().answers, q14: { selected: ['oui'] } }, contact: ' +221771234567 ' }), 'x');
  assert.equal(withContact.contact, ' +221771234567 ');
  assert.deepEqual(Engine.validate(def, { respondent: withContact.respondent, answers: withContact.answers, contact: withContact.contact }).issues, []);
});

test('un entretien complet valide produit un corps accepté par le moteur', () => {
  const s = baseState();
  const body = Flow.buildPayload(def, { id: 'a', version: 1 }, s, 'u');
  assert.deepEqual(Engine.validate(def, body).issues, []);
});

/* ---------- source unique des questions ---------- */
test('aucune question n\'est écrite dans les fichiers de l\'application : tout vient du schéma versionné', () => {
  const files = ['js/entretien.js', 'js/flow.js', 'js/engine.js', 'entretien.html', 'enqueteur.html', 'js/tableau.js'];
  const labels = def.sections.flatMap((s) => s.questions.map((q) => q.label)).concat(def.sections.flatMap((s) => s.questions.flatMap((q) => q.options.map((o) => o.label))));
  for (const f of files) {
    const t = read(path.join(src, f));
    for (const l of labels.filter((x) => x.length > 14)) assert.ok(!t.includes(l), `${f} contient le libellé « ${l} »`);
  }
});

test('l\'écran d\'entretien ne demande jamais l\'identité de l\'enquêteur', () => {
  const t = read(path.join(src, 'entretien.html')) + read(path.join(src, 'js', 'entretien.js'));
  assert.ok(!/investigator_id|id de l'enqu|votre nom|identifiant de l'enqu/i.test(t));
  assert.match(read(path.join(src, 'js', 'flow.js')), /enquêteur absent \(il vient du jeton\)/);
});

/* ---------- charte graphique et ergonomie mobile ---------- */
test('charte : fond marine, accents orange et turquoise, Inter servie par le site', () => {
  const css = read(path.join(src, 'css', 'survey.css'));
  assert.match(css, /--navy:\s*#0b1730/i);
  assert.match(css, /--orange:\s*#ff8b2e/i);
  assert.match(css, /--teal:\s*#12d6c5/i);
  assert.match(css, /font-family:\s*'Inter'/);
  assert.match(css, /@font-face[\s\S]*inter-latin-wght-normal\.woff2/);
  const font = fs.readFileSync(path.join(src, 'fonts', 'inter-latin-wght-normal.woff2'));
  assert.equal(font.slice(0, 4).toString(), 'wOF2');
  assert.ok(fs.existsSync(path.join(src, 'fonts', 'OFL.txt')), 'licence de la police');
  assert.ok(!/fonts\.googleapis|fonts\.gstatic/.test(css), 'aucune police externe (CSP)');
});

test('cibles tactiles d\'au moins 48 px, navigation Retour / Suivant visible, lisibilité', () => {
  const css = read(path.join(src, 'css', 'survey.css'));
  const tap = Number(/--tap:\s*(\d+)px/.exec(css)[1]);
  assert.ok(tap >= 48, `cible tactile ${tap}px`);
  assert.ok(Number(/\.opt \.face\s*\{[^}]*min-height:\s*(\d+)px/.exec(css)[1]) >= 56);
  assert.ok(Number(/\.question\s*\{[^}]*font-size:\s*(\d+)px/.exec(css)[1]) >= 24, 'question lisible');
  assert.match(css, /\.ivnav\s*\{[^}]*position:\s*sticky/, 'barre de navigation toujours visible');
  assert.match(css, /safe-area-inset-bottom/);
  assert.match(css, /@media \(min-width:\s*720px\)/, 'disposition tablette');
  const html = read(path.join(src, 'entretien.html'));
  for (const id of ['prev', 'next', 'quit', 'bar', 'stage']) assert.ok(html.includes(`id="${id}"`), `#${id} manquant`);
  assert.match(html, /<progress id="bar"/);
});

test('l\'écran d\'entretien est réservé aux enquêteurs et le tableau de bord y mène', () => {
  assert.match(read(path.join(src, 'entretien.html')), /data-roles="investigator"/);
  assert.match(read(path.join(src, 'enqueteur.html')), /href="entretien\.html"/);
});
