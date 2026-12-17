import { Pool } from 'pg';
import {
  APP_FUNCTIONS, APP_PRIVILEGES, APP_SEQUENCES, ERASURE_PRIVILEGES, ERASURE_SEQUENCES, OWNER_TABLES, RATE_TABLES, REPORTING_COLUMNS, REPORTING_PRIVILEGES, Privilege,
} from '../../src/survey/grants';
import { ROLE_APP, ROLE_ERASURE, ROLE_ERASURE_OPERATOR, ROLE_MIGRATOR, ROLE_OWNER, ROLE_PUBLISHER_OPERATOR, ROLE_RATE_OWNER, ROLE_REPORTING } from '../../src/survey/config';
import { bootstrapSurvey, checkIsolation, disableMigrator, disablePublisherOperator, enablePublisherOperator, runSurveyMigrations } from '../../src/survey/migrate';
import { adminPool, APP_PASSWORD, appUrl, closeAll, ERASURE_OPERATOR_PASSWORD, MIGRATOR_PASSWORD, PUBLISHER_OPERATOR_PASSWORD, migratorUrl, resetSurveyDatabase, urlFor } from './harness';

/** Propriété réelle des objets et privilèges effectifs, comparés à la matrice de référence (src/survey/grants.ts). */
const ALL: Privilege[] = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];
let publicSchemaAclBefore = '';

beforeAll(async () => {
  await adminPool().query('CREATE SCHEMA IF NOT EXISTS public');
  publicSchemaAclBefore = JSON.stringify((await adminPool().query(`SELECT nspacl::text FROM pg_namespace WHERE nspname = 'public'`)).rows);
  await resetSurveyDatabase();
});
afterAll(closeAll);

const q = async <T = Record<string, unknown>>(sql: string, p: unknown[] = []) => (await adminPool().query(sql, p)).rows as T[];

describe('rôles', () => {
  it('attributs : aucun superuser/createdb/createrole/replication/bypassrls ; connexion et limites prévues', async () => {
    const rows = await q<any>(`SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolinherit, rolconnlimit FROM pg_roles WHERE rolname LIKE 'survey\\_%' ORDER BY rolname`);
    const byName = Object.fromEntries(rows.map((r) => [r.rolname, r]));
    expect(Object.keys(byName).sort()).toEqual([ROLE_APP, ROLE_ERASURE, ROLE_ERASURE_OPERATOR, ROLE_MIGRATOR, ROLE_OWNER, ROLE_PUBLISHER_OPERATOR, ROLE_RATE_OWNER, ROLE_REPORTING].sort());
    expect(byName[ROLE_REPORTING].rolcanlogin).toBe(false);
    expect(byName[ROLE_REPORTING].rolinherit).toBe(false);
    for (const r of rows) expect([r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolreplication, r.rolbypassrls]).toEqual([false, false, false, false, false]);
    expect(byName[ROLE_OWNER].rolcanlogin).toBe(false);
    expect(byName[ROLE_RATE_OWNER].rolcanlogin).toBe(false);
    expect(byName[ROLE_ERASURE].rolcanlogin).toBe(false);
    expect(byName[ROLE_ERASURE_OPERATOR].rolcanlogin).toBe(true);
    expect(byName[ROLE_PUBLISHER_OPERATOR].rolcanlogin).toBe(false);
    expect(byName[ROLE_APP].rolcanlogin).toBe(true);
    expect(byName[ROLE_MIGRATOR].rolcanlogin).toBe(true);
    expect(byName[ROLE_MIGRATOR].rolinherit).toBe(false); // pas d'héritage automatique
    expect(byName[ROLE_APP].rolconnlimit).toBe(15);
    expect(byName[ROLE_MIGRATOR].rolconnlimit).toBe(2);
    expect(byName[ROLE_ERASURE_OPERATOR].rolinherit).toBe(false);
    expect(byName[ROLE_PUBLISHER_OPERATOR].rolinherit).toBe(false);
  });

  it('survey_app n\'est membre que du rôle de résultats (lecture seule, sans héritage) ; les opérateurs séparés ne peuvent prendre que leur rôle de fonction', async () => {
    const appRoles = await q<{ role: string }>(`SELECT g.rolname AS role FROM pg_auth_members am JOIN pg_roles g ON g.oid = am.roleid JOIN pg_roles r ON r.oid = am.member WHERE r.rolname = $1`, [ROLE_APP]);
    expect(appRoles.map((x) => x.role)).toEqual([ROLE_REPORTING]);
    // Aucun privilège du rôle de résultats n'est HÉRITÉ par l'application : il faut un SET ROLE explicite.
    expect((await q<any>(`SELECT has_column_privilege($1, 'survey.accounts', 'email', 'SELECT') AS ok`, [ROLE_REPORTING]))[0].ok).toBe(false);
    const m = await q<{ role: string }>(`SELECT g.rolname AS role FROM pg_auth_members am JOIN pg_roles g ON g.oid = am.roleid JOIN pg_roles r ON r.oid = am.member WHERE r.rolname = $1 ORDER BY 1`, [ROLE_MIGRATOR]);
    expect(m.map((x) => x.role)).toEqual([ROLE_OWNER, ROLE_RATE_OWNER].sort());
    const e = await q<{ role: string }>(`SELECT g.rolname AS role FROM pg_auth_members am JOIN pg_roles g ON g.oid = am.roleid JOIN pg_roles r ON r.oid = am.member WHERE r.rolname = $1`, [ROLE_ERASURE_OPERATOR]);
    expect(e.map((x) => x.role)).toEqual([ROLE_ERASURE]);
    const p = await q<{ role: string }>(`SELECT g.rolname AS role FROM pg_auth_members am JOIN pg_roles g ON g.oid = am.roleid JOIN pg_roles r ON r.oid = am.member WHERE r.rolname = $1`, [ROLE_PUBLISHER_OPERATOR]);
    expect(p.map((x) => x.role)).toEqual([ROLE_OWNER]);
  });

  it('bootstrap et migrations sont idempotents (deuxième exécution : rien à appliquer, aucune erreur)', async () => {
    await bootstrapSurvey({ masterUrl: process.env.TEST_DATABASE_URL as string, appPassword: APP_PASSWORD, migratorPassword: MIGRATOR_PASSWORD, erasureOperatorPassword: ERASURE_OPERATOR_PASSWORD, publisherOperatorPassword: PUBLISHER_OPERATOR_PASSWORD });
    const r = await runSurveyMigrations({ migratorUrl: migratorUrl() });
    expect(r.applied).toEqual([]);
  });

  it('refuse des mots de passe de rôle trop courts', async () => {
    await expect(bootstrapSurvey({ masterUrl: process.env.TEST_DATABASE_URL as string, appPassword: 'short', migratorPassword: MIGRATOR_PASSWORD, erasureOperatorPassword: ERASURE_OPERATOR_PASSWORD, publisherOperatorPassword: PUBLISHER_OPERATOR_PASSWORD })).rejects.toThrow(/24 characters/);
  });
});

describe('propriété réelle des objets', () => {
  it('le schéma et les objets métier appartiennent à survey_owner ; le limiteur à survey_rate_owner ; rien au migrateur ni à survey_app', async () => {
    const schema = await q<any>(`SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = 'survey'`);
    expect(schema[0].owner).toBe(ROLE_OWNER);
    const rel = await q<any>(
      `SELECT c.relname, c.relkind, pg_get_userbyid(c.relowner) AS owner FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'survey' AND c.relkind IN ('r','S','v','m','p','f','i') ORDER BY 1`
    );
    for (const r of rel) {
      const rateOwned = /^rate_/.test(r.relname) || r.relname.startsWith('rate_events');
      expect({ name: r.relname, owner: r.owner }).toEqual({ name: r.relname, owner: rateOwned ? ROLE_RATE_OWNER : ROLE_OWNER });
    }
    const fns = await q<any>(`SELECT p.proname, pg_get_userbyid(p.proowner) AS owner FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'survey'`);
    for (const f of fns) expect({ f: f.proname, owner: f.owner }).toEqual({ f: f.proname, owner: /^rate_/.test(f.proname) ? ROLE_RATE_OWNER : ROLE_OWNER });
    const types = await q<any>(`SELECT t.typname, pg_get_userbyid(t.typowner) AS owner FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'survey' AND t.typtype <> 'b' AND t.typname NOT LIKE '\\_%'`);
    for (const t of types) expect([ROLE_OWNER, ROLE_RATE_OWNER]).toContain(t.owner);
    for (const role of [ROLE_MIGRATOR, ROLE_APP, ROLE_ERASURE, ROLE_ERASURE_OPERATOR, ROLE_PUBLISHER_OPERATOR]) {
      expect(await q(`SELECT 1 FROM pg_class WHERE relowner = (SELECT oid FROM pg_roles WHERE rolname = $1)`, [role])).toEqual([]);
      expect(await q(`SELECT 1 FROM pg_proc WHERE proowner = (SELECT oid FROM pg_roles WHERE rolname = $1)`, [role])).toEqual([]);
      expect(await q(`SELECT 1 FROM pg_namespace WHERE nspowner = (SELECT oid FROM pg_roles WHERE rolname = $1)`, [role])).toEqual([]);
    }
  });

  it('chaque table du schéma est dans la matrice de référence (une table nouvelle sans décision de droits fait échouer ce test)', async () => {
    const tables = (await q<{ relname: string }>(`SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'survey' AND c.relkind = 'r'`)).map((t) => t.relname).sort();
    expect(tables).toEqual([...OWNER_TABLES, ...RATE_TABLES].sort());
  });
});

describe('rôle de résultats : lecture seule, sans identité', () => {
  const tbl = async (t: string, p: string) => (await q<{ ok: boolean }>(`SELECT has_table_privilege($1, 'survey.' || $2, $3) AS ok`, [ROLE_REPORTING, t, p]))[0].ok;
  const col = async (t: string, c: string) => (await q<{ ok: boolean }>(`SELECT has_column_privilege($1, 'survey.' || $2, $3, 'SELECT') AS ok`, [ROLE_REPORTING, t, c]))[0].ok;

  it('table par table : exactement la matrice (SELECT seulement), jamais d\'écriture, jamais d\'identité', async () => {
    for (const table of [...OWNER_TABLES, ...RATE_TABLES]) {
      const allowed = new Set<string>(REPORTING_PRIVILEGES[table] ?? []);
      for (const p of [...ALL, 'TRUNCATE', 'REFERENCES', 'TRIGGER']) expect({ table, p, granted: await tbl(table, p) }).toEqual({ table, p, granted: allowed.has(p) });
    }
    for (const t of ['respondent_identity', 'respondent_contacts', 'audit_log', 'idempotency_keys', 'erasure_log', 'schema_migrations']) {
      expect({ t, read: await tbl(t, 'SELECT'), anyCol: t in REPORTING_COLUMNS }).toEqual({ t, read: false, anyCol: false });
    }
  });

  it('colonnes : exactement la liste prévue sur responses et accounts (pas d\'e-mail, de téléphone, de mot de passe, de client_uuid ni d\'empreinte d\'effacement)', async () => {
    for (const [table, cols] of Object.entries(REPORTING_COLUMNS)) {
      const all = (await q<{ column_name: string }>(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'survey' AND table_name = $1`, [table])).map((r) => r.column_name);
      for (const c of all) expect({ table, c, granted: await col(table, c) }).toEqual({ table, c, granted: cols.includes(c) });
    }
    for (const [t, c] of [['accounts', 'email'], ['accounts', 'phone'], ['accounts', 'password_hash'], ['responses', 'client_uuid'], ['responses', 'erasure_ref_hmac'], ['responses', 'submission_hash']]) {
      expect({ t, c, granted: await col(t, c) }).toEqual({ t, c, granted: false });
    }
  });
});

describe('privilèges effectifs comparés à la matrice', () => {
  const has = async (role: string, table: string, priv: string) =>
    (await q<{ ok: boolean }>(`SELECT has_table_privilege($1, 'survey.' || $2, $3) AS ok`, [role, table, priv]))[0].ok;

  it.each([[ROLE_APP, APP_PRIVILEGES], [ROLE_ERASURE, ERASURE_PRIVILEGES]] as const)('%s : exactement les privilèges de la matrice, table par table', async (role, matrix) => {
    for (const table of [...OWNER_TABLES, ...RATE_TABLES]) {
      const allowed = new Set<string>(matrix[table as keyof typeof matrix] ?? []);
      for (const p of [...ALL, 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
        expect({ role, table, priv: p, granted: await has(role, table, p) }).toEqual({ role, table, priv: p, granted: allowed.has(p) });
      }
    }
  });

  it('séquences : seulement celles qui sont prévues, et seulement USAGE', async () => {
    const seq = (await q<{ relname: string }>(`SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'survey' AND c.relkind = 'S'`)).map((s) => s.relname);
    for (const [role, allowed] of [[ROLE_APP, APP_SEQUENCES], [ROLE_ERASURE, ERASURE_SEQUENCES]] as const) {
      for (const s of seq) {
        const usage = (await q<{ ok: boolean }>(`SELECT has_sequence_privilege($1, 'survey.' || $2, 'USAGE') AS ok`, [role, s]))[0].ok;
        expect({ role, s, usage }).toEqual({ role, s, usage: (allowed as readonly string[]).includes(s) });
        expect((await q<{ ok: boolean }>(`SELECT has_sequence_privilege($1, 'survey.' || $2, 'UPDATE') AS ok`, [role, s]))[0].ok).toBe(false);
      }
    }
  });

  it('aucun accès au schéma public de SEN GP ; PUBLIC n\'a pas été modifié sur public ; pas de CREATE sur survey', async () => {
    for (const t of ['users', 'missions', 'trips', 'payments', 'withdrawals', 'notifications']) {
      for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) expect((await q<any>(`SELECT has_table_privilege($1, 'public.' || $2, $3) AS ok`, [ROLE_APP, t, p]))[0].ok).toBe(false);
    }
    expect((await q<any>(`SELECT has_schema_privilege($1, 'survey', 'CREATE') AS ok`, [ROLE_APP]))[0].ok).toBe(false);
    expect((await q<any>(`SELECT has_schema_privilege($1, 'survey', 'USAGE') AS ok`, [ROLE_APP]))[0].ok).toBe(true);
    const after = JSON.stringify((await adminPool().query(`SELECT nspacl::text FROM pg_namespace WHERE nspname = 'public'`)).rows);
    expect(after).toBe(publicSchemaAclBefore); // aucun REVOKE global : SEN GP n'est pas impacté
  });
});

describe('fonctions SECURITY DEFINER', () => {
  it('toutes les fonctions rate_* : SECURITY DEFINER, search_path fixé, propriétaire survey_rate_owner, EXECUTE retiré à PUBLIC et donné à survey_app seulement', async () => {
    const fns = await q<any>(
      `SELECT p.oid, p.proname, p.prosecdef, p.proconfig, p.proacl::text AS acl, pg_get_function_identity_arguments(p.oid) AS args
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'survey' AND (p.proname LIKE 'rate\\_%' OR p.proname IN ('idempotency_purge_expired', 'supervision_changed_since', 'retention_overview', 'retention_purge', 'housekeeping_purge'))`
    );
    expect(fns.map((f) => f.proname).sort()).toEqual(['housekeeping_purge', 'idempotency_purge_expired', 'rate_consume', 'rate_finalize_login', 'rate_purge', 'rate_reserve_login', 'rate_reset_account', 'retention_overview', 'retention_purge', 'supervision_changed_since']);
    for (const f of fns) {
      expect(f.prosecdef).toBe(true);
      expect(f.proconfig).toContain('search_path=pg_catalog, survey, pg_temp');
      // ACL : le propriétaire et survey_app, jamais PUBLIC (une entrée « =X/… » désignerait PUBLIC).
      expect(f.acl).not.toMatch(/(^|[{,])=X/);
      expect(f.acl).toContain(`${ROLE_APP}=X/`);
      expect((await q<any>(`SELECT has_function_privilege('public', $1::oid, 'EXECUTE') AS ok`, [f.oid]))[0].ok).toBe(false);
    }
    expect(APP_FUNCTIONS).toHaveLength(fns.length);
    expect(fns.length).toBe(10);
    for (const sig of APP_FUNCTIONS) expect((await q<any>(`SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE') AS ok`, [ROLE_APP, `survey.${sig}`]))[0].ok).toBe(true);
    // Les fonctions de limiteur ne peuvent être exécutées par aucun autre rôle Survey.
    for (const r of [ROLE_ERASURE, ROLE_MIGRATOR]) expect((await q<any>(`SELECT has_function_privilege($1, 'survey.rate_purge()'::regprocedure, 'EXECUTE') AS ok`, [r]))[0].ok).toBe(false);
  });

  it('survey_rate_owner n\'a aucun accès aux données métier ni aux comptes', async () => {
    for (const t of OWNER_TABLES) for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
      expect({ t, p, ok: (await q<any>(`SELECT has_table_privilege($1, 'survey.' || $2, $3) AS ok`, [ROLE_RATE_OWNER, t, p]))[0].ok }).toEqual({ t, p, ok: false });
    }
  });
});

describe('isolation réelle : ce que survey_app ne peut PAS faire', () => {
  it('toutes les vérifications de checkIsolation passent', async () => {
    const r = await checkIsolation(appUrl());
    expect(r.filter((x) => !x.ok)).toEqual([]);
  });

  it('SQL direct : lecture de public.users, DDL, UPDATE/DELETE de réponses, audit_log, rate_events, SET ROLE, lecture de fichiers', async () => {
    const pool = new Pool({ connectionString: appUrl(), max: 1 });
    const denied = async (sql: string) => {
      await expect(pool.query(sql)).rejects.toMatchObject({ code: expect.stringMatching(/^(42501|0P000|42P01)$/) });
    };
    try {
      for (const sql of [
        'SELECT * FROM public.users', 'INSERT INTO public.users (email) VALUES (\'x\')', 'CREATE TABLE survey.x (a int)', 'CREATE TABLE public.x (a int)',
        'CREATE SCHEMA evil', 'CREATE FUNCTION survey.f() RETURNS int LANGUAGE sql AS \'select 1\'', 'ALTER TABLE survey.accounts ADD COLUMN x int', 'DROP TABLE survey.accounts',
        'TRUNCATE survey.responses', 'DELETE FROM survey.responses', 'UPDATE survey.responses SET status = \'valid\'', 'DELETE FROM survey.answers', 'UPDATE survey.answers SET value = \'1\'',
        'DELETE FROM survey.respondent_identity', 'UPDATE survey.respondent_contacts SET contact_value = \'x\'', 'UPDATE survey.audit_log SET action = \'x\'', 'DELETE FROM survey.audit_log',
        'SELECT * FROM survey.audit_log', 'SELECT * FROM survey.rate_events', 'DELETE FROM survey.rate_events', 'INSERT INTO survey.rate_events (request_id, bucket, key_hash, occurred_at, outcome) VALUES (gen_random_uuid(), \'read\', \'\\x00\', now(), \'consumed\')',
        'SELECT * FROM survey.schema_migrations', 'SELECT * FROM survey.erasure_log', 'DELETE FROM survey.campaigns', 'DELETE FROM survey.questionnaires',
        `SET ROLE ${ROLE_OWNER}`, `SET ROLE ${ROLE_RATE_OWNER}`, `SET ROLE ${ROLE_MIGRATOR}`, `SET ROLE ${ROLE_ERASURE}`, 'SET ROLE postgres',
        'SELECT pg_read_file(\'/etc/passwd\')', 'COPY survey.accounts TO \'/tmp/x\'', 'CREATE EXTENSION pgcrypto', 'CREATE ROLE evil', 'ALTER ROLE survey_app SUPERUSER',
        'SELECT * FROM pg_authid',
      ]) {
        await denied(sql);
      }
      // GRANT par un non-propriétaire : PostgreSQL refuse (aucun droit sur la table) ou n'accorde RIEN (simple avertissement).
      for (const sql of ['GRANT ALL ON survey.accounts TO PUBLIC', 'GRANT SELECT ON survey.rate_events TO PUBLIC']) await pool.query(sql).catch(() => undefined);
      expect((await q<any>(`SELECT has_table_privilege('public', 'survey.accounts', 'SELECT') AS a, has_table_privilege('public', 'survey.rate_events', 'SELECT') AS b`))[0]).toEqual({ a: false, b: false });
      // …mais les opérations légitimes fonctionnent.
      await expect(pool.query('SELECT count(*) FROM survey.accounts')).resolves.toBeTruthy();
      await expect(pool.query('SELECT survey.rate_purge()')).resolves.toBeTruthy();
    } finally {
      await pool.end();
    }
  });

  it('le migrateur ne possède rien et ne peut pas lire les données du limiteur sans SET ROLE explicite', async () => {
    const pool = new Pool({ connectionString: migratorUrl(), max: 1 });
    try {
      await expect(pool.query('SELECT * FROM survey.rate_events')).rejects.toMatchObject({ code: '42501' });
      await expect(pool.query('SELECT * FROM survey.accounts')).rejects.toMatchObject({ code: '42501' });
      await expect(pool.query('SELECT * FROM public.users')).rejects.toMatchObject({ code: '42501' });
    } finally {
      await pool.end();
    }
  });
});

describe('désactivation du migrateur (G4d)', () => {
  it('passe en NOLOGIN : la connexion est refusée, survey_app continue de fonctionner', async () => {
    await disableMigrator(process.env.TEST_DATABASE_URL as string);
    const pool = new Pool({ connectionString: migratorUrl(), max: 1 });
    await expect(pool.query('SELECT 1')).rejects.toBeTruthy();
    await pool.end().catch(() => undefined);
    const app = new Pool({ connectionString: urlFor('survey_app', APP_PASSWORD), max: 1 });
    await expect(app.query('SELECT 1')).resolves.toBeTruthy();
    await app.end();
    await adminPool().query(`ALTER ROLE ${ROLE_MIGRATOR} LOGIN`); // remis pour les tests suivants
  });
});

describe('identités opérateur séparées', () => {
  it('l’opérateur d’effacement reste distinct du migrateur ; la publication peut être désactivée puis réactivée ponctuellement', async () => {
    const erasure = new Pool({ connectionString: urlFor('survey_erasure_operator', ERASURE_OPERATOR_PASSWORD), max: 1 });
    try {
      await expect(erasure.query('SELECT 1')).resolves.toBeTruthy();
      await expect(erasure.query('SET ROLE survey_erasure')).resolves.toBeTruthy();
    } finally { await erasure.end(); }
    await disablePublisherOperator(process.env.TEST_DATABASE_URL as string);
    const p = new Pool({ connectionString: urlFor('survey_publisher_operator', PUBLISHER_OPERATOR_PASSWORD), max: 1 });
    await expect(p.query('SELECT 1')).rejects.toBeTruthy();
    await p.end().catch(() => undefined);
    await enablePublisherOperator(process.env.TEST_DATABASE_URL as string);
    const enabled = new Pool({ connectionString: urlFor('survey_publisher_operator', PUBLISHER_OPERATOR_PASSWORD), max: 1 });
    try { await expect(enabled.query('SET ROLE survey_owner')).resolves.toBeTruthy(); }
    finally { await enabled.end(); }
    await disablePublisherOperator(process.env.TEST_DATABASE_URL as string);
  });
});

