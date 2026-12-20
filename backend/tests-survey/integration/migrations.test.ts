import fs from 'fs';
import path from 'path';
import { runSurveyMigrations } from '../../src/survey/migrate';
import { adminPool, closeAll, migratorUrl, resetSurveyDatabase } from './harness';

/** Ordre, inscription, idempotence des migrations 001 à 017, et absence de toute modification du schéma principal `public`. */
const DIR = path.join(__dirname, '..', '..', 'src', 'survey', 'migrations');
const publicSnapshot = async () => {
  const p = adminPool();
  const objs = (await p.query(
    `SELECT c.relkind, c.relname, pg_get_userbyid(c.relowner) AS owner, c.relacl::text AS acl FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' ORDER BY 1, 2`
  )).rows;
  const fns = (await p.query(`SELECT proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' ORDER BY 1`)).rows;
  const ns = (await p.query(`SELECT nspacl::text, pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = 'public'`)).rows;
  const cols = (await p.query(`SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 2`)).rows;
  return JSON.stringify({ objs, fns, ns, cols });
};
let before = '';

beforeAll(async () => {
  await adminPool().query('DROP SCHEMA IF EXISTS survey CASCADE');
  for (const t of ['users', 'missions', 'trips', 'payments', 'withdrawals', 'notifications']) await adminPool().query(`CREATE TABLE IF NOT EXISTS public.${t} (id SERIAL PRIMARY KEY, email TEXT)`);
  before = await publicSnapshot();
  await resetSurveyDatabase();
});
afterAll(closeAll);

describe('migrations 001 à 017', () => {
  const files = fs.readdirSync(DIR).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();

  it('les fichiers sont numérotés sans trou, de 001 à 017', () => {
    expect(files.map((f) => f.slice(0, 3))).toEqual(['001', '002', '003', '004', '005', '006', '007', '008', '009', '010', '011', '012', '013', '014', '015', '016', '017']);
  });

  it('chacune est inscrite dans schema_migrations, une seule fois, dans l\'ordre d\'exécution', async () => {
    const r = (await adminPool().query('SELECT name FROM survey.schema_migrations ORDER BY applied_at, name')).rows.map((x) => x.name);
    expect(r).toEqual(files);
    const times = (await adminPool().query('SELECT applied_at FROM survey.schema_migrations ORDER BY name')).rows.map((x) => +x.applied_at);
    expect([...times].sort((a, b) => a - b)).toEqual(times); // inscrites dans l'ordre des numéros
  });

  it('idempotence du mécanisme : une nouvelle exécution n\'applique rien et ne change ni les inscriptions ni les droits', async () => {
    const snap = async () => JSON.stringify((await adminPool().query(
      `SELECT c.relname, c.relacl::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'survey' AND c.relkind IN ('r','S') ORDER BY 1`
    )).rows) + JSON.stringify((await adminPool().query('SELECT name FROM survey.schema_migrations ORDER BY name')).rows);
    const a = await snap();
    expect((await runSurveyMigrations({ migratorUrl: migratorUrl() })).applied).toEqual([]);
    expect(await snap()).toBe(a);
  });

  it('les en-têtes de rôle sont respectés : seules la 007, la 011 et la 017 s\'exécutent sous survey_rate_owner', () => {
    const roles = files.map((f) => ({ f, role: (/^--\s*survey-role:\s*(\w+)/m.exec(fs.readFileSync(path.join(DIR, f), 'utf8').split('\n').slice(0, 3).join('\n')) || [])[1] || 'survey_owner' }));
    expect(roles.filter((r) => r.role === 'survey_rate_owner').map((r) => r.f)).toEqual(['007_rate_limiter.sql', '011_rate_limiter_fixed_thresholds.sql', '017_login_lockout_per_address.sql']);
  });

  it('aucune migration n\'écrit hors du schéma survey (aucun objet public créé, modifié ou supprimé)', async () => {
    expect(await publicSnapshot()).toBe(before);
    for (const f of files) {
      const sql = fs.readFileSync(path.join(DIR, f), 'utf8').replace(/--.*$/gm, '');
      expect({ f, touchesPublic: /\bpublic\./i.test(sql) }).toEqual({ f, touchesPublic: false });
      expect({ f, createsExtension: /CREATE\s+EXTENSION/i.test(sql) }).toEqual({ f, createsExtension: false });
    }
  });

  it('privilèges réels des objets créés : aucun objet n\'appartient à un rôle de connexion', async () => {
    const owners = (await adminPool().query(
      `SELECT DISTINCT pg_get_userbyid(c.relowner) AS owner FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'survey'`
    )).rows.map((r) => r.owner).sort();
    expect(owners).toEqual(['survey_owner', 'survey_rate_owner']);
  });
});
