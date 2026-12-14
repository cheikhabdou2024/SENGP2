import fs from 'fs';
import { Client, Pool } from 'pg';
import { buildClientConfig } from '../../src/survey/db';

/**
 * TLS strict vers PostgreSQL : bonne CA, mauvaise CA, mauvais nom d'hôte, TLS absent côté serveur.
 * Nécessite un serveur PostgreSQL AVEC TLS et une CA de test (voir tests-survey/tls/gen-certs.sh) :
 *   SURVEY_TLS_TEST_URL  = postgres://postgres:postgres@localhost:<port>/postgres        (nom d'hôte « localhost », seul SAN du certificat)
 *   SURVEY_TLS_TEST_CA   = <dossier>/ca.crt          SURVEY_TLS_TEST_WRONG_CA = <dossier>/wrong-ca.crt
 * Non défini : la suite est ignorée localement ; la CI Survey la lance toujours (job survey-tls) et échoue si elle est ignorée.
 */
const URL_TLS = process.env.SURVEY_TLS_TEST_URL;
const CA = process.env.SURVEY_TLS_TEST_CA;
const WRONG_CA = process.env.SURVEY_TLS_TEST_WRONG_CA;
const enabled = !!(URL_TLS && CA && WRONG_CA);
const suite = enabled ? describe : describe.skip;

if (!enabled && process.env.CI) throw new Error('TLS test suite must not be skipped in CI');

const withMode = (u: string, host?: string) => {
  const x = new URL(u);
  if (host) x.hostname = host;
  x.search = '?sslmode=verify-full';
  return x.toString();
};
const connectWith = async (url: string, caFile: string) => {
  const c = new Client(buildClientConfig(url, { production: false, caFile }));
  await c.connect();
  return c;
};

suite('TLS vers PostgreSQL', () => {
  it('bonne CA, bon nom d\'hôte : connexion chiffrée et vérifiée', async () => {
    const c = await connectWith(withMode(URL_TLS!), CA!);
    try {
      const r = await c.query('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()');
      expect(r.rows[0].ssl).toBe(true);
    } finally {
      await c.end();
    }
  });

  it('mauvaise CA : refus (certificat non vérifiable)', async () => {
    await expect(connectWith(withMode(URL_TLS!), WRONG_CA!)).rejects.toThrow(/self[- ]signed|unable to (verify|get)|certificate/i);
  });

  it('mauvais nom d\'hôte (adresse IP absente du certificat) : refus', async () => {
    await expect(connectWith(withMode(URL_TLS!, '127.0.0.1'), CA!)).rejects.toThrow(/IP|altnames|hostname|does not match|certificate/i);
  });

  it('bundle RDS officiel contre un serveur de test : refus (la CA de test n\'y figure pas)', async () => {
    await expect(connectWith(withMode(URL_TLS!), `${__dirname}/../../certs/rds-global-bundle.pem`)).rejects.toThrow(/self[- ]signed|unable to (verify|get)|certificate/i);
  });

  it('TLS désactivé côté serveur : refus', async () => {
    const plain = process.env.TEST_DATABASE_URL as string;
    await expect(connectWith(withMode(plain, 'localhost'), CA!)).rejects.toThrow(/does not support SSL|ssl/i);
  });

  it('pool de l\'application avec SURVEY_DB_CA_FILE (hors production) : requêtes chiffrées', async () => {
    const cfg = buildClientConfig(withMode(URL_TLS!), { production: false, caFile: CA });
    const pool = new Pool(cfg);
    try {
      expect((await pool.query('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()')).rows[0].ssl).toBe(true);
    } finally {
      await pool.end();
    }
    expect(fs.existsSync(CA!)).toBe(true);
  });
});
