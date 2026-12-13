import fs from 'fs';
import path from 'path';
import { Client, ClientConfig } from 'pg';
import { SURVEY_DB_ROLE, SURVEY_SCHEMA } from './config';

/**
 * Migrations du schéma `survey`, exécutées EXPLICITEMENT (`npm run survey:migrate`).
 * Elles ne tournent jamais au démarrage du serveur : une erreur ici ne peut pas empêcher
 * l'API principale de démarrer, et le schéma `public` n'est jamais touché.
 *
 * La commande se connecte avec un rôle propriétaire (SURVEY_ADMIN_DATABASE_URL), crée ou met à
 * jour le rôle restreint `survey_app`, puis lui donne uniquement les droits sur le schéma survey.
 */
const LOCK_KEY = 727002;
const defaultDir = path.join(__dirname, 'migrations');

function clientConfig(url: string): ClientConfig {
  const cfg: ClientConfig = { connectionString: url };
  if (process.env.NODE_ENV === 'production' && !url.includes('sslmode=disable')) {
    cfg.ssl = { rejectUnauthorized: false };
  }
  return cfg;
}

export interface MigrateOptions {
  adminUrl: string;
  /** Mot de passe du rôle survey_app. S'il est absent, le rôle n'est pas créé (mais ses droits sont appliqués s'il existe). */
  appPassword?: string;
  dir?: string;
  log?: (msg: string) => void;
}

export interface MigrateResult {
  applied: string[];
  roleConfigured: boolean;
}

export async function runSurveyMigrations(opts: MigrateOptions): Promise<MigrateResult> {
  const log = opts.log || (() => undefined);
  const dir = opts.dir || defaultDir;
  const client = new Client(clientConfig(opts.adminUrl));
  await client.connect();
  const applied: string[] = [];
  let roleConfigured = false;
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${SURVEY_SCHEMA}`);
    await client.query(
      `CREATE TABLE IF NOT EXISTS ${SURVEY_SCHEMA}.schema_migrations (
         name VARCHAR(255) PRIMARY KEY,
         applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       )`
    );
    const done = new Set((await client.query(`SELECT name FROM ${SURVEY_SCHEMA}.schema_migrations`)).rows.map((r) => r.name));
    const files = fs.readdirSync(dir).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = fs.readFileSync(path.join(dir, file), 'utf8');
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query(`INSERT INTO ${SURVEY_SCHEMA}.schema_migrations (name) VALUES ($1)`, [file]);
        await client.query('COMMIT');
        applied.push(file);
        log(`applied ${file}`);
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw new Error(`Survey migration ${file} failed: ${(e as Error).message}`);
      }
    }
    roleConfigured = await configureRole(client, opts.appPassword, log);
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]);
    } finally {
      await client.end();
    }
  }
  return { applied, roleConfigured };
}

/** Crée ou met à jour le rôle restreint et (ré)applique ses droits, à chaque exécution. */
async function configureRole(client: Client, password: string | undefined, log: (m: string) => void): Promise<boolean> {
  const exists = (await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [SURVEY_DB_ROLE])).rowCount! > 0;
  if (!exists && !password) {
    log(`role ${SURVEY_DB_ROLE} not created (SURVEY_DB_PASSWORD not provided)`);
    return false;
  }
  // format(%I, %L) échappe l'identifiant et le mot de passe : jamais de concaténation directe.
  if (!exists) {
    const stmt = (await client.query(`SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', $1::text, $2::text) AS s`, [SURVEY_DB_ROLE, password])).rows[0].s;
    await client.query(stmt);
    log(`role ${SURVEY_DB_ROLE} created`);
  } else if (password) {
    const stmt = (await client.query(`SELECT format('ALTER ROLE %I WITH LOGIN PASSWORD %L', $1::text, $2::text) AS s`, [SURVEY_DB_ROLE, password])).rows[0].s;
    await client.query(stmt);
    log(`role ${SURVEY_DB_ROLE} password updated`);
  }
  const r = SURVEY_DB_ROLE;
  const s = SURVEY_SCHEMA;
  const statements = [
    `ALTER ROLE ${r} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 20`,
    `ALTER ROLE ${r} SET search_path = ${s}`,
    `GRANT USAGE ON SCHEMA ${s} TO ${r}`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${s} TO ${r}`,
    `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${s} TO ${r}`,
    // Journal en ajout seulement ; l'état des migrations n'est pas du ressort de l'application.
    `REVOKE UPDATE, DELETE, TRUNCATE ON ${s}.audit_log FROM ${r}`,
    `REVOKE ALL ON ${s}.schema_migrations FROM ${r}`,
  ];
  for (const sql of statements) await client.query(sql);
  return true;
}

export interface IsolationCheck {
  check: string;
  ok: boolean;
}

/**
 * Se connecte comme le module Enquête (rôle restreint) et vérifie, sans lire ni écrire de
 * données, qu'il ne peut PAS toucher aux tables de l'application. Utilisé par les tests et par
 * `npm run survey:check-isolation` (à lancer après chaque migration en production).
 */
export async function checkIsolation(surveyUrl: string): Promise<IsolationCheck[]> {
  const client = new Client(clientConfig(surveyUrl));
  await client.connect();
  const results: IsolationCheck[] = [];
  const denied = async (check: string, sql: string) => {
    try {
      await client.query('BEGIN');
      await client.query(sql);
      results.push({ check, ok: false });
    } catch (e: any) {
      // 42501 = permission denied ; 42P01 = la table n'existe pas (base vide) : rien à protéger.
      results.push({ check, ok: e?.code === '42501' || e?.code === '42P01' });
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
  try {
    const me = (await client.query('SELECT rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = current_user')).rows[0];
    results.push({ check: 'role is not superuser / createrole / createdb', ok: !!me && !me.rolsuper && !me.rolcreaterole && !me.rolcreatedb });
    for (const t of ['users', 'missions', 'trips', 'payments', 'withdrawals', 'notifications']) {
      await denied(`cannot read public.${t}`, `SELECT 1 FROM public.${t} LIMIT 1`);
    }
    await denied('cannot modify public.users', `UPDATE public.users SET email = email WHERE false`);
    await denied('cannot create objects in public', `CREATE TABLE public.survey_isolation_probe (id int)`);
    await allowed('can read survey.accounts', `SELECT 1 FROM ${SURVEY_SCHEMA}.accounts LIMIT 1`);
    await denied('cannot update survey.audit_log', `UPDATE ${SURVEY_SCHEMA}.audit_log SET action = action WHERE false`);
    await denied('cannot delete from survey.audit_log', `DELETE FROM ${SURVEY_SCHEMA}.audit_log WHERE false`);
    await denied('cannot read survey.schema_migrations', `SELECT 1 FROM ${SURVEY_SCHEMA}.schema_migrations LIMIT 1`);
  } finally {
    await client.end();
  }
  return results;
}
