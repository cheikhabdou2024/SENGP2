import fs from 'fs';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import path from 'path';
import { createAccount } from '../../src/survey/accounts.service';
import { SurveyRole } from '../../src/survey/permissions';
import { adminPool, api, appUrl } from './harness';

/** Utilitaires communs des tests d'intégration Survey (le harness lui-même n'est pas modifié). */
export const PW = 'Survey-Passw0rd!';
export const API = '/api/v1/survey';

export interface Login {
  id: string;
  token: string;
  email: string;
}

let counter = 0;

/** Crée un compte (service de l'application, rôle `survey_app`) puis ouvre une session par la vraie route de connexion. */
/**
 * `assign: false` : ne pas affecter l'enquêteur. Par défaut, un enquêteur de test est affecté à toutes les campagnes en cours existantes (les tests
 * de collecte n'ont alors rien à préparer) ; les tests de la phase 1 pilotent les affectations eux-mêmes.
 */
export async function mk(role: SurveyRole, opts: { supervisor_id?: string; mustChange?: boolean; zone?: string; assign?: boolean } = {}): Promise<Login> {
  counter += 1;
  const email = `${role}${counter}@survey.test`;
  const a = role === 'survey_admin'
    ? (await adminPool().query(
        `INSERT INTO survey.accounts (email, full_name, password_hash, role) VALUES ($1, $2, $3, 'survey_admin') RETURNING id, email`,
        [email, `Test ${role}`, await bcrypt.hash(PW, Number(process.env.BCRYPT_ROUNDS || 4))]
      )).rows[0]
    : await createAccount(
        { email, full_name: `Test ${role}`, role, password: PW, supervisor_id: opts.supervisor_id, zone: opts.zone },
        null
      );
  // Préparation directe : le rôle applicatif n'a pas besoin de ce droit, le compte de test, si.
  if (!opts.mustChange) await adminPool().query('UPDATE survey.accounts SET must_change_password = FALSE WHERE id = $1', [a.id]);
  if (role === 'investigator' && opts.assign !== false) {
    await adminPool().query(
      `INSERT INTO survey.campaign_assignments (campaign_id, investigator_id) SELECT id, $1 FROM survey.campaigns WHERE status = 'active' ON CONFLICT DO NOTHING`, [a.id]);
  }
  const res = await api().post(`${API}/auth/login`).send({ email, password: PW });
  if (res.status !== 200) throw new Error(`login ${role} failed (${res.status})`);
  return { id: a.id, token: res.body.data.token, email };
}

export const sAuth = (u: { token: string }) => ({ Authorization: `Bearer ${u.token}` });

/** Requête SQL directe via le compte de test (préparation / vérification). */
export const sql = (text: string, params: unknown[] = []) => adminPool().query(text, params);

/** Restaure la connexion applicative (certains tests la retirent pour simuler une panne ou une absence de configuration). */
export const restoreAppEnv = () => {
  process.env.SURVEY_DATABASE_URL = appUrl();
  process.env.SURVEY_JWT_SECRET = 'survey-integration-test-secret-0123456789abcdef';
};

export const conformance = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'survey-conformance.json'), 'utf8'));
export const base = conformance.base;

/** Corps d'un entretien valide (Q5 = Non), prêt à être modifié. */
export function newErasureReference(version = Number(process.env.SURVEY_ERASURE_HMAC_KEY_VERSION || 1)): string {
  const hex = crypto.randomBytes(16).toString('hex');
  return `v${version}-${hex.match(/.{4}/g)!.join('-')}`;
}

export function interviewBody(questionnaireId: string, over: Record<string, any> = {}) {
  return {
    client_uuid: crypto.randomUUID(),
    erasure_reference: newErasureReference(),
    questionnaire_id: questionnaireId,
    questionnaire_version: 1,
    consent_given: true,
    consent_text_version: 'consent-v1',
    language: 'fr',
    respondent: { ...base.respondent },
    answers: JSON.parse(JSON.stringify(base.answers)),
    ...over,
  };
}

/** Une ligne UUID quelconque inexistante. */
export const NIL_UUID = '00000000-0000-4000-8000-000000000000';

/**
 * Variante complète de `mk` : nom, zone, e-mail et statut au choix. Un compte non actif n'ouvre pas de session (jeton vide).
 * Le statut est posé en SQL direct (compte de test).
 */
export async function mkAccount(
  role: SurveyRole,
  opts: { name?: string; zone?: string; supervisor_id?: string; status?: string; email?: string; suffix?: string } = {}
): Promise<Login> {
  counter += 1;
  const email = opts.email || `${role}${counter}@${opts.suffix || 'acc'}.test`;
  // Un administrateur ne peut plus être créé par le rôle applicatif (garde SQL, migration 010) : comme en production, il passe par la connexion privilégiée.
  const a = role === 'survey_admin'
    ? (await adminPool().query(
        `INSERT INTO survey.accounts (email, full_name, password_hash, role, zone) VALUES ($1, $2, $3, 'survey_admin', $4) RETURNING id, email`,
        [email, opts.name || `Compte ${counter}`, await bcrypt.hash(PW, Number(process.env.BCRYPT_ROUNDS || 4)), opts.zone || null]
      )).rows[0]
    : await createAccount(
        { email, full_name: opts.name || `Compte ${counter}`, role, password: PW, zone: opts.zone, supervisor_id: opts.supervisor_id },
        null
      );
  await adminPool().query('UPDATE survey.accounts SET must_change_password = FALSE WHERE id = $1', [a.id]);
  const inactive = !!opts.status && opts.status !== 'active';
  if (inactive) await adminPool().query('UPDATE survey.accounts SET status = $2 WHERE id = $1', [a.id, opts.status]);
  const res = inactive ? null : await api().post(`${API}/auth/login`).send({ email, password: PW });
  if (res && res.status !== 200) throw new Error(`login ${role} failed (${res.status})`);
  return { id: a.id, token: res ? res.body.data.token : '', email };
}
