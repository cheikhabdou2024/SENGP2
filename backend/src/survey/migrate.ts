import fs from 'fs';
import path from 'path';
import { Client } from 'pg';
import {
  ROLE_APP, ROLE_ERASURE, ROLE_ERASURE_OPERATOR, ROLE_MIGRATOR, ROLE_OWNER, ROLE_PUBLISHER_OPERATOR, ROLE_RATE_OWNER, ROLE_REPORTING, SURVEY_SCHEMA,
} from './config';
import { buildClientConfig, tlsOptionsFromEnv } from './db';
import { grantStatements } from './grants';

/**
 * Création des rôles (bootstrap) et migrations du schéma `survey`, exécutées EXPLICITEMENT, jamais au démarrage du serveur.
 *
 *  - `bootstrapSurvey` : compte maître RDS, une seule fois (étape G4a). Crée les rôles métier et les comptes opérateurs séparés et le schéma, propriété de survey_owner.
 *  - `runSurveyMigrations` : connexion `survey_migrator` (temporaire, sans héritage). Chaque migration est exécutée sous
 *    `SET LOCAL ROLE survey_owner` (ou survey_rate_owner si l'en-tête `-- survey-role:` le demande) : AUCUN objet n'appartient au migrateur.
 *  - Les droits de survey_app sont ensuite (ré)appliqués à partir de la matrice `grants.ts`.
 * Ces commandes n'écrivent jamais dans le schéma `public`.
 */
const LOCK_KEY = 727002;
const defaultDir = path.join(__dirname, 'migrations');
const MIGRATION_ROLES = new Set([ROLE_OWNER, ROLE_RATE_OWNER]);

const connect = async (url: string): Promise<Client> => {
  const c = new Client(buildClientConfig(url, tlsOptionsFromEnv()));
  await c.connect();
  return c;
};

export interface BootstrapOptions {
  /** URL du compte maître (rds_superuser) : jamais affichée. */
  masterUrl: string;
  appPassword: string;
  migratorPassword: string;
  erasureOperatorPassword: string;
  publisherOperatorPassword: string;
  /** Date limite de connexion du migrateur (VALID UNTIL), ex. « 2026-12-31 ». Recommandé en production. */
  migratorValidUntil?: string;
  log?: (msg: string) => void;
}

async function createRole(c: Client, name: string, options: string, password?: string, log?: (m: string) => void) {
  const id = c.escapeIdentifier(name);
  const exists = (await c.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [name])).rowCount! > 0;
  if (!exists) {
    await c.query(`CREATE ROLE ${id}`);
    log?.(`role ${name} created`);
  }
  // Identifiant et mot de passe échappés par le pilote : jamais de concaténation directe.
  await c.query(`ALTER ROLE ${id} WITH ${options}${password === undefined ? '' : ` PASSWORD ${c.escapeLiteral(password)}`}`);
}

/**
 * Rôle de résultats (phase 4) : NOLOGIN, sans héritage, et l'application peut l'endosser (SET LOCAL ROLE) sans en hériter les droits.
 * Idempotent, ne touche à aucun mot de passe : utilisable seul sur une base déjà installée (npm run survey:ensure-reporting-role).
 */
export async function ensureReportingRole(c: Client, log?: (m: string) => void): Promise<void> {
  await createRole(c, ROLE_REPORTING, 'NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE', undefined, log);
  const v = parseInt((await c.query('SHOW server_version_num')).rows[0].server_version_num, 10);
  await c.query(`GRANT ${ROLE_REPORTING} TO ${ROLE_APP}${v >= 160000 ? ' WITH INHERIT FALSE, SET TRUE' : ''}`);
  await c.query(`GRANT USAGE ON SCHEMA ${SURVEY_SCHEMA} TO ${ROLE_REPORTING}`);
  const bad = await c.query('SELECT 1 FROM pg_roles WHERE rolname = $1 AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls OR rolcanlogin)', [ROLE_REPORTING]);
  if (bad.rowCount) throw new Error('the reporting role must hold no elevated attribute and no login');
}

export async function ensureReportingRoleWithMaster(masterUrl: string, log?: (m: string) => void): Promise<void> {
  const c = await connect(masterUrl);
  try {
    await c.query('BEGIN');
    await ensureReportingRole(c, log);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    await c.end();
  }
}

export async function bootstrapSurvey(opts: BootstrapOptions): Promise<void> {
  const log = opts.log || (() => undefined);
  if ([opts.appPassword, opts.migratorPassword, opts.erasureOperatorPassword, opts.publisherOperatorPassword].some((p) => p.length < 24)) throw new Error('role passwords must be at least 24 characters');
  const c = await connect(opts.masterUrl);
  try {
    await c.query('BEGIN');
    // SUPERUSER, REPLICATION et BYPASSRLS ne sont pas repositionnés par ALTER ROLE : sur RDS le compte maître (rds_superuser) ne possède pas ces privilèges et PostgreSQL 16
    // refuse alors de les modifier, même vers NO. CREATE ROLE les laisse à NO ; ils sont vérifiés explicitement plus bas.
    const hard = 'NOCREATEDB NOCREATEROLE';
    await createRole(c, ROLE_OWNER, `NOLOGIN NOINHERIT ${hard}`, undefined, log);
    await createRole(c, ROLE_RATE_OWNER, `NOLOGIN NOINHERIT ${hard}`, undefined, log);
    await createRole(c, ROLE_ERASURE, `NOLOGIN NOINHERIT ${hard}`, undefined, log);
    const until = opts.migratorValidUntil ? ` VALID UNTIL ${c.escapeLiteral(opts.migratorValidUntil)}` : '';
    await createRole(c, ROLE_MIGRATOR, `LOGIN NOINHERIT ${hard} CONNECTION LIMIT 2${until}`, opts.migratorPassword, log);
    await createRole(c, ROLE_ERASURE_OPERATOR, `LOGIN NOINHERIT ${hard} CONNECTION LIMIT 2`, opts.erasureOperatorPassword, log);
    await createRole(c, ROLE_PUBLISHER_OPERATOR, `NOLOGIN NOINHERIT ${hard} CONNECTION LIMIT 2`, opts.publisherOperatorPassword, log);
    await createRole(c, ROLE_APP, `LOGIN NOINHERIT ${hard} CONNECTION LIMIT 15`, opts.appPassword, log);
    // Séparation des identités : migrateur temporaire, opérateur d'effacement permanent, opérateur de publication activé seulement pendant G4c/G9.
    // NOINHERIT impose un SET ROLE explicite dans les outils privilégiés.
    await c.query(`GRANT ${ROLE_OWNER}, ${ROLE_RATE_OWNER} TO ${ROLE_MIGRATOR}`);
    await c.query(`GRANT ${ROLE_ERASURE} TO ${ROLE_ERASURE_OPERATOR}`);
    await c.query(`GRANT ${ROLE_OWNER} TO ${ROLE_PUBLISHER_OPERATOR}`);
    await c.query(`GRANT ${ROLE_OWNER} TO CURRENT_USER`).catch((e) => {
      if (e?.code !== '0LP01') throw e;
    });
    await c.query(`CREATE SCHEMA IF NOT EXISTS ${SURVEY_SCHEMA} AUTHORIZATION ${ROLE_OWNER}`);
    await c.query(`GRANT USAGE ON SCHEMA ${SURVEY_SCHEMA} TO ${ROLE_APP}, ${ROLE_ERASURE}, ${ROLE_RATE_OWNER}`);
    await c.query(`GRANT CREATE ON SCHEMA ${SURVEY_SCHEMA} TO ${ROLE_RATE_OWNER}`);
    await ensureReportingRole(c, log);
    // Pas de REVOKE sur PUBLIC : rien n'est retiré au schéma `public`, qui appartient à SEN GP.
    await c.query(`ALTER ROLE ${ROLE_APP} SET search_path = ${SURVEY_SCHEMA}`);
    await c.query(`ALTER ROLE ${ROLE_APP} SET statement_timeout = '15s'`);
    await c.query(`ALTER ROLE ${ROLE_APP} SET idle_in_transaction_session_timeout = '15s'`);
    const bad = await c.query(
      "SELECT rolname FROM pg_roles WHERE rolname = ANY($1) AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)",
      [[ROLE_OWNER, ROLE_RATE_OWNER, ROLE_ERASURE, ROLE_MIGRATOR, ROLE_ERASURE_OPERATOR, ROLE_PUBLISHER_OPERATOR, ROLE_APP]],
    );
    if (bad.rowCount) throw new Error(`Survey roles must hold no elevated attribute: ${bad.rows.map((r) => r.rolname).join(', ')}`);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    await c.end();
  }
}

export interface MigrateOptions {
  /** URL de survey_migrator : jamais affichée. */
  migratorUrl: string;
  dir?: string;
  log?: (msg: string) => void;
}

export interface MigrateResult {
  applied: string[];
}

function roleOf(sql: string): string {
  const m = /^--\s*survey-role:\s*([a-z_]+)\s*$/m.exec(sql.split('\n').slice(0, 3).join('\n'));
  const role = m ? m[1] : ROLE_OWNER;
  if (!MIGRATION_ROLES.has(role)) throw new Error(`unknown migration role "${role}"`);
  return role;
}

export async function runSurveyMigrations(opts: MigrateOptions): Promise<MigrateResult> {
  const log = opts.log || (() => undefined);
  const dir = opts.dir || defaultDir;
  const client = await connect(opts.migratorUrl);
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${ROLE_OWNER}`);
    await client.query(
      `CREATE TABLE IF NOT EXISTS ${SURVEY_SCHEMA}.schema_migrations (
         name VARCHAR(255) PRIMARY KEY,
         applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       )`
    );
    const done = new Set((await client.query(`SELECT name FROM ${SURVEY_SCHEMA}.schema_migrations`)).rows.map((r) => r.name));
    await client.query('COMMIT');
    const files = fs.readdirSync(dir).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = fs.readFileSync(path.join(dir, file), 'utf8');
      const role = roleOf(sql);
      try {
        await client.query('BEGIN');
        await client.query(`SET LOCAL ROLE ${role}`);
        const who = (await client.query('SELECT current_user AS u')).rows[0].u;
        if (who !== role) throw new Error(`expected to run as ${role}`);
        await client.query(sql);
        await client.query('RESET ROLE');
        await client.query(`SET LOCAL ROLE ${ROLE_OWNER}`);
        await client.query(`INSERT INTO ${SURVEY_SCHEMA}.schema_migrations (name) VALUES ($1)`, [file]);
        await client.query('COMMIT');
        applied.push(file);
        log(`applied ${file}`);
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw new Error(`Survey migration ${file} failed: ${(e as Error).message}`);
      }
    }
    // Droits tables et séquences : sous le propriétaire, à chaque exécution (idempotent).
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${ROLE_OWNER}`);
    for (const sql of grantStatements(SURVEY_SCHEMA)) await client.query(sql);
    await client.query('COMMIT');
    log('privileges applied');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]);
    } finally {
      await client.end();
    }
  }
  return { applied };
}

/** Désactive la connexion du migrateur (étape G4d). */
export async function disableMigrator(masterUrl: string): Promise<void> {
  const c = await connect(masterUrl);
  try {
    await c.query(`ALTER ROLE ${ROLE_MIGRATOR} NOLOGIN`);
  } finally {
    await c.end();
  }
}

/** Active temporairement le compte de publication ; à désactiver immédiatement après la commande autorisée. */
export async function enablePublisherOperator(masterUrl: string): Promise<void> {
  const c = await connect(masterUrl);
  try { await c.query(`ALTER ROLE ${ROLE_PUBLISHER_OPERATOR} LOGIN`); }
  finally { await c.end(); }
}

/** Désactive le compte de publication après le bootstrap initial ou le lancement du questionnaire. */
export async function disablePublisherOperator(masterUrl: string): Promise<void> {
  const c = await connect(masterUrl);
  try { await c.query(`ALTER ROLE ${ROLE_PUBLISHER_OPERATOR} NOLOGIN`); }
  finally { await c.end(); }
}

export interface IsolationCheck {
  check: string;
  ok: boolean;
}

/**
 * Se connecte comme le rôle applicatif et vérifie, sans lire ni écrire de données, qu'il ne peut PAS :
 * toucher aux tables de l'application, modifier ou supprimer les réponses et le journal, lire les compteurs du limiteur,
 * créer des objets, ni devenir propriétaire, migrateur, opérateur de publication ou opérateur d'effacement. À lancer après chaque migration (`npm run survey:check-isolation`).
 */
export async function checkIsolation(surveyUrl: string): Promise<IsolationCheck[]> {
  const client = await connect(surveyUrl);
  const results: IsolationCheck[] = [];
  const denied = async (check: string, sql: string) => {
    try {
      await client.query('BEGIN');
      await client.query(sql);
      results.push({ check, ok: false });
    } catch (e: any) {
      // 42501 = permission refusée ; 42P01 = table absente (base vide) : rien à protéger ; 22023 = rôle inexistant / non membre.
      results.push({ check, ok: e?.code === '42501' || e?.code === '42P01' || e?.code === '22023' });
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
    }
  };
  const allowed = async (check: string, sql: string) => {
    try {
      await client.query('BEGIN');
      await client.query(sql);
      results.push({ check, ok: true });
    } catch {
      results.push({ check, ok: false });
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
    }
  };
  const s = SURVEY_SCHEMA;
  try {
    const me = (await client.query('SELECT rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls FROM pg_roles WHERE rolname = current_user')).rows[0];
    results.push({
      check: 'role is not superuser / createrole / createdb / replication / bypassrls',
      ok: !!me && !me.rolsuper && !me.rolcreaterole && !me.rolcreatedb && !me.rolreplication && !me.rolbypassrls,
    });
    for (const t of ['users', 'missions', 'trips', 'payments', 'withdrawals', 'notifications']) {
      await denied(`cannot read public.${t}`, `SELECT 1 FROM public.${t} LIMIT 1`);
    }
    await denied('cannot modify public.users', `UPDATE public.users SET email = email WHERE false`);
    await denied('cannot create objects in public', `CREATE TABLE public.survey_isolation_probe (id int)`);
    await denied('cannot create objects in survey', `CREATE TABLE ${s}.survey_isolation_probe (id int)`);
    await allowed('can read survey.accounts', `SELECT 1 FROM ${s}.accounts LIMIT 1`);
    await denied('cannot update survey.audit_log', `UPDATE ${s}.audit_log SET action = action WHERE false`);
    await denied('cannot delete from survey.audit_log', `DELETE FROM ${s}.audit_log WHERE false`);
    await denied('cannot read survey.audit_log', `SELECT 1 FROM ${s}.audit_log LIMIT 1`);
    await denied('cannot update survey.responses', `UPDATE ${s}.responses SET status = status WHERE false`);
    await denied('cannot delete survey.responses', `DELETE FROM ${s}.responses WHERE false`);
    await denied('cannot delete survey.answers', `DELETE FROM ${s}.answers WHERE false`);
    await denied('cannot delete survey.accounts', `DELETE FROM ${s}.accounts WHERE false`);
    await denied('cannot delete survey.campaigns', `DELETE FROM ${s}.campaigns WHERE false`);
    await denied('cannot read survey.rate_events', `SELECT 1 FROM ${s}.rate_events LIMIT 1`);
    await denied('cannot write survey.rate_events', `DELETE FROM ${s}.rate_events WHERE false`);
    await denied('cannot read survey.schema_migrations', `SELECT 1 FROM ${s}.schema_migrations LIMIT 1`);
    for (const r of [ROLE_OWNER, ROLE_RATE_OWNER, ROLE_MIGRATOR, ROLE_ERASURE, ROLE_ERASURE_OPERATOR, ROLE_PUBLISHER_OPERATOR]) {
      await denied(`cannot SET ROLE ${r}`, `SET ROLE ${r}`);
    }
    // Le rôle de résultats est le SEUL que l'application peut endosser ; il ne lit ni l'identité, ni les contacts, ni le journal, et n'écrit rien.
    await allowed('can SET ROLE survey_reporting (read-only results role)', `SET LOCAL ROLE ${ROLE_REPORTING}`);
    await denied('reporting role cannot read respondent identity', `SET LOCAL ROLE ${ROLE_REPORTING}; SELECT 1 FROM ${s}.respondent_identity LIMIT 1`);
    await denied('reporting role cannot read respondent contacts', `SET LOCAL ROLE ${ROLE_REPORTING}; SELECT 1 FROM ${s}.respondent_contacts LIMIT 1`);
    await denied('reporting role cannot read the audit log', `SET LOCAL ROLE ${ROLE_REPORTING}; SELECT 1 FROM ${s}.audit_log LIMIT 1`);
    await denied('reporting role cannot read account e-mails', `SET LOCAL ROLE ${ROLE_REPORTING}; SELECT email FROM ${s}.accounts LIMIT 1`);
    await denied('reporting role cannot write', `SET LOCAL ROLE ${ROLE_REPORTING}; INSERT INTO ${s}.zones (name, level) VALUES ('x', 1)`);
    await denied('cannot read server files', `SELECT pg_read_file('/etc/passwd')`);
  } finally {
    await client.end();
  }
  return results;
}
