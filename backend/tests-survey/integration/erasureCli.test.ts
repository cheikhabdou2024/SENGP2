import fs from 'fs';
import crypto from 'crypto';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { Client } from 'pg';
import { eraseByReference } from '../../src/survey/erasure';
import { requireErasureKeyring } from '../../src/survey/erasureKeys';
import { createAccount } from '../../src/survey/accounts.service';
import { QUESTIONNAIRE_V1 } from '../../src/survey/questionnaire/seed';
import { adminPool, api, closeAll, erasureOperatorUrl, resetData, resetSurveyDatabase, seed } from './harness';

/** Les commandes d'administration, exécutées pour de vrai (processus séparé, base jetable, données synthétiques). */
const PW = 'Survey-Passw0rd!x';
const P = '/api/v1/survey';
const BACKEND = path.resolve(__dirname, '..', '..');
let q: any;
let token = '';

beforeAll(async () => {
  await resetSurveyDatabase();
  q = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'survey-conformance.json'), 'utf8')).base;
});
beforeEach(async () => {
  await resetData();
  await adminPool().query('TRUNCATE survey.questionnaires, survey.campaigns CASCADE');
  await seed();
  const a = await createAccount({ email: 'enq@survey.test', full_name: 'Enq', role: 'investigator', password: PW }, null);
  await adminPool().query('UPDATE survey.accounts SET must_change_password = FALSE WHERE id = $1', [a.id]);
  await adminPool().query(`INSERT INTO survey.campaign_assignments (campaign_id, investigator_id) SELECT id, $1 FROM survey.campaigns WHERE status = 'active'`, [a.id]);
  token = (await api().post(`${P}/auth/login`).send({ email: 'enq@survey.test', password: PW })).body.data.token;
});
afterAll(closeAll);

async function submit(firstName: string, lastName = 'Diop') {
  const act = (await api().get(`${P}/questionnaires/active`).set({ Authorization: `Bearer ${token}` })).body.data;
  const r = await api().post(`${P}/responses`).set({ Authorization: `Bearer ${token}` }).send({
    client_uuid: crypto.randomUUID(), erasure_reference: (() => { const h = crypto.randomBytes(16).toString('hex'); return `v1-${h.match(/.{4}/g)!.join('-')}`; })(),
    questionnaire_id: act.id, consent_given: true, consent_text_version: QUESTIONNAIRE_V1.consent.version,
    respondent: { ...q.respondent, first_name: firstName, last_name: lastName }, answers: q.answers, contact: q.contact,
  });
  return r.body.data as { id: string; erasure_reference: string };
}

function cli(script: string, args: string[]) {
  const r = spawnSync(process.execPath, [path.join(BACKEND, 'tests-survey', 'bench', 'run-cli.js'), script, ...args], {
    cwd: BACKEND, encoding: 'utf8', timeout: 90000,
    env: { ...process.env, SURVEY_ERASURE_DATABASE_URL: erasureOperatorUrl(), TS_NODE_TRANSPILE_ONLY: '1', TS_NODE_PROJECT: path.join(BACKEND, 'tests-survey', 'tsconfig.json') },
  });
  return { status: r.status, out: r.stdout, err: r.stderr };
}
const ledgerPath = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'survey-cli-')), 'ledger.jsonl');
const count = async () => (await adminPool().query('SELECT count(*)::int n FROM survey.responses')).rows[0].n as number;

describe('survey:erase-respondent (processus réel)', () => {
  it('prépare le registre avant l\'effacement, puis une répétition reste idempotente sans doublon', async () => {
    const a = await submit('Awa');
    await submit('Bineta');
    const ledger = ledgerPath();
    const r1 = cli('src/survey/cli/erase-respondent.ts', ['--ref', a.erasure_reference, '--ledger-file', ledger]);
    expect(r1.status).toBe(0);
    const line = JSON.parse(r1.out.trim().split('\n').pop() as string);
    expect(line).toMatchObject({ outcome: 'erased', status: 'applied', key_version: 1 });
    expect(await count()).toBe(1);
    expect(fs.readFileSync(ledger, 'utf8').trim().split('\n')).toHaveLength(1);
    const r2 = cli('src/survey/cli/erase-respondent.ts', ['--ref', a.erasure_reference, '--ledger-file', ledger]);
    expect(r2.status).toBe(0);
    expect(fs.readFileSync(ledger, 'utf8').trim().split('\n')).toHaveLength(1); // aucun doublon
    expect(JSON.parse(fs.readFileSync(ledger, 'utf8').trim())).toMatchObject({ status: 'applied', outcome: 'erased' });
    expect(r1.out + r1.err + r2.out + r2.err).not.toMatch(/Awa|enq@survey|postgres:\/\//);
  }, 120000);

  it("reprend un ancien effacement RDS sans entrée externe et adopte l'operation_id historique", async () => {
    const a = await submit('Awa');
    const oldClient = new Client({ connectionString: erasureOperatorUrl() });
    await oldClient.connect();
    let oldOperationId = '';
    try {
      const prior = await eraseByReference(oldClient, a.erasure_reference, requireErasureKeyring());
      oldOperationId = prior.operationId;
    } finally {
      await oldClient.end();
    }
    expect(await count()).toBe(0);
    const ledger = ledgerPath(); // aucun registre n'a été écrit par l'ancienne version
    const resumed = cli('src/survey/cli/erase-respondent.ts', ['--ref', a.erasure_reference, '--ledger-file', ledger]);
    expect(resumed.status).toBe(0);
    const item = JSON.parse(fs.readFileSync(ledger, 'utf8').trim());
    expect(item).toMatchObject({ operation_id: oldOperationId, status: 'applied', outcome: 'erased' });
    expect((await adminPool().query('SELECT count(*)::int n FROM survey.erasure_log')).rows[0].n).toBe(1);
  }, 120000);

  it('refuse de supprimer sans destination de registre, avec deux destinations, ou si le registre est illisible : rien n\'est supprimé', async () => {
    const a = await submit('Awa');
    expect(cli('src/survey/cli/erase-respondent.ts', ['--ref', a.erasure_reference]).status).toBe(1);
    expect(cli('src/survey/cli/erase-respondent.ts', ['--ref', a.erasure_reference, '--ledger-file', ledgerPath(), '--ledger-table', 'x']).status).toBe(1);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'survey-cli-dir-')); // un DOSSIER n'est pas un registre lisible
    expect(cli('src/survey/cli/erase-respondent.ts', ['--ref', a.erasure_reference, '--ledger-file', dir]).status).toBe(1);
    expect(await count()).toBe(1);
  }, 120000);

  it('référence perdue : find-respondent puis erase-respondent --response-id (un seul entretien), registre inscrit', async () => {
    await submit('Awa', 'Diop');
    const keep = await submit('Bineta', 'Sow');
    const today = new Date().toISOString().slice(0, 10);
    const f = cli('src/survey/cli/find-respondent.ts', ['--first-name', 'Awa', '--last-name', 'Diop', '--from', today, '--to', today]);
    expect(f.status).toBe(0);
    const found = JSON.parse(f.out.slice(0, f.out.lastIndexOf('}') + 1));
    expect(found.matches).toBe(1);
    expect(f.out).not.toMatch(/Awa|Diop/);
    const ledger = ledgerPath();
    const e = cli('src/survey/cli/erase-respondent.ts', ['--response-id', found.candidates[0].response_id, '--ledger-file', ledger]);
    expect(e.status).toBe(0);
    expect(await count()).toBe(1);
    expect((await adminPool().query('SELECT 1 FROM survey.responses WHERE id = $1', [keep.id])).rowCount).toBe(1);
    const none = cli('src/survey/cli/find-respondent.ts', ['--first-name', 'Awa', '--last-name', 'Diop', '--from', today, '--to', today]);
    expect(none.out).toContain('Aucune correspondance');
  }, 120000);

  it('rejeu : replay-erasures relit le registre fichier et supprime ce qui est réapparu', async () => {
    const a = await submit('Awa');
    const other = await submit('Bineta');
    const ledger = ledgerPath();
    expect(cli('src/survey/cli/erase-respondent.ts', ['--ref', a.erasure_reference, '--ledger-file', ledger]).status).toBe(0);
    const { request_hmac } = JSON.parse(fs.readFileSync(ledger, 'utf8').trim());
    // « Restauration » : une copie de l'entretien d'un autre répondant réapparaît avec l'empreinte effacée.
    await adminPool().query(
      `INSERT INTO survey.responses (client_uuid, campaign_id, questionnaire_id, questionnaire_version, investigator_id, status, consent_given, consent_text_version, submitted_at, erasure_ref_hmac, erasure_key_version)
       SELECT gen_random_uuid(), campaign_id, questionnaire_id, questionnaire_version, investigator_id, 'submitted', true, consent_text_version, now(), $1, 1 FROM survey.responses WHERE id = $2`,
      [Buffer.from(request_hmac, 'hex'), other.id]
    );
    expect(await count()).toBe(2);
    const r = cli('src/survey/cli/replay-erasures.ts', ['--ledger-file', ledger]);
    expect(r.status).toBe(0);
    expect(r.out).toMatch(/1 registry entries replayed; 1 had data/);
    expect(await count()).toBe(1);
    expect((await adminPool().query('SELECT 1 FROM survey.responses WHERE id = $1', [other.id])).rowCount).toBe(1);
  }, 120000);
});
