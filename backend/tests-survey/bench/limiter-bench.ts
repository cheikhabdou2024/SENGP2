/**
 * Benchmark REPRODUCTIBLE du limiteur Survey (et du flux de connexion), contre une base PostgreSQL JETABLE locale.
 *
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/sengp_test \
 *     node tests-survey/bench/run.js [--ops 600] [--rounds 3] [--concurrency 1,4,8,10] [--bcrypt-rounds 4] [--out rapport.json]
 *
 * Distingue, pour chaque niveau de concurrence :
 *   - latence PostgreSQL de base (SELECT 1) et temps d'exécution CÔTÉ SERVEUR (échantillon via EXPLAIN ANALYZE, sans le réseau ni le pilote) ;
 *   - latence de RÉSERVATION (rate_reserve_login), de FINALISATION (rate_finalize_login) et de CONSOMMATION (rate_consume), vues du client ;
 *   - latence du flux de CONNEXION (réservation + vérification bcrypt + finalisation), phase par phase, et de la connexion HTTP complète ;
 *   - délai de la boucle d'événements Node et pauses du ramasse-miettes pendant chaque passe : un arrêt du PROCESSUS CLIENT (calcul bcrypt en JavaScript,
 *     ramasse-miettes, antivirus) se reconnaît à un délai de boucle du même ordre que la latence extrême observée, alors que le temps d'exécution côté
 *     serveur (EXPLAIN ANALYZE) reste faible ;
 *   - nombre d'opérations concurrentes (connexions simultanées, au plus 10 : survey_app est limité à 15 connexions).
 * Chaque passe relève aussi les points de contrôle (checkpoints) PostgreSQL et la position temporelle des valeurs aberrantes, pour relier une
 * latence extrême à un événement système plutôt que de la supposer « bruit ». Les résultats dépendent de la machine : les comparer à `select1`.
 */
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import { monitorEventLoopDelay, PerformanceObserver } from 'perf_hooks';
import { Pool } from 'pg';

process.env.NODE_ENV = 'test';
// survey_app est limité à 15 connexions : pool de l'application (flux HTTP) réduit à 3, pool du benchmark = concurrence (10 au plus).
process.env.SURVEY_DB_POOL_MAX ??= '3';
process.env.JWT_SECRET ??= 'bench-main-secret-different-from-survey';
process.env.SURVEY_JWT_SECRET ??= 'survey-bench-secret-0123456789abcdef-0123456789';
process.env.SURVEY_ERASURE_HMAC_KEY ??= 'erasure-bench-key-0123456789abcdef-0123456789';

const arg = (n: string, d: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 ? process.argv[i + 1] : d;
};
const OPS = parseInt(arg('ops', '600'), 10);
const ROUNDS = parseInt(arg('rounds', '3'), 10);
const LEVELS = arg('concurrency', '1,4,8,10').split(',').map((x) => parseInt(x, 10));
process.env.BCRYPT_ROUNDS = arg('bcrypt-rounds', '4');
const OUT = arg('out', '');
// Expérience de DIAGNOSTIC uniquement (jamais un réglage de production) : `--synchronous-commit off` retire l'attente du vidage du journal (WAL) au COMMIT,
// pour vérifier si des pics d'environ 1 s viennent du disque. Ne modifie ni le limiteur ni ses garanties.
const SYNC_COMMIT = arg('synchronous-commit', 'default');
if (Math.max(...LEVELS) > 10) throw new Error('survey_app est limité à 15 connexions (3 pour le pool de l\'application) : concurrence maximale 10');

interface Stat { n: number; p50: number; p95: number; p99: number; max: number; over50ms: number }
const stat = (xs: number[]): Stat => {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(s.length * p))];
  const r = (v: number) => +v.toFixed(2);
  return { n: s.length, p50: r(q(0.5)), p95: r(q(0.95)), p99: r(q(0.99)), max: r(s[s.length - 1]), over50ms: s.filter((x) => x > 50).length };
};
const now = () => Number(process.hrtime.bigint()) / 1e6;

/** Exécute `total` tâches avec au plus `conc` simultanées ; renvoie le résultat de chaque tâche. */
async function pool<T>(total: number, conc: number, task: (i: number) => Promise<T>): Promise<T[]> {
  const out: T[] = new Array(total);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(conc, total) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= total) return;
      out[i] = await task(i);
    }
  }));
  return out;
}

(async () => {
  // Chargé APRÈS la pose de l'environnement.
  /* eslint-disable @typescript-eslint/no-var-requires */
  const harness = require('../integration/harness') as typeof import('../integration/harness');
  const limiter = require('../../src/survey/rateLimit/limiter') as typeof import('../../src/survey/rateLimit/limiter');
  const accounts = require('../../src/survey/accounts.service') as typeof import('../../src/survey/accounts.service');
  const request = require('supertest') as typeof import('supertest');
  const { createSurveyApp } = require('../../src/survey/app') as typeof import('../../src/survey/app');
  /* eslint-enable @typescript-eslint/no-var-requires */
  const secret = process.env.SURVEY_JWT_SECRET as string;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  (require('../../src/survey/log') as typeof import('../../src/survey/log')).setLogSink(() => undefined); // journaux de l'application : pas dans la mesure
  await harness.resetSurveyDatabase();
  const admin = harness.adminPool();
  if (SYNC_COMMIT === 'off') await admin.query("ALTER ROLE survey_app SET synchronous_commit = off");
  const info = {
    when: new Date().toISOString(), platform: `${os.platform()} ${os.release()} ${os.arch()}`, cpus: os.cpus().length, cpu: os.cpus()[0]?.model,
    synchronous_commit_experiment: SYNC_COMMIT, node: process.version, ops_per_phase: OPS, rounds: ROUNDS, levels: LEVELS, bcrypt_rounds: process.env.BCRYPT_ROUNDS,
    postgres: (await admin.query('SHOW server_version')).rows[0].server_version,
    pg_settings: Object.fromEntries((await admin.query(`SELECT name, setting FROM pg_settings WHERE name IN ('fsync','synchronous_commit','full_page_writes','wal_sync_method','shared_buffers','max_wal_size','checkpoint_timeout')`)).rows.map((r) => [r.name, r.setting])),
  };
  const checkpoints = async () => {
    const r = (await admin.query(`SELECT to_regclass('pg_stat_checkpointer') IS NOT NULL AS new`)).rows[0].new;
    const q = r ? 'SELECT num_timed AS t, num_requested AS r FROM pg_stat_checkpointer' : 'SELECT checkpoints_timed AS t, checkpoints_req AS r FROM pg_stat_bgwriter';
    const x = (await admin.query(q)).rows[0];
    return Number(x.t) + Number(x.r);
  };

  // Comptes pour le flux de connexion (autant que d'opérations, un par essai : aucun blocage).
  const PW = 'Bench-Passw0rd!x';
  const N_ACC = Math.min(OPS, 200);
  const emails: string[] = [];
  for (let i = 0; i < N_ACC; i++) {
    const email = `bench${i}@survey.test`;
    const a = await accounts.createAccount({ email, full_name: `Bench ${i}`, role: 'investigator', password: PW }, null);
    await admin.query('UPDATE survey.accounts SET must_change_password = FALSE WHERE id = $1', [a.id]);
    emails.push(email);
  }
  const app = createSurveyApp({ NODE_ENV: 'test', SURVEY_TRUST_PROXY_HOPS: '0' } as NodeJS.ProcessEnv);
  const results: Array<Record<string, unknown>> = [];

  for (const conc of LEVELS) {
    for (let round = 1; round <= ROUNDS; round++) {
      await admin.query('TRUNCATE survey.rate_events');
      const db = new Pool({ connectionString: harness.appUrl(), max: conc });
      db.on('error', () => undefined);
      await db.query('SELECT 1'); // échauffement de la connexion
      const ck0 = await checkpoints();
      const loop = monitorEventLoopDelay({ resolution: 10 });
      let gcMax = 0, gcTotal = 0, gcCount = 0;
      const gcObs = new PerformanceObserver((list) => list.getEntries().forEach((e) => { gcMax = Math.max(gcMax, e.duration); gcTotal += e.duration; gcCount++; }));
      gcObs.observe({ entryTypes: ['gc'] });
      loop.enable();
      const t0 = now();
      const slow: Array<{ phase: string; at_ms: number; ms: number }> = [];
      const timed = async <T>(phase: string, fn: () => Promise<T>, sink: number[]): Promise<T> => {
        const s = now();
        const v = await fn();
        const ms = now() - s;
        sink.push(ms);
        if (ms > 50) slow.push({ phase, at_ms: +(s - t0).toFixed(0), ms: +ms.toFixed(1) });
        return v;
      };
      const sharedReserve: number[] = [], sharedFinalize: number[] = [];
      const select1: number[] = [], reserve: number[] = [], finalize: number[] = [], consume: number[] = [], serverReserve: number[] = [];
      const flowReserve: number[] = [], flowVerify: number[] = [], flowFinalize: number[] = [], flowTotal: number[] = [], http: number[] = [];

      await pool(OPS, conc, () => timed('select1', () => db.query('SELECT 1'), select1));

      // Réservation puis finalisation, mesurées séparément (clés distinctes : aucun refus).
      const reservations = await pool(OPS, conc, async (i) => {
        const r = await timed('reserve', () => limiter.reserveLogin(secret, `198.51.${Math.floor(i / 250)}.${(i % 250) + 1}`, `user${round}-${i}@survey.test`, db), reserve);
        return r.allowed ? r.reservation : null;
      });
      await pool(OPS, conc, async (i) => {
        const r = reservations[i];
        if (r) await timed('finalize', () => limiter.finalizeLogin(r, true, db), finalize);
      });
      // Scénario REPRÉSENTATIF de l'équipe : toutes les connexions partagent UNE adresse (mêmes verrous consultatifs, sérialisés) avec des comptes distincts.
      // Au plus 150 échecs par adresse sont admis en 15 min : on finalise en succès au fur et à mesure (les succès ne consomment pas ce quota).
      await pool(Math.min(OPS, 280), conc, async (i) => {
        const r = await timed('reserve_shared_ip', () => limiter.reserveLogin(secret, '192.0.2.77', `team${round}-${i}@survey.test`, db), sharedReserve);
        if (r.allowed) await timed('finalize_shared_ip', () => limiter.finalizeLogin(r.reservation, true, db), sharedFinalize);
      });
      await pool(OPS, conc, (i) => timed('consume', () => limiter.consume(secret, 'read', `acc-${i % 50}`.padEnd(36, '0'), db), consume));

      // Temps d'exécution CÔTÉ SERVEUR (échantillon : 1 appel sur 10, via EXPLAIN ANALYZE ; l'appel est réellement exécuté).
      await pool(Math.floor(OPS / 10), conc, async (i) => {
        const k1 = crypto.randomBytes(32), k2 = crypto.randomBytes(32);
        const r = await db.query('EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) SELECT * FROM survey.rate_reserve_login($1, $2, $3, $4)', [crypto.randomUUID(), k1, k2, crypto.randomBytes(32)]);
        serverReserve.push(r.rows[0]['QUERY PLAN'][0]['Execution Time']);
        void i;
      });

      // Flux de connexion en trois phases (comme la route), sous concurrence.
      await pool(N_ACC, conc, async (i) => {
        const s = now();
        const r = await timed('flow_reserve', () => limiter.reserveLogin(secret, `203.0.${Math.floor(i / 250)}.${(i % 250) + 1}`, emails[i], db), flowReserve);
        if (!r.allowed) return;
        await timed('flow_verify', () => accounts.verifyCredentials(emails[i], PW), flowVerify);
        await timed('flow_finalize', () => limiter.finalizeLogin(r.reservation, true, db), flowFinalize);
        flowTotal.push(now() - s);
      });

      // Connexion HTTP complète (application réelle, pool de l'application).
      await pool(Math.min(N_ACC, 100), conc, async (i) => {
        await timed('http_login', async () => {
          const res = await request(app).post('/api/v1/survey/auth/login').set('X-Forwarded-For', '').send({ email: emails[i], password: PW });
          if (res.status !== 200) throw new Error(`login ${res.status}`);
        }, http);
      });

      loop.disable();
      gcObs.disconnect();
      const ck1 = await checkpoints();
      await db.end();
      results.push({
        concurrency: conc, round, elapsed_s: +((now() - t0) / 1000).toFixed(1), checkpoints_during: ck1 - ck0,
        shared_ip_reserve: stat(sharedReserve), shared_ip_finalize: stat(sharedFinalize),
        select1: stat(select1), reserve: stat(reserve), finalize: stat(finalize), consume: stat(consume), server_exec_reserve_sampled: stat(serverReserve),
        login_flow: { reserve: stat(flowReserve), verify_bcrypt_and_lookup: stat(flowVerify), finalize: stat(flowFinalize), total: stat(flowTotal) },
        http_login: stat(http),
        client_event_loop_delay_ms: { p99: +(loop.percentile(99) / 1e6).toFixed(1), max: +(loop.max / 1e6).toFixed(1) },
        client_gc: { pauses: gcCount, max_ms: +gcMax.toFixed(1), total_ms: +gcTotal.toFixed(1) },
        slowest: slow.sort((a, b) => b.ms - a.ms).slice(0, 5),
      });
      process.stderr.write(`concurrence ${conc} passe ${round} : reserve p95=${stat(reserve).p95}ms max=${stat(reserve).max}ms ; finalize p95=${stat(finalize).p95}ms ; checkpoints=${ck1 - ck0}\n`);
    }
  }
  const report = { info, results };
  if (OUT) fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
  // Synthèse lisible.
  const row = (k: string, s: Stat) => `${k.padEnd(14)} n=${String(s.n).padEnd(4)} p50=${String(s.p50).padEnd(7)} p95=${String(s.p95).padEnd(7)} p99=${String(s.p99).padEnd(7)} max=${String(s.max).padEnd(8)} >50ms=${s.over50ms}`;
  console.log(JSON.stringify(info));
  for (const r of results as any[]) {
    console.log(`\n== concurrence ${r.concurrency}, passe ${r.round} (checkpoints PostgreSQL pendant la passe : ${r.checkpoints_during}) ==`);
    for (const k of ['select1', 'reserve', 'finalize', 'consume', 'server_exec_reserve_sampled']) console.log(row(k, r[k]));
    for (const k of Object.keys(r.login_flow)) console.log(row(`flow.${k}`.slice(0, 14), r.login_flow[k]));
    console.log(row('http_login', r.http_login));
    console.log(`boucle d'événements client : p99=${r.client_event_loop_delay_ms.p99}ms max=${r.client_event_loop_delay_ms.max}ms ; ramasse-miettes : ${r.client_gc.pauses} pauses, max ${r.client_gc.max_ms}ms, total ${r.client_gc.total_ms}ms`);
    if (r.slowest.length) console.log('plus lents :', JSON.stringify(r.slowest));
  }
  await harness.closeAll();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
