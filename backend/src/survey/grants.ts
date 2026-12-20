import { ROLE_APP, ROLE_ERASURE, ROLE_REPORTING } from './config';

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
  'account_tokens', 'account_totp', 'account_recovery_codes', 'notifications',
  'retention_runs', 'erasure_requests',
] as const;
/** Tables internes du limiteur, propriété de survey_rate_owner : aucun accès direct pour l'application. */
export const RATE_TABLES = ['rate_events', 'rate_state'] as const;

type Matrix = Record<string, readonly Privilege[]>;

export const APP_PRIVILEGES: Matrix = {
  accounts: ['SELECT', 'INSERT', 'UPDATE'],
  campaigns: ['SELECT', 'INSERT', 'UPDATE'],
  // Phase 6 : l'éditeur crée des BROUILLONS, les publie (avec confirmation juridique enregistrée) et les retire ; le déclencheur 015 impose ces seules transitions.
  questionnaires: ['SELECT', 'INSERT', 'UPDATE'],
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
  // Phase 5 : jetons (usage unique = UPDATE de used_at), second facteur, codes de secours, notifications. Aucune suppression par l'application.
  account_tokens: ['SELECT', 'INSERT', 'UPDATE'],
  account_totp: ['SELECT', 'INSERT', 'UPDATE'],
  account_recovery_codes: ['SELECT', 'INSERT', 'UPDATE'],
  notifications: ['SELECT', 'INSERT', 'UPDATE'],
  // Phase 7 : historique des purges (lecture seule : les lignes sont écrites par la fonction retention_purge) et registre des demandes d'effacement (suivi, jamais de DELETE).
  retention_runs: ['SELECT'],
  erasure_requests: ['SELECT', 'INSERT', 'UPDATE'],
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

/**
 * Rôle de résultats (phase 4), lecture seule. AUCUN accès à : respondent_identity, respondent_contacts, audit_log, idempotency_keys, erasure_log, tables du limiteur.
 * Tables entières sans donnée d'identité, plus des droits PAR COLONNE sur responses (sans client_uuid, empreintes d'effacement ni de soumission) et accounts (sans e-mail, téléphone, mot de passe).
 */
export const REPORTING_PRIVILEGES: Matrix = {
  campaigns: ['SELECT'],
  questionnaires: ['SELECT'],
  answers: ['SELECT'],
  zones: ['SELECT'],
  campaign_assignments: ['SELECT'],
  campaign_quotas: ['SELECT'],
  response_reviews: ['SELECT'],
};
export const REPORTING_COLUMNS: Record<string, readonly string[]> = {
  responses: ['id', 'campaign_id', 'questionnaire_id', 'questionnaire_version', 'investigator_id', 'status', 'consent_given', 'consent_text_version', 'language', 'started_at', 'submitted_at', 'approx_zone', 'deleted_at', 'created_at'],
  accounts: ['id', 'full_name', 'role', 'status', 'supervisor_id', 'zone'],
};

export const APP_SEQUENCES = ['audit_log_id_seq', 'campaign_events_id_seq', 'response_reviews_id_seq', 'account_recovery_codes_id_seq', 'notifications_id_seq'] as const;
export const ERASURE_SEQUENCES = ['audit_log_id_seq', 'erasure_log_id_seq'] as const;

/** Fonctions exécutables par le rôle applicatif (signature complète), toutes SECURITY DEFINER avec search_path fixé. */
export const APP_FUNCTIONS = [
  'rate_reserve_login(uuid,bytea,bytea,bytea)',
  'rate_finalize_login(uuid,bytea,bytea,bytea,boolean)',
  'rate_reset_account(bytea)',
  'rate_consume(uuid,text,bytea)',
  'rate_purge()',
  'idempotency_purge_expired(integer)',
  'supervision_changed_since(uuid,timestamp with time zone)',
  'retention_overview()',
  'retention_purge(integer)',
  'housekeeping_purge(integer)',
] as const;

/** Ordre de grâce : l'instruction SQL de (ré)application, exécutée sous `SET ROLE survey_owner`. */
export function grantStatements(schema: string): string[] {
  const out: string[] = [];
  const all = OWNER_TABLES.map((t) => `${schema}.${t}`).join(', ');
  out.push(`REVOKE ALL ON ${all} FROM ${ROLE_APP}, ${ROLE_ERASURE}, ${ROLE_REPORTING}`);
  // Les droits par colonne ne sont pas retirés par REVOKE sur la table : on les retire explicitement avant de réappliquer la liste.
  out.push(`DO $$ DECLARE r record; BEGIN FOR r IN SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = '${schema}' LOOP EXECUTE format('REVOKE ALL (%I) ON ${schema}.%I FROM ${ROLE_REPORTING}', r.column_name, r.table_name); END LOOP; END $$`);
  out.push(`REVOKE ALL ON SEQUENCE ${schema}.audit_log_id_seq, ${schema}.erasure_log_id_seq, ${schema}.campaign_events_id_seq, ${schema}.response_reviews_id_seq, ${schema}.account_recovery_codes_id_seq, ${schema}.notifications_id_seq FROM ${ROLE_APP}, ${ROLE_ERASURE}`);
  for (const [role, matrix] of [[ROLE_APP, APP_PRIVILEGES], [ROLE_ERASURE, ERASURE_PRIVILEGES]] as const) {
    for (const [table, privs] of Object.entries(matrix)) out.push(`GRANT ${privs.join(', ')} ON ${schema}.${table} TO ${role}`);
  }
  for (const [table, privs] of Object.entries(REPORTING_PRIVILEGES)) out.push(`GRANT ${privs.join(', ')} ON ${schema}.${table} TO ${ROLE_REPORTING}`);
  for (const [table, cols] of Object.entries(REPORTING_COLUMNS)) out.push(`GRANT SELECT (${cols.join(', ')}) ON ${schema}.${table} TO ${ROLE_REPORTING}`);
  for (const s of APP_SEQUENCES) out.push(`GRANT USAGE ON SEQUENCE ${schema}.${s} TO ${ROLE_APP}`);
  for (const s of ERASURE_SEQUENCES) out.push(`GRANT USAGE ON SEQUENCE ${schema}.${s} TO ${ROLE_ERASURE}`);
  return out;
}
