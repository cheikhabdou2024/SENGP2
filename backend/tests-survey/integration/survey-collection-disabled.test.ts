import crypto from 'crypto';
import os from 'os';
import path from 'path';
import { spawnSync, spawn } from 'child_process';
import http from 'http';
import { PublicationBlockedError, QUESTIONNAIRE_V1, seedQuestionnaire } from '../../src/survey/questionnaire/seed';
import { adminPool, api, closeAll, resetData, resetSurveyDatabase, seed } from './harness';
import { API, interviewBody, mk, restoreAppEnv, sAuth, sql } from './helpers';

/**
 * Clé d'effacement ABSENTE (état prévu jusqu'à G9) : l'administration fonctionne, la collecte est refusée (503 COLLECTION_DISABLED) AVANT toute
 * écriture, et la publication/activation d'un questionnaire est bloquée côté backend. Les tests de la base utilisent le rôle applicatif réel.
 */
const BACKEND = path.resolve(__dirname, '..', '..');
const KEY = process.env.SURVEY_ERASURE_HMAC_KEY as string;
let questionnaireId = '';

beforeAll(resetSurveyDatabase);
beforeEach(async () => {
  await resetData();
  restoreAppEnv();
  process.env.SURVEY_ERASURE_HMAC_KEY = KEY;
  questionnaireId = (await seed()).questionnaireId; // préparé avec le compte de test (hors règles de publication)
  delete process.env.SURVEY_ERASURE_HMAC_KEY; // le service tourne SANS clé
});
afterAll(async () => {
  process.env.SURVEY_ERASURE_HMAC_KEY = KEY;
  await closeAll();
});

const counts = async () => ({
  responses: (await sql('SELECT count(*)::int n FROM survey.responses')).rows[0].n as number,
  answers: (await sql('SELECT count(*)::int n FROM survey.answers')).rows[0].n as number,
  identities: (await sql('SELECT count(*)::int n FROM survey.respondent_identity')).rows[0].n as number,
  contacts: (await sql('SELECT count(*)::int n FROM survey.respondent_contacts')).rows[0].n as number,
  erasures: (await sql('SELECT count(*)::int n FROM survey.erasure_log')).rows[0].n as number,
});
const audit = async () => (await sql('SELECT count(*)::int n FROM survey.audit_log')).rows[0].n as number;

describe('administration sans clé d\'effacement', () => {
  it('connexion administrateur, liste des campagnes, création de brouillon et comptes : fonctionnent', async () => {
    const admin = await mk('survey_admin'); // connexion réelle par l'API
    const me = await api().get(`${API}/auth/me`).set(sAuth(admin));
    expect(me.status).toBe(200);
    const list = await api().get(`${API}/campaigns?limit=50`).set(sAuth(admin));
    expect(list.status).toBe(200);
    const draft = await api().post(`${API}/campaigns`).set(sAuth(admin)).send({ name: 'Brouillon sans clé', starts_on: '2026-03-01', ends_on: '2026-03-31', questionnaire_id: questionnaireId });
    expect(draft.status).toBe(201);
    expect(draft.body.data.status).toBe('draft');
    expect((await api().get(`${API}/investigators?limit=10`).set(sAuth(admin))).status).toBe(200);
    expect((await api().get(`${API}/supervisors?limit=10`).set(sAuth(admin))).status).toBe(200);
    expect((await api().get(`${API}/health`)).status).toBe(200);
  });

  it('le brouillon de campagne ne devient jamais « active » sans passer par la publication gardée', async () => {
    const admin = await mk('survey_admin');
    await api().post(`${API}/campaigns`).set(sAuth(admin)).send({ name: 'Brouillon bis', starts_on: '2026-04-01', ends_on: '2026-04-30', questionnaire_id: questionnaireId });
    const r = await sql(`SELECT count(*)::int n FROM survey.campaigns WHERE name = 'Brouillon bis' AND status = 'draft'`);
    expect(r.rows[0].n).toBe(1);
  });
});

describe('collecte sans clé d\'effacement : 503 COLLECTION_DISABLED, aucune écriture', () => {
  it('le questionnaire actif est indisponible pour les trois rôles', async () => {
    for (const role of ['investigator', 'supervisor', 'survey_admin'] as const) {
      const u = await mk(role);
      const r = await api().get(`${API}/questionnaires/active`).set(sAuth(u));
      expect(r.status).toBe(503);
      expect(r.body).toMatchObject({ success: false, code: 'COLLECTION_DISABLED', error: 'Collection is not enabled' });
    }
  });

  it('la soumission d\'un entretien valide est refusée sans aucune insertion (réponses, réponses aux questions, identité, audit)', async () => {
    const inv = await mk('investigator');
    const before = await counts();
    const auditBefore = await audit();
    const r = await api().post(`${API}/responses`).set(sAuth(inv)).send(interviewBody(questionnaireId));
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('COLLECTION_DISABLED');
    expect(await counts()).toEqual(before);
    expect(await audit()).toBe(auditBefore);
  });

  it('un corps invalide est aussi refusé en 503 avant toute validation ou écriture', async () => {
    const inv = await mk('investigator');
    const before = await counts();
    const r = await api().post(`${API}/responses`).set(sAuth(inv)).send({ client_uuid: 'x' });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('COLLECTION_DISABLED');
    expect(await counts()).toEqual(before);
  });

  it('une clé présente mais invalide ferme aussi la collecte (jamais d\'entretien avec une clé non conforme)', async () => {
    process.env.SURVEY_ERASURE_HMAC_KEY = 'short';
    const inv = await mk('investigator');
    const before = await counts();
    expect((await api().get(`${API}/questionnaires/active`).set(sAuth(inv))).status).toBe(503);
    expect((await api().post(`${API}/responses`).set(sAuth(inv)).send(interviewBody(questionnaireId))).status).toBe(503);
    expect(await counts()).toEqual(before);
    delete process.env.SURVEY_ERASURE_HMAC_KEY;
  });

  it('la liste des entretiens (lecture) reste disponible et vide : un véritable état vide', async () => {
    const inv = await mk('investigator');
    const r = await api().get(`${API}/responses?limit=10`).set(sAuth(inv));
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual([]);
  });

  it('avec une clé valide, la collecte fonctionne de nouveau (non-régression)', async () => {
    process.env.SURVEY_ERASURE_HMAC_KEY = KEY;
    const inv = await mk('investigator');
    expect((await api().get(`${API}/questionnaires/active`).set(sAuth(inv))).status).toBe(200);
    const r = await api().post(`${API}/responses`).set(sAuth(inv)).send(interviewBody(questionnaireId));
    expect(r.status).toBe(201);
    delete process.env.SURVEY_ERASURE_HMAC_KEY;
  });
});

describe('publication et activation gardées côté backend', () => {
  const campaignState = async () => JSON.stringify((await sql('SELECT id, name, status, questionnaire_id FROM survey.campaigns ORDER BY id')).rows);
  const qCount = async () => (await sql('SELECT count(*)::int n FROM survey.questionnaires')).rows[0].n as number;
  const pre = { SURVEY_ERASURE_HMAC_KEY: KEY, SURVEY_CONFIRM_PUBLISH_V1: 'legal-consent-validated' } as NodeJS.ProcessEnv;
  const fresh = async () => {
    await sql('DELETE FROM survey.campaigns');
    await sql('DELETE FROM survey.questionnaires');
  };
  const pool = () => adminPool();

  it('refuse sans clé, sans confirmation ou sans registre, et n\'écrit RIEN', async () => {
    await fresh();
    const s0 = await campaignState();
    const q0 = await qCount();
    for (const [env, ledger] of [
      [{ SURVEY_CONFIRM_PUBLISH_V1: 'legal-consent-validated' }, true],
      [{ SURVEY_ERASURE_HMAC_KEY: 'short', SURVEY_CONFIRM_PUBLISH_V1: 'legal-consent-validated' }, true],
      [{ SURVEY_ERASURE_HMAC_KEY: KEY }, true],
      [pre, false],
    ] as Array<[NodeJS.ProcessEnv, boolean]>) {
      await expect(seedQuestionnaire(pool(), QUESTIONNAIRE_V1, { env, ledgerConfigured: ledger })).rejects.toBeInstanceOf(PublicationBlockedError);
    }
    expect(await campaignState()).toBe(s0);
    expect(await qCount()).toBe(q0);
  });

  it('avec tous les prérequis : publie et active (chemin autorisé inchangé)', async () => {
    await fresh();
    const r = await seedQuestionnaire(pool(), QUESTIONNAIRE_V1, { env: pre, ledgerConfigured: true });
    expect(r.created).toBe(true);
    expect((await sql(`SELECT status FROM survey.campaigns WHERE id = $1`, [r.campaignId])).rows[0].status).toBe('active');
  });

  it('CLI survey:seed-questionnaire (processus réel) : refuse sans prérequis, avant toute connexion', async () => {
    await fresh();
    const q0 = await qCount();
    const run = (env: NodeJS.ProcessEnv, args: string[] = []) => spawnSync(process.execPath, [path.join(BACKEND, 'tests-survey', 'bench', 'run-cli.js'), 'src/survey/cli/seed-questionnaire.ts', ...args], {
      cwd: BACKEND, encoding: 'utf8', timeout: 90000,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TS_NODE_TRANSPILE_ONLY: '1', TS_NODE_PROJECT: path.join(BACKEND, 'tests-survey', 'tsconfig.json'), ...env } as NodeJS.ProcessEnv,
    });
    const a = run({ SURVEY_CONFIRM_PUBLISH_V1: 'legal-consent-validated', SURVEY_PUBLISHER_DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none' });
    expect(a.status).toBe(1);
    expect(a.stderr).toMatch(/SURVEY_ERASURE_HMAC_KEY/);
    expect(a.stderr).toMatch(/ledger/);
    const b = run({ SURVEY_ERASURE_HMAC_KEY: KEY, SURVEY_PUBLISHER_DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none' }, ['--ledger-file', path.join(os.tmpdir(), `l-${crypto.randomUUID()}.jsonl`)]);
    expect(b.status).toBe(1);
    expect(b.stderr).toMatch(/SURVEY_CONFIRM_PUBLISH_V1/);
    expect(a.stdout + a.stderr + b.stdout + b.stderr).not.toContain(KEY);
    expect(await qCount()).toBe(q0);
  }, 120000);
});

describe('démarrage du processus en PRODUCTION (serveur réel)', () => {
  const baseEnv = (extra: Record<string, string> = {}) => ({
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    NODE_ENV: 'production', PORT: '0', TS_NODE_TRANSPILE_ONLY: '1', TS_NODE_PROJECT: path.join(BACKEND, 'tests-survey', 'tsconfig.json'),
    // Nom d'hôte DNS + verify-full : la configuration TLS de production est valide ; aucune connexion n'est ouverte au démarrage.
    SURVEY_DATABASE_URL: 'postgres://survey_app:pw-not-used@localhost:5432/none?sslmode=verify-full',
    SURVEY_JWT_SECRET: 'survey-production-start-test-secret-0123456789',
    SURVEY_TRUST_PROXY_HOPS: '1',
    ...extra,
  }) as NodeJS.ProcessEnv;

  function start(extra: Record<string, string>): Promise<{ code: number | null; lines: any[]; port: number | null; stop: () => void }> {
    return new Promise((resolve) => {
      const port = 18000 + Math.floor(Math.random() * 1500);
      const p = spawn(process.execPath, [path.join(BACKEND, 'tests-survey', 'bench', 'run-cli.js'), 'src/survey/server.ts'], { cwd: BACKEND, env: baseEnv({ ...extra, PORT: String(port) }) });
      const lines: any[] = [];
      let buf = '';
      let done = false;
      const finish = (code: number | null) => { if (!done) { done = true; resolve({ code, lines, port: lines.some((l) => l.event === 'listening') ? port : null, stop: () => p.kill() }); } };
      const onData = (d: Buffer) => {
        buf += d.toString();
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const l = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (l.startsWith('{')) { try { lines.push(JSON.parse(l)); } catch { /* ligne non JSON */ } }
          if (lines.some((x) => x.event === 'listening')) finish(null);
        }
      };
      p.stdout.on('data', onData);
      p.stderr.on('data', onData);
      p.on('exit', (c) => setTimeout(() => finish(c), 200));
      setTimeout(() => { p.kill(); finish(-1); }, 60000);
    });
  }
  const get = (port: number, p: string) => new Promise<number>((res, rej) => { http.get({ host: '127.0.0.1', port, path: p }, (r) => { r.resume(); res(r.statusCode || 0); }).on('error', rej); });

  it('sans clé d\'effacement : le serveur démarre, /health répond 200, la collecte est signalée désactivée', async () => {
    const s = await start({});
    try {
      expect(s.port).not.toBeNull();
      expect(s.lines.some((l) => l.event === 'collection_disabled' && l.error_category === 'config')).toBe(true);
      expect(await get(s.port as number, `${API}/health`)).toBe(200);
    } finally {
      s.stop();
    }
  }, 90000);

  it('avec une clé valide : démarrage normal, aucun avertissement de collecte désactivée', async () => {
    const s = await start({ SURVEY_ERASURE_HMAC_KEY: 'production-start-erasure-key-0123456789abcdef' });
    try {
      expect(s.port).not.toBeNull();
      expect(s.lines.some((l) => l.event === 'collection_disabled')).toBe(false);
    } finally {
      s.stop();
    }
  }, 90000);

  it.each([
    ['trop courte', { SURVEY_ERASURE_HMAC_KEY: 'short' }],
    ['égale au secret des jetons', { SURVEY_ERASURE_HMAC_KEY: 'survey-production-start-test-secret-0123456789' }],
    ['version invalide', { SURVEY_ERASURE_HMAC_KEY: 'production-start-erasure-key-0123456789abcdef', SURVEY_ERASURE_HMAC_KEY_VERSION: '0' }],
  ])('avec une clé invalide (%s) : le démarrage échoue (code 1, startup_failed), sans écouter', async (_n, extra) => {
    const s = await start(extra);
    expect(s.port).toBeNull();
    expect(s.code).toBe(1);
    expect(s.lines.some((l) => l.event === 'startup_failed')).toBe(true);
  }, 90000);
});
