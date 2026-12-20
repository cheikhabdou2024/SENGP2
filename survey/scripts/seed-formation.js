#!/usr/bin/env node
/**
 * Données SYNTHÉTIQUES de l'environnement de FORMATION, créées par l'API (aucun accès direct à la base).
 *
 * Garde-fous :
 *  - le script ne se connecte qu'avec le compte `admin@formation.invalid` : cette adresse n'existe pas en production (l'administrateur réel y a une
 *    adresse réelle), donc le script ne peut rien faire sur l'environnement réel ;
 *  - tous les comptes créés utilisent le domaine `formation.invalid` ; les répondants portent la mention « (formation) ».
 *
 * Usage :
 *   FORMATION_API=https://<id>.us-east-1.awsapprunner.com FORMATION_ADMIN_PASSWORD=... FORMATION_USER_PASSWORD=... node survey/scripts/seed-formation.js
 *   Facultatif : INTERVIEWS_PER_INVESTIGATOR (défaut 8), FORMATION_ADMIN_NEW_PASSWORD (si le compte exige un changement de mot de passe).
 * Idempotence : relancer sur une base déjà remplie échoue proprement (comptes existants) ; réinitialiser d'abord (survey:reset-formation).
 */
'use strict';
const crypto = require('node:crypto');

const API = (process.env.FORMATION_API || '').replace(/\/+$/, '') + '/api/v1/survey';
const ADMIN = 'admin@formation.invalid';
const PER_INV = parseInt(process.env.INTERVIEWS_PER_INVESTIGATOR || '8', 10);
const need = (n) => { if (!process.env[n]) { console.error(`${n} is required`); process.exit(1); } return process.env[n]; };
if (!/^(https:\/\/[a-z0-9]{10}\.us-east-1\.awsapprunner\.com|http:\/\/127\.0\.0\.1:\d{2,5})$/.test(process.env.FORMATION_API || '')) { console.error('FORMATION_API must be the App Runner origin (or a local test server)'); process.exit(1); }
const ADMIN_PW = need('FORMATION_ADMIN_PASSWORD');
const USER_PW = need('FORMATION_USER_PASSWORD');
/** Mot de passe définitif des enquêteurs (leurs entretiens simulés exigent une session). Les superviseurs restent au mot de passe provisoire : le premier changement fait partie de la formation. */
const FINAL_PW = need('FORMATION_USER_FINAL_PASSWORD');

async function call(method, path, token, body) {
  const res = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null; try { json = await res.json(); } catch { /* corps vide */ }
  return { status: res.status, ok: res.ok, data: json && json.data, body: json };
}
const must = (r, what) => { if (!r.ok) { console.error(`FAILED: ${what} (${r.status}) ${JSON.stringify(r.body && (r.body.code || r.body.message))}`); process.exit(1); } return r.data; };
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const chance = (p) => Math.random() < p;

/** Se connecte ; si le compte exige un changement de mot de passe, le change vers `newPassword` (propre à chaque type de compte). */
async function login(email, password, newPassword) {
  let r = await call('POST', '/auth/login', null, { email, password });
  if (!r.ok) must(r, `login ${email}`);
  let token = r.data.token;
  if (r.data.account && r.data.account.must_change_password) {
    const next = newPassword || password + 'x';
    must(await call('POST', '/auth/change-password', token, { current_password: password, new_password: next }), 'change-password');
    r = await call('POST', '/auth/login', null, { email, password: next });
    token = must(r, 'login after change').token;
  }
  return token;
}

const FIRST = ['Awa', 'Moussa', 'Fatou', 'Ibrahima', 'Aminata', 'Cheikh', 'Khady', 'Ousmane', 'Mariama', 'Abdou', 'Sokhna', 'Modou'];
const LAST = ['Diop', 'Ndiaye', 'Sow', 'Fall', 'Ba', 'Sarr', 'Gueye', 'Diallo', 'Faye', 'Mbaye', 'Cissé', 'Thiam'];
const NO_TEXT = (o) => o.value !== 'autre' && o.value !== 'autre_pays';

/** Réponses plausibles : choix aléatoires (sauf « Autre », qui exige une précision), questions facultatives parfois omises, conditions respectées. */
function fakeAnswers(def) {
  const answers = {};
  for (const section of def.sections) {
    for (const q of section.questions) {
      if (['q6', 'q7', 'q8'].includes(q.id) && !(answers.q5 && answers.q5.selected[0] === 'oui')) continue;
      if (!q.required && chance(0.25)) continue;
      const options = (q.options || []).filter(NO_TEXT);
      if (!options.length) continue;
      const n = q.type === 'multiple' ? 1 + Math.floor(Math.random() * Math.min(2, options.length)) : 1;
      const chosen = [];
      while (chosen.length < n) { const o = pick(options).value; if (!chosen.includes(o)) chosen.push(o); }
      answers[q.id] = { selected: chosen };
    }
  }
  return answers;
}

/** Réponses « toujours la première option » (pour montrer le signalement automatique de réponses en ligne droite). */
function firstOptionAnswers(def) {
  const answers = {};
  for (const section of def.sections) for (const q of section.questions) {
    if (['q6', 'q7', 'q8'].includes(q.id) && !(answers.q5 && answers.q5.selected[0] === 'oui')) continue;
    const o = (q.options || []).filter(NO_TEXT)[0];
    if (o) answers[q.id] = { selected: [o.value] };
  }
  return answers;
}

async function main() {
  const admin = await login(ADMIN, ADMIN_PW, process.env.FORMATION_ADMIN_NEW_PASSWORD);
  const zones = {};
  const zone = async (name, parent) => { zones[name] = must(await call('POST', '/zones', admin, { name, ...(parent ? { parent_id: zones[parent] } : {}) }), `zone ${name}`).id; };
  await zone('Dakar'); await zone('Plateau', 'Dakar'); await zone('Médina', 'Dakar'); await zone('Parcelles Assainies', 'Dakar'); await zone('Thiès');

  const supervisors = [];
  for (const [i, name] of ['Awa Ndiaye (formation)', 'Cheikh Sow (formation)'].entries()) {
    supervisors.push(must(await call('POST', '/supervisors', admin, { email: `superviseur${i + 1}@formation.invalid`, full_name: name, password: USER_PW, zone: i ? 'Thiès' : 'Dakar' }), `supervisor ${i + 1}`));
  }
  const investigators = [];
  const places = ['Plateau', 'Plateau', 'Médina', 'Médina', 'Parcelles Assainies', 'Thiès'];
  for (let i = 0; i < 6; i++) {
    investigators.push({ place: places[i], ...must(await call('POST', '/investigators', admin, { email: `enqueteur${i + 1}@formation.invalid`, full_name: `${FIRST[i]} ${LAST[i]} (formation)`, password: USER_PW, supervisor_id: supervisors[i < 4 ? 0 : 1].id, zone: places[i] }), `investigator ${i + 1}`) });
  }

  // Campagne de démonstration : affectations, objectifs par zone, activation, puis entretiens simulés.
  const published = must(await call('GET', '/questionnaires/published', admin), 'published questionnaires');
  const qid = (published.items || published)[0].id;
  const day = (n) => new Date(Date.now() + n * 86400e3).toISOString().slice(0, 10);
  const camp = must(await call('POST', '/campaigns', admin, { name: 'Formation — Enquête voyageurs (simulation)', starts_on: day(-1), ends_on: day(30), questionnaire_id: qid, target_interviews: 60 }), 'campaign').id;
  for (const inv of investigators) must(await call('POST', `/campaigns/${camp}/assignments`, admin, { investigator_id: inv.id, zone_id: zones[inv.place], target_interviews: 10 }), 'assign');
  must(await call('PUT', `/campaigns/${camp}/quotas`, admin, { quotas: [{ zone_id: zones.Plateau, target_interviews: 20 }, { zone_id: zones['Médina'], target_interviews: 20 }, { zone_id: zones['Parcelles Assainies'], target_interviews: 10 }, { zone_id: zones['Thiès'], target_interviews: 10 }] }), 'quotas');
  must(await call('POST', `/campaigns/${camp}/activate`, admin, { consent_validated: true }), 'activate');
  // Campagne laissée en brouillon pour s'exercer : affecter, activer, mettre en pause, clôturer.
  must(await call('POST', '/campaigns', admin, { name: 'Formation — Campagne à piloter (exercice)', starts_on: day(0), ends_on: day(45), questionnaire_id: qid, target_interviews: 30 }), 'draft campaign');

  let total = 0;
  for (const [i, inv] of investigators.entries()) {
    const token = await login(`enqueteur${i + 1}@formation.invalid`, USER_PW, FINAL_PW);
    const active = must(await call('GET', `/questionnaires/active?campaign_id=${camp}`, token), 'questionnaire');
    for (let k = 0; k < PER_INV; k++) {
      // Cas d'école pour la formation au contrôle qualité : entretiens très courts (6e enquêteur), réponses en ligne droite (4e), doublon (5e).
      const fast = i === 5 && k < 3;
      const straight = i === 3 && k < 2;
      const answers = straight ? firstOptionAnswers(active.definition) : fakeAnswers(active.definition);
      const body = {
        client_uuid: crypto.randomUUID(),
        erasure_reference: `v${active.erasure_key_version}-${crypto.randomBytes(16).toString('hex').match(/.{4}/g).join('-')}`,
        questionnaire_id: active.id, questionnaire_version: active.version, campaign_id: camp,
        consent_given: true, consent_text_version: active.definition.consent.version, language: 'fr',
        started_at: new Date(Date.now() - (fast ? 12e3 : 4 * 60e3)).toISOString(),
        respondent: i === 4 && k < 2 ? { first_name: 'Doublon', last_name: 'Exemple (formation)' } : { first_name: pick(FIRST), last_name: pick(LAST) + ' ' + (i * 100 + k + 1) + ' (formation)' },
        answers,
        contact: answers.q14 && answers.q14.selected[0] === 'oui' ? '+221700000000' : null,
      };
      must(await call('POST', '/responses', token, body), `interview ${i + 1}.${k + 1}`);
      total += 1;
    }
  }
  console.log(JSON.stringify({ zones: Object.keys(zones).length, supervisors: supervisors.length, investigators: investigators.length, interviews: total, campaign: camp }, null, 2));
}

main().catch((e) => { console.error('seed-formation failed:', e.message); process.exit(1); });
