import crypto from 'crypto';
import { Pool } from 'pg';
import { adminPool, api, appUrl, closeAll, resetData, resetSurveyDatabase, SURVEY_SECRET } from './harness';
import { createAccount } from '../../src/survey/accounts.service';
import { hmacKey } from '../../src/survey/rateLimit/keys';
import { mk as mkTestUser } from './helpers';
import {
  LimiterUnavailable, consume, finalizeLogin, purgeRateEvents, reserveLogin, resetAccountFailures,
} from '../../src/survey/rateLimit/limiter';

/** Limiteur : fenêtre exacte de 15 minutes, atomicité sous concurrence, partage entre instances, échec fermé. */
const EMAIL = 'cible@survey.test';
let poolA: Pool;
let poolB: Pool;

// survey_app est limité à 15 connexions. Le test « base inaccessible » coupe volontairement ces connexions : les erreurs d'inactivité sont attendues.
const pool = (max = 6) => new Pool({ connectionString: appUrl(), max }).on('error', () => undefined);

beforeAll(async () => {
  await resetSurveyDatabase();
  poolA = pool();
  poolB = pool();
});
beforeEach(resetData);
afterAll(async () => {
  await poolA.end();
  await poolB.end();
  await closeAll();
});

const ipN = (n: number) => `198.51.${Math.floor(n / 250)}.${(n % 250) + 1}`;
const counts = async (bucket: string, outcome?: string) =>
  (await adminPool().query(`SELECT count(*)::int n FROM survey.rate_events WHERE bucket = $1 AND ($2::text IS NULL OR outcome = $2)`, [bucket, outcome ?? null])).rows[0].n as number;
const accountKey = (email = EMAIL) => hmacKey(SURVEY_SECRET, 'email', email);
const ipKey = (ip: string) => hmacKey(SURVEY_SECRET, 'ip', ip);
const pairKey = (ip: string, email = EMAIL) => hmacKey(SURVEY_SECRET, 'account', `${email}|${ip}`);

/** Insère un événement à un âge précis (secondes), comme si la requête avait eu lieu à ce moment. */
async function insertEvent(bucket: string, key: Buffer, ageSeconds: number, outcome = 'failure') {
  await adminPool().query(
    `INSERT INTO survey.rate_events (request_id, bucket, key_hash, occurred_at, outcome) VALUES ($1, $2, $3, clock_timestamp() - make_interval(secs => $4), $5)`,
    [crypto.randomUUID(), bucket, key, ageSeconds, outcome]
  );
}

describe('fenêtre glissante EXACTE de 15 minutes', () => {
  it('un événement encore dans la fenêtre compte, un événement plus ancien que 15 minutes ne compte pas', async () => {
    // 5 échecs vieux de 15 min + 1 s : hors fenêtre → la réservation passe.
    for (let i = 0; i < 5; i++) await insertEvent('login_pair_failure', pairKey(ipN(1)), 15 * 60 + 1);
    expect((await reserveLogin(SURVEY_SECRET, ipN(1), EMAIL, poolA)).allowed).toBe(true);
    await resetData();
    // 5 échecs qui sortiront de la fenêtre dans 3 s : toujours comptés → refus.
    for (let i = 0; i < 5; i++) await insertEvent('login_pair_failure', pairKey(ipN(1)), 15 * 60 - 3);
    const r = await reserveLogin(SURVEY_SECRET, ipN(1), EMAIL, poolA);
    expect(r.allowed).toBe(false);
  });

  it('Retry-After = moment où sort de la fenêtre l\'événement dont la sortie libère la limite', async () => {
    // 5 échecs d'âges 14m50s, 10m, 5m, 3m, 1m : il faut que le PLUS ANCIEN sorte → ~10 s.
    for (const age of [14 * 60 + 50, 600, 300, 180, 60]) await insertEvent('login_pair_failure', pairKey(ipN(2)), age);
    const r = await reserveLogin(SURVEY_SECRET, ipN(2), EMAIL, poolA);
    if (r.allowed) throw new Error('should be blocked');
    expect(r.bucket).toBe('login_pair_failure');
    expect(r.retryAfterSeconds).toBeGreaterThanOrEqual(9);
    expect(r.retryAfterSeconds).toBeLessThanOrEqual(11);
  });

  it('avec plus d\'événements que la limite, Retry-After vise le (n − limite + 1)-ième plus ancien', async () => {
    // 7 événements, limite 5 : il faut que 3 sortent ; le 3e plus ancien a 12 min → 180 s.
    for (const age of [14 * 60, 13 * 60, 12 * 60, 6 * 60, 5 * 60, 4 * 60, 3 * 60]) await insertEvent('login_pair_failure', pairKey(ipN(3)), age);
    const r = await reserveLogin(SURVEY_SECRET, ipN(3), EMAIL, poolA);
    if (r.allowed) throw new Error('should be blocked');
    expect(r.retryAfterSeconds).toBeGreaterThanOrEqual(179);
    expect(r.retryAfterSeconds).toBeLessThanOrEqual(181);
  });

  it('plusieurs limites bloquantes : Retry-After = le plus long', async () => {
    for (let i = 0; i < 5; i++) await insertEvent('login_pair_failure', pairKey(ipN(4)), 14 * 60 + 30); // libère dans 30 s
    for (let i = 0; i < 150; i++) await insertEvent('login_ip_failure', ipKey(ipN(4)), 5 * 60); // libère dans 10 min
    const r = await reserveLogin(SURVEY_SECRET, ipN(4), EMAIL, poolA);
    if (r.allowed) throw new Error('should be blocked');
    expect(r.retryAfterSeconds).toBeGreaterThanOrEqual(599);
    expect(r.retryAfterSeconds).toBeLessThanOrEqual(601);
  });
});

describe('atomicité sous concurrence', () => {
  it('200 tentatives erronées simultanées depuis la MÊME adresse sur le même compte : au plus 5 réservations, aucun événement partiel', async () => {
    const results = await Promise.all(Array.from({ length: 200 }, (_, i) => reserveLogin(SURVEY_SECRET, ipN(7), EMAIL, i % 2 ? poolA : poolB)));
    const allowed = results.filter((r) => r.allowed);
    expect(allowed).toHaveLength(5);
    expect(await counts('login_pair_failure', 'pending')).toBe(5);
    expect(await counts('login_account_failure', 'pending')).toBe(5);
    // Les refus n'ont laissé AUCUNE trace : exactement 5 événements par compartiment.
    expect(await counts('login_ip_total')).toBe(5);
    expect(await counts('login_ip_failure')).toBe(5);
    expect((await adminPool().query('SELECT count(*)::int n FROM survey.rate_events')).rows[0].n).toBe(20);
    const blocked = results.filter((r) => !r.allowed) as Array<{ retryAfterSeconds: number; bucket: string }>;
    expect(blocked.every((b) => b.bucket === 'login_pair_failure' && b.retryAfterSeconds >= 1)).toBe(true);
  }, 120000);

  it('200 tentatives erronées simultanées depuis 200 adresses sur le même compte : le plafond global de 50 est appliqué exactement', async () => {
    const results = await Promise.all(Array.from({ length: 200 }, (_, i) => reserveLogin(SURVEY_SECRET, ipN(i), EMAIL, i % 2 ? poolA : poolB)));
    expect(results.filter((r) => r.allowed)).toHaveLength(50);
    expect(await counts('login_account_failure', 'pending')).toBe(50);
    expect(await counts('login_pair_failure', 'pending')).toBe(50);
    expect((await adminPool().query('SELECT count(*)::int n FROM survey.rate_events')).rows[0].n).toBe(200);
    const blocked = results.filter((r) => !r.allowed) as Array<{ bucket: string }>;
    expect(blocked.every((b) => b.bucket === 'login_account_failure')).toBe(true);
  }, 120000);

  it('5 échecs depuis une adresse ne bloquent pas le même compte depuis une autre adresse (un tiers ne peut pas verrouiller un administrateur)', async () => {
    for (let i = 0; i < 5; i++) expect((await reserveLogin(SURVEY_SECRET, ipN(8), EMAIL, poolA)).allowed).toBe(true);
    const attacker = await reserveLogin(SURVEY_SECRET, ipN(8), EMAIL, poolA);
    expect(attacker.allowed).toBe(false);
    expect((await reserveLogin(SURVEY_SECRET, ipN(9), EMAIL, poolA)).allowed).toBe(true); // l'utilisateur légitime, autre adresse
  });

  it('150 échecs par adresse : limite appliquée exactement (comptes tous différents)', async () => {
    const results: boolean[] = [];
    for (let batch = 0; batch < 4; batch++) {
      const r = await Promise.all(Array.from({ length: 50 }, (_, i) => reserveLogin(SURVEY_SECRET, '203.0.113.9', `user${batch * 50 + i}@survey.test`, batch % 2 ? poolA : poolB)));
      results.push(...r.map((x) => x.allowed));
    }
    expect(results.filter(Boolean)).toHaveLength(150);
    expect(await counts('login_ip_failure', 'pending')).toBe(150);
    const next = await reserveLogin(SURVEY_SECRET, '203.0.113.9', 'another@survey.test', poolA);
    if (next.allowed) throw new Error('should be blocked');
    expect(next.bucket).toBe('login_ip_failure');
  }, 180000);

  it('300 tentatives par adresse (succès compris) : limite totale appliquée exactement ; les succès ne consomment pas le quota d\'échecs', async () => {
    let ok = 0;
    for (let batch = 0; batch < 8; batch++) {
      const rs = await Promise.all(Array.from({ length: 40 }, (_, i) => reserveLogin(SURVEY_SECRET, '203.0.113.10', `ok${batch * 40 + i}@survey.test`, batch % 2 ? poolA : poolB)));
      for (const r of rs) {
        if (r.allowed) {
          ok++;
          await finalizeLogin(r.reservation, true, poolA);
        }
      }
    }
    expect(ok).toBe(300);
    expect(await counts('login_ip_total')).toBe(300);
    expect(await counts('login_ip_failure', 'success')).toBe(300); // plus comptés comme échecs
    const next = await reserveLogin(SURVEY_SECRET, '203.0.113.10', 'x@survey.test', poolA);
    if (next.allowed) throw new Error('should be blocked');
    expect(next.bucket).toBe('login_ip_total');
  }, 240000);

  it('deux instances partageant la même base voient les mêmes compteurs', async () => {
    const out = await Promise.all([
      ...[1, 2, 3].map(() => reserveLogin(SURVEY_SECRET, ipN(1), EMAIL, poolA)),
      ...[4, 5, 6].map(() => reserveLogin(SURVEY_SECRET, ipN(1), EMAIL, poolB)),
    ]);
    expect(out.filter((r) => r.allowed)).toHaveLength(5);
    const c1 = await consume(SURVEY_SECRET, 'read', crypto.randomUUID(), poolA);
    expect(c1.allowed).toBe(true);
  });

  it('rate_consume : exactement la limite sous concurrence, Retry-After cohérent', async () => {
    const key = hmacKey(SURVEY_SECRET, 'account', 'acc-1');
    const rs = await Promise.all(
      Array.from({ length: 150 }, (_, i) =>
        (i % 2 ? poolA : poolB).query('SELECT * FROM survey.rate_consume($1, $2, $3)', [crypto.randomUUID(), 'write', key])
      )
    );
    // Seuil d'écriture fixé en base (120 / 15 min) : exactement 120 acceptées sur 150 requêtes simultanées.
    expect(rs.filter((r) => r.rows[0].allowed)).toHaveLength(120);
    const denied = rs.find((r) => !r.rows[0].allowed)!.rows[0];
    expect(denied.retry_after_seconds).toBeGreaterThanOrEqual(890); // marge : 150 requêtes simultanées peuvent durer plusieurs secondes sur une machine chargée
    expect(denied.retry_after_seconds).toBeLessThanOrEqual(900);
    expect(await counts('write', 'consumed')).toBe(120);
  });

  it('les lectures et les écritures ont des compartiments distincts, par compte', async () => {
    const a = crypto.randomUUID();
    const b = crypto.randomUUID();
    expect((await consume(SURVEY_SECRET, 'read', a, poolA)).allowed).toBe(true);
    expect((await consume(SURVEY_SECRET, 'write', a, poolA)).allowed).toBe(true);
    expect((await consume(SURVEY_SECRET, 'read', b, poolA)).allowed).toBe(true);
    expect(await counts('read')).toBe(2);
    expect(await counts('write')).toBe(1);
  });
});

describe('finalisation', () => {
  it('succès concurrent et échec concurrent : chaque finalisation ne touche que son request_id', async () => {
    const a = await reserveLogin(SURVEY_SECRET, ipN(10), EMAIL, poolA);
    const b = await reserveLogin(SURVEY_SECRET, ipN(10), EMAIL, poolB);
    if (!a.allowed || !b.allowed) throw new Error('blocked');
    await Promise.all([finalizeLogin(a.reservation, true, poolA), finalizeLogin(b.reservation, false, poolB)]);
    const rows = (await adminPool().query('SELECT request_id, bucket, outcome FROM survey.rate_events ORDER BY id')).rows;
    const of = (r: { reservation: { requestId: string } }, bucket: string) => rows.find((x) => x.request_id === r.reservation.requestId && x.bucket === bucket).outcome;
    expect(['login_ip_total', 'login_ip_failure', 'login_account_failure', 'login_pair_failure'].map((k) => of(a, k))).toEqual(['success', 'success', 'success', 'success']);
    expect(['login_ip_total', 'login_ip_failure', 'login_account_failure', 'login_pair_failure'].map((k) => of(b, k))).toEqual(['failure', 'failure', 'failure', 'failure']);
    // La tentative réussie compte toujours dans le total par adresse, mais plus dans les échecs.
    const next = await reserveLogin(SURVEY_SECRET, ipN(10), EMAIL, poolA);
    if (!next.allowed) throw new Error('blocked');
    expect(next.counts).toEqual({ ipTotal: 3, ipFailure: 2, accountFailure: 2 });
  });

  it('idempotente ; un résultat contradictoire est refusé ; une clé qui ne correspond pas est refusée ; une réservation inconnue est refusée', async () => {
    const a = await reserveLogin(SURVEY_SECRET, ipN(11), EMAIL, poolA);
    if (!a.allowed) throw new Error('blocked');
    await finalizeLogin(a.reservation, false, poolA);
    await finalizeLogin(a.reservation, false, poolA); // répétée : sans effet
    expect(await counts('login_account_failure', 'failure')).toBe(1);
    await expect(finalizeLogin(a.reservation, true, poolA)).rejects.toBeInstanceOf(LimiterUnavailable);
    expect(await counts('login_account_failure', 'failure')).toBe(1);

    const b = await reserveLogin(SURVEY_SECRET, ipN(12), EMAIL, poolA);
    if (!b.allowed) throw new Error('blocked');
    const wrongKeys = { ...b.reservation, accountKey: accountKey('autre@survey.test') };
    await expect(finalizeLogin(wrongKeys, true, poolA)).rejects.toBeInstanceOf(LimiterUnavailable);
    await expect(finalizeLogin({ ...b.reservation, pairKey: pairKey('203.0.113.250') }, true, poolA)).rejects.toBeInstanceOf(LimiterUnavailable);
    expect(await counts('login_account_failure', 'pending')).toBe(1);
    await expect(finalizeLogin({ ...b.reservation, requestId: crypto.randomUUID() }, true, poolA)).rejects.toBeInstanceOf(LimiterUnavailable);
  });

  it('processus interrompu après la réservation : les événements « pending » restent comptés jusqu\'à expiration', async () => {
    const rs = [];
    for (let i = 0; i < 5; i++) rs.push(await reserveLogin(SURVEY_SECRET, ipN(20), EMAIL, poolA)); // jamais finalisées
    expect(rs.every((r) => r.allowed)).toBe(true);
    const blocked = await reserveLogin(SURVEY_SECRET, ipN(20), EMAIL, poolA);
    expect(blocked.allowed).toBe(false);
    // Elles expirent d'elles-mêmes : on recule leur horodatage de 16 minutes.
    await adminPool().query(`UPDATE survey.rate_events SET occurred_at = occurred_at - interval '16 minutes'`);
    expect((await reserveLogin(SURVEY_SECRET, ipN(20), EMAIL, poolA)).allowed).toBe(true);
  });

  it('l\'unicité (request_id, bucket) interdit de doubler une réservation', async () => {
    const id = crypto.randomUUID();
    const ins = () => adminPool().query(`INSERT INTO survey.rate_events (request_id, bucket, key_hash, occurred_at, outcome) VALUES ($1, 'read', $2, now(), 'consumed')`, [id, accountKey()]);
    await ins();
    await expect(ins()).rejects.toMatchObject({ code: '23505' });
  });
});

describe('remise à zéro par un administrateur', () => {
  it('rate_reset_account vide les échecs de CE compte seulement', async () => {
    for (let i = 0; i < 5; i++) await reserveLogin(SURVEY_SECRET, ipN(40), EMAIL, poolA);
    await reserveLogin(SURVEY_SECRET, ipN(50), 'autre@survey.test', poolA);
    expect((await reserveLogin(SURVEY_SECRET, ipN(40), EMAIL, poolA)).allowed).toBe(false);
    expect(await resetAccountFailures(SURVEY_SECRET, EMAIL, poolA)).toBe(5);
    expect((await reserveLogin(SURVEY_SECRET, ipN(40), EMAIL, poolA)).allowed).toBe(true);
    expect(await counts('login_account_failure')).toBe(2 /* autre@ + la nouvelle */);
    expect(await counts('login_pair_failure')).toBe(2); // les échecs par couple de ce compte sont aussi remis à zéro
    expect(await counts('login_ip_failure')).toBe(7); // les compteurs par adresse ne sont pas touchés
  });
});

describe('purge', () => {
  it('supprime les événements de plus de 24 h, au plus une fois par minute', async () => {
    await insertEvent('read', accountKey(), 25 * 3600, 'consumed');
    await insertEvent('read', accountKey('b@survey.test'), 3600, 'consumed');
    expect(await purgeRateEvents(poolA)).toBe(1);
    expect(await counts('read')).toBe(1);
    await insertEvent('read', accountKey('c@survey.test'), 26 * 3600, 'consumed');
    expect(await purgeRateEvents(poolB)).toBe(0); // moins d'une minute depuis la dernière purge
    expect(await counts('read')).toBe(2);
    await adminPool().query(`UPDATE survey.rate_state SET last_purge_at = now() - interval '2 minutes'`);
    expect(await purgeRateEvents(poolB)).toBe(1);
  });
});

describe('contrôles des fonctions', () => {
  it('refusent les clés mal formées, les compartiments invalides et les anciennes signatures à seuil contrôlé par le client', async () => {
    const q = (sql: string, p: unknown[]) => poolA.query(sql, p);
    await expect(q('SELECT * FROM survey.rate_reserve_login($1,$2,$3,$4)', [crypto.randomUUID(), Buffer.from('short'), accountKey(), accountKey()])).rejects.toMatchObject({ code: '22023' });
    await expect(q('SELECT * FROM survey.rate_reserve_login($1,$2,$3,$4)', [crypto.randomUUID(), accountKey(), Buffer.from('short'), accountKey()])).rejects.toMatchObject({ code: '22023' });
    await expect(q('SELECT * FROM survey.rate_consume($1,$2,$3)', [crypto.randomUUID(), 'login_ip_total', accountKey()])).rejects.toMatchObject({ code: '22023' });
    await expect(q('SELECT * FROM survey.rate_consume($1,$2,$3)', [crypto.randomUUID(), 'read', Buffer.from('short')])).rejects.toMatchObject({ code: '22023' });
    await expect(q('SELECT * FROM survey.rate_consume($1,$2,$3)', [crypto.randomUUID(), null, accountKey()])).rejects.toMatchObject({ code: '22023' });
    await expect(q('SELECT * FROM survey.rate_reserve_login($1,$2,$3,$4)', [crypto.randomUUID(), accountKey(), accountKey(), Buffer.from('short')])).rejects.toMatchObject({ code: '22023' });
    // La signature à trois clés (avant la migration 017) et les anciennes signatures avec paramètres de seuil ne sont plus exposées.
    await expect(q('SELECT * FROM survey.rate_reserve_login($1,$2,$3)', [crypto.randomUUID(), accountKey(), accountKey()])).rejects.toMatchObject({ code: '42883' });
    await expect(q('SELECT * FROM survey.rate_reserve_login($1,$2,$3,$4,$5,$6)', [crypto.randomUUID(), accountKey(), accountKey(), 1, 1, 1])).rejects.toMatchObject({ code: '42883' });
    await expect(q('SELECT * FROM survey.rate_consume($1,$2,$3,$4)', [crypto.randomUUID(), 'read', accountKey(), 1])).rejects.toMatchObject({ code: '42883' });
  });
});

describe('échec fermé : le limiteur ou la base indisponible', () => {
  const PW = 'Survey-Passw0rd!x';
  async function admin(role: 'survey_admin' | 'investigator') {
    if (role === 'survey_admin') {
      const user = await mkTestUser('survey_admin');
      return { token: user.token, email: user.email };
    }
    const email = `${role}-${crypto.randomUUID().slice(0, 8)}@survey.test`;
    const a = await createAccount({ email, full_name: 'Test', role, password: PW }, null);
    await adminPool().query('UPDATE survey.accounts SET must_change_password = FALSE WHERE id = $1', [a.id]);
    const r = await api().post('/api/v1/survey/auth/login').send({ email, password: PW });
    expect(r.status).toBe(200);
    return { token: r.body.data.token as string, email };
  }

  it('sans EXECUTE sur le limiteur : login, lectures et écritures répondent 503 générique, jamais 200', async () => {
    const u = await admin('survey_admin');
    const sql = (verb: 'REVOKE' | 'GRANT') =>
      adminPool().query(`${verb} EXECUTE ON FUNCTION survey.rate_consume(uuid,text,bytea) ${verb === 'REVOKE' ? 'FROM' : 'TO'} survey_app`);
    const sql2 = (verb: 'REVOKE' | 'GRANT') =>
      adminPool().query(`${verb} EXECUTE ON FUNCTION survey.rate_reserve_login(uuid,bytea,bytea,bytea) ${verb === 'REVOKE' ? 'FROM' : 'TO'} survey_app`);
    await sql('REVOKE');
    await sql2('REVOKE');
    try {
      const auth = { Authorization: `Bearer ${u.token}` };
      const reads = await api().get('/api/v1/survey/accounts').set(auth);
      const writes = await api().post('/api/v1/survey/campaigns').set(auth).send({});
      const login = await api().post('/api/v1/survey/auth/login').send({ email: u.email, password: PW });
      for (const r of [reads, writes, login]) {
        expect(r.status).toBe(503);
        expect(r.body).toEqual({ success: false, error: 'Service temporarily unavailable', message: 'Service temporarily unavailable' });
      }
      expect((await api().get('/api/v1/survey/health')).status).toBe(200);
    } finally {
      await sql('GRANT');
      await sql2('GRANT');
    }
    expect((await api().get('/api/v1/survey/accounts').set({ Authorization: `Bearer ${u.token}` })).status).toBe(200);
  });

  it('base inaccessible : les routes métier répondent 503 générique, /ready 503 sans détail, /health 200', async () => {
    const u = await admin('survey_admin');
    await adminPool().query('ALTER ROLE survey_app CONNECTION LIMIT 0');
    await adminPool().query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'survey_app'`);
    try {
      await new Promise((r) => setTimeout(r, 300));
      const auth = { Authorization: `Bearer ${u.token}` };
      const r1 = await api().get('/api/v1/survey/accounts').set(auth);
      const r2 = await api().get('/api/v1/survey/ready');
      const r3 = await api().get('/api/v1/survey/health');
      expect(r1.status).toBe(503);
      expect(JSON.stringify(r1.body)).not.toMatch(/postgres|ECONN|too many|role|connection/i);
      expect(r2.status).toBe(503);
      expect(r2.body).toEqual({ status: 'unavailable' });
      expect(r3.status).toBe(200);
    } finally {
      await adminPool().query('ALTER ROLE survey_app CONNECTION LIMIT 15');
    }
    expect((await api().get('/api/v1/survey/ready')).status).toBe(200);
  }, 120000);
});

describe('connexion par l\'API : limiteur de bout en bout', () => {
  const PW = 'Survey-Passw0rd!x';
  const mk = async (i: number) => {
    const email = `u${i}@survey.test`;
    const a = await createAccount({ email, full_name: `User ${i}`, role: 'investigator', password: PW }, null);
    await adminPool().query('UPDATE survey.accounts SET must_change_password = FALSE WHERE id = $1', [a.id]);
    return email;
  };
  const login = (email: string, password: string) => api().post('/api/v1/survey/auth/login').send({ email, password });

  it('5 échecs → 6e essai en 429 avec Retry-After, même avec le bon mot de passe ; message générique ; compte inconnu traité pareil', async () => {
    const email = await mk(1);
    const bodies = [];
    for (let i = 0; i < 5; i++) {
      const r = await login(email, 'mauvais-mot-de-passe');
      expect(r.status).toBe(401);
      bodies.push(r.body);
    }
    // Un e-mail inconnu renvoie exactement la même réponse qu'un mauvais mot de passe.
    const unknown = await login('inconnu@survey.test', 'mauvais-mot-de-passe');
    expect(unknown.status).toBe(401);
    expect(unknown.body).toEqual(bodies[0]);
    const locked = await login(email, PW);
    expect(locked.status).toBe(429);
    expect(Number(locked.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(Number(locked.headers['retry-after'])).toBeLessThanOrEqual(900);
    expect(locked.body.error).toBe('Too many requests, try again later');
    // L'e-mail inconnu est compté comme un compte connu : 5 essais puis 429.
    for (let i = 0; i < 4; i++) expect((await login('inconnu@survey.test', 'x')).status).toBe(401);
    expect((await login('inconnu@survey.test', 'x')).status).toBe(429);
  }, 120000);

  it('la remise à zéro du mot de passe par un administrateur débloque le compte et est auditée', async () => {
    const email = await mk(2);
    const adm = await mkTestUser('survey_admin');
    const token = adm.token;
    for (let i = 0; i < 5; i++) await login(email, 'faux');
    expect((await login(email, PW)).status).toBe(429);
    const id = (await adminPool().query('SELECT id FROM survey.accounts WHERE email = $1', [email])).rows[0].id;
    const reset = await api().post(`/api/v1/survey/accounts/${id}/reset-password`).set({ Authorization: `Bearer ${token}` }).send({ password: 'Nouveau-Passw0rd!x' });
    expect(reset.status).toBe(200);
    expect((await login(email, 'Nouveau-Passw0rd!x')).status).toBe(200);
    const audit = (await adminPool().query(`SELECT metadata FROM survey.audit_log WHERE action = 'account.password_reset'`)).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].metadata).toEqual({ counter_reset: true });
  }, 120000);

  it('une connexion réussie ne consomme pas le quota d\'échecs du compte', async () => {
    const email = await mk(3);
    for (let i = 0; i < 12; i++) expect((await login(email, PW)).status).toBe(200);
    for (let i = 0; i < 5; i++) expect((await login(email, 'faux')).status).toBe(401);
    expect((await login(email, 'faux')).status).toBe(429);
  }, 120000);

  it('40 utilisateurs derrière la même adresse se connectent sans blocage collectif ; 40 erreurs de saisie ne bloquent pas l\'adresse', async () => {
    const emails: string[] = [];
    for (let i = 0; i < 40; i++) emails.push(await mk(100 + i));
    const ok = await Promise.all(emails.map((e) => login(e, PW)));
    expect(ok.map((r) => r.status)).toEqual(Array(40).fill(200));
    const typo = await Promise.all(emails.map((e) => login(e, 'faute-de-frappe')));
    expect(typo.map((r) => r.status)).toEqual(Array(40).fill(401));
    const again = await Promise.all(emails.map((e) => login(e, PW)));
    expect(again.map((r) => r.status)).toEqual(Array(40).fill(200));
    expect(await counts('login_ip_total')).toBe(120);
    expect(await counts('login_ip_failure', 'failure')).toBe(40);
  }, 240000);

  it('la liste des échecs contient seulement des HMAC (aucune IP ni e-mail en clair dans la table)', async () => {
    await login(await mk(4), 'faux');
    const rows = (await adminPool().query('SELECT * FROM survey.rate_events')).rows;
    const dump = JSON.stringify(rows.map((r) => ({ ...r, key_hash: r.key_hash.toString('latin1') })));
    expect(dump).not.toMatch(/survey\.test|127\.0\.0\.1|::ffff/);
    for (const r of rows) expect(r.key_hash).toHaveLength(32);
  });
});

describe('coût du limiteur (mesuré, local, PostgreSQL 16)', () => {
  it('mesure le temps ajouté par appel : réservation+finalisation et consommation, comparés à SELECT 1', async () => {
    const N = 300;
    const time = async (fn: (i: number) => Promise<unknown>) => {
      const t: number[] = [];
      for (let i = 0; i < N; i++) {
        const s = process.hrtime.bigint();
        await fn(i);
        t.push(Number(process.hrtime.bigint() - s) / 1e6);
      }
      t.sort((a, b) => a - b);
      return { p50: +t[Math.floor(N * 0.5)].toFixed(2), p95: +t[Math.floor(N * 0.95)].toFixed(2), max: +t[N - 1].toFixed(2) };
    };
    await time(() => poolA.query('SELECT 1')); // échauffement
    const base = await time(() => poolA.query('SELECT 1'));
    const reserve = await time(async (i) => {
      const r = await reserveLogin(SURVEY_SECRET, ipN(i % 200), `perf${i}@survey.test`, poolA);
      if (r.allowed) await finalizeLogin(r.reservation, true, poolA);
    });
    await resetData();
    const cons = await time((i) => consume(SURVEY_SECRET, 'read', `acc-${i % 50}`.padEnd(36, '0'), poolA));
    const report = { n: N, select1_ms: base, reserve_plus_finalize_ms: reserve, consume_ms: cons, added_p95_consume_ms: +(cons.p95 - base.p95).toFixed(2) };
    process.stderr.write(`LIMITER_PERF ${JSON.stringify(report)}\n`);
    // Garde-fou LARGE contre une régression grossière. L'objectif visé (p95 ajouté < 10 ms) est évalué sur la valeur rapportée ci-dessus, pas assertée ici (machine de test non représentative).
    expect(cons.p95 - base.p95).toBeLessThan(150);
  }, 120000);
});
