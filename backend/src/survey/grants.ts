import { ROLE_APP, ROLE_ERASURE } from './config';

/**
 * Matrice de référence des privilèges SQL de Survey. UNE seule source : elle est APPLIQUÉE par le lanceur de migrations et
 * COMPARÉE aux privilèges réels de PostgreSQL par les tests. Une table du schéma `survey` absente de la matrice fait échouer les tests.
 */
export type Privilege = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';

/** Tables métier, propriété de survey_owner. */
export const OWNER_TABLES = [
  'accounts', 'campaigns', 'questionnaires', 'responses', 'answers', 'respondent_identity', 'respondent_contacts',
  'audit_log', 'idempotency_keys', 'erasure_log', 'schema_migrations',
  'zones', 'campaign_assignments', 'campaign_quotas', 'campaign_events', 'response_reviews',
] as const;
/** Tables internes du limiteur, propriété de survey_rate_owner : aucun accès direct pour l'application. */
export const RATE_TABLES = ['rate_events', 'rate_state'] as const;

type Matrix = Record<string, readonly Privilege[]>;

export const APP_PRIVILEGES: Matrix = {
  accounts: ['SELECT', 'INSERT', 'UPDATE'],
  campaigns: ['SELECT', 'INSERT', 'UPDATE'],
  questionnaires: ['SELECT'],
  responses: ['SELECT', 'INSERT'],
  answers: ['SELECT', 'INSERT'],
  respondent_identity: ['SELECT', 'INSERT'],
  respondent_contacts: ['SELECT', 'INSERT'],
  audit_log: ['INSERT'],
  // UPDATE : la création d'une campagne réserve la clé, puis y enregistre le résultat à rejouer dans la même transaction
  // (testé : sans ce droit, l'idempotence de POST /campaigns échoue). Aucune donnée de répondant dans cette table.
  idempotency_keys: ['SELECT', 'INSERT', 'UPDATE'],
  // Phase 1 : referentiel de zones, affectations (fin = UPDATE du statut, jamais DELETE), objectifs par zone, evenements en ajout seul.
  zones: ['SELECT', 'INSERT', 'UPDATE'],
  campaign_assignments: ['SELECT', 'INSERT', 'UPDATE'],
  campaign_quotas: ['SELECT', 'INSERT', 'UPDATE'],
  campaign_events: ['SELECT', 'INSERT'],
  // Phase 3 : revues en AJOUT SEUL (aucun UPDATE ni DELETE pour l'application ; un déclencheur refuse aussi tout UPDATE).
  response_reviews: ['SELECT', 'INSERT'],
};

/** Rôle d'effacement (NOLOGIN) : utilisé uniquement par la CLI administrative, jamais par le processus HTTP. */
export const ERASURE_PRIVILEGES: Matrix = {
  responses: ['SELECT', 'DELETE'],
  answers: ['SELECT', 'DELETE'],
  respondent_identity: ['SELECT', 'DELETE'],
  respondent_contacts: ['SELECT', 'DELETE'],
  audit_log: ['INSERT'],
  // UPDATE : un rejeu après restauration complète le compteur et le résultat de l'entrée existante (aucune donnée personnelle dans cette table).
  erasure_log: ['SELECT', 'INSERT', 'UPDATE'],
  // Les revues d'une réponse effacée disparaissent avec elle (suppression en cascade) : aucun motif ni identifiant orphelin.
  response_reviews: ['SELECT', 'DELETE'],
};

export const APP_SEQUENCES = ['audit_log_id_seq', 'campaign_events_id_seq', 'response_reviews_id_seq'] as const;
export const ERASURE_SEQUENCES = ['audit_log_id_seq', 'erasure_log_id_seq'] as const;

/** Fonctions exécutables par le rôle applicatif (signature complète), toutes SECURITY DEFINER avec search_path fixé. */
export const APP_FUNCTIONS = [
  'rate_reserve_login(uuid,bytea,bytea)',
  'rate_finalize_login(uuid,bytea,bytea,boolean)',
  'rate_reset_account(bytea)',
  'rate_consume(uuid,text,bytea)',
  'rate_purge()',
  'idempotency_purge_expired(integer)',
  'supervision_changed_since(uuid,timestamp with time zone)',
] as const;

/** Ordre de grâce : l'instruction SQL de (ré)application, exécutée sous `SET ROLE survey_owner`. */
export function grantStatements(schema: string): string[] {
  const out: string[] = [];
  const all = OWNER_TABLES.map((t) => `${schema}.${t}`).join(', ');
  out.push(`REVOKE ALL ON ${all} FROM ${ROLE_APP}, ${ROLE_ERASURE}`);
  out.push(`REVOKE ALL ON SEQUENCE ${schema}.audit_log_id_seq, ${schema}.erasure_log_id_seq, ${schema}.campaign_events_id_seq, ${schema}.response_reviews_id_seq FROM ${ROLE_APP}, ${ROLE_ERASURE}`);
  for (const [role, matrix] of [[ROLE_APP, APP_PRIVILEGES], [ROLE_ERASURE, ERASURE_PRIVILEGES]] as const) {
    for (const [table, privs] of Object.entries(matrix)) out.push(`GRANT ${privs.join(', ')} ON ${schema}.${table} TO ${role}`);
  }
  for (const s of APP_SEQUENCES) out.push(`GRANT USAGE ON SEQUENCE ${schema}.${s} TO ${ROLE_APP}`);
  for (const s of ERASURE_SEQUENCES) out.push(`GRANT USAGE ON SEQUENCE ${schema}.${s} TO ${ROLE_ERASURE}`);
  return out;
}
