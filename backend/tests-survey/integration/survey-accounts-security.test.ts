import { api, closeAll, resetData, resetSurveyDatabase, seed } from './harness';
import { API, base, interviewBody, mk, PW, restoreAppEnv, sAuth, sql } from './helpers';
import { memoryOutbox } from '../../src/survey/mailer';
import { base32Decode, hotp, stepAt } from '../../src/survey/totp';

let questionnaireId = '';

beforeAll(resetSurveyDatabase);
beforeEach(async () => {
  await resetData();
  restoreAppEnv();
  process.env.SURVEY_REQUIRE_ADMIN_2FA = 'off';
  process.env.SURVEY_MAIL_TRANSPORT = 'memory';
  process.env.SURVEY_ODD_HOURS_CHECK = 'off';
  memoryOutbox.length = 0;
  questionnaireId = (await seed()).questionnaireId;
});
afterAll(async () => {
  process.env.SURVEY_REQUIRE_ADMIN_2FA = 'off';
  delete process.env.SURVEY_ODD_HOURS_CHECK;
  await closeAll();
});

const tokenFromLastMail = (to?: string): string => {
  const m = [...memoryOutbox].reverse().find((x) => !to || x.to === to);
  const t = m && /#t=([A-Za-z0-9_-]{43})/.exec(m.text);
  if (!t) throw new Error('no link in mail');
  return t[1];
};
const login = (email: string, password: string) => api().post(`${API}/auth/login`).send({ email, password });
const NEW_PW = 'Nouveau-Passw0rd!x';

describe('invitations', () => {
  it('l\'administrateur invite : un seul lien à usage unique est envoyé par e-mail, aucun mot de passe n\'est connu de personne', async () => {
    const admin = await mk('survey_admin');
    const r = await api().post(`${API}/investigators`).set(sAuth(admin)).send({ email: 'Awa.Ndiaye@Example.org', full_name: 'Awa Ndiaye', invite: true });
    expect(r.status).toBe(201);
    expect(r.body.data.invitation).toEqual({ sent: true, expires_in_hours: 72 });
    expect(JSON.stringify(r.body)).not.toMatch(/#t=|"password"|activer\.html/); // le lien n'est jamais renvoyé à l'administrateur
    expect(memoryOutbox).toHaveLength(1);
    expect(memoryOutbox[0].to).toBe('awa.ndiaye@example.org');
    expect(memoryOutbox[0].text).toMatch(/\/activer\.html#t=/); // jeton dans le fragment, pas dans la requête
    // L'empreinte seule est en base.
    const row = (await sql(`SELECT encode(token_hash, 'hex') AS h, purpose FROM survey.account_tokens`)).rows[0];
    expect(row.purpose).toBe('invite');
    expect(memoryOutbox[0].text).not.toContain(row.h);
    // Avant activation, aucune connexion possible (mot de passe aléatoire inconnu).
    expect((await login('awa.ndiaye@example.org', PW)).status).toBe(401);
  });

  it('activation : mot de passe choisi par l\'utilisateur ; jeton à usage unique ; mot de passe faible refusé SANS consommer le jeton', async () => {
    const admin = await mk('survey_admin');
    await api().post(`${API}/supervisors`).set(sAuth(admin)).send({ email: 'sup@example.org', full_name: 'Sup Visor', invite: true });
    const t = tokenFromLastMail('sup@example.org');
    const weak = await api().post(`${API}/auth/invitation/accept`).send({ token: t, password: 'court' });
    expect(weak.status).toBe(400);
    const ok = await api().post(`${API}/auth/invitation/accept`).send({ token: t, password: NEW_PW });
    expect(ok.status).toBe(200);
    expect(ok.body.data.token).toEqual(expect.any(String));
    expect(ok.body.data.account.must_change_password).toBe(false);
    expect((await login('sup@example.org', NEW_PW)).status).toBe(200);
    // Rejeu et jetons inventés : même message générique.
    const again = await api().post(`${API}/auth/invitation/accept`).send({ token: t, password: NEW_PW });
    expect(again.status).toBe(400);
    expect(again.body.code).toBe('LINK_INVALID');
    expect((await api().post(`${API}/auth/invitation/accept`).send({ token: 'x'.repeat(43), password: NEW_PW })).body.code).toBe('LINK_INVALID');
  });

  it('un jeton expiré est refusé ; renvoyer une invitation annule la précédente', async () => {
    const admin = await mk('survey_admin');
    const c = await api().post(`${API}/investigators`).set(sAuth(admin)).send({ email: 'inv@example.org', full_name: 'Inv Un', invite: true });
    const first = tokenFromLastMail();
    expect((await api().post(`${API}/accounts/${c.body.data.id}/invite`).set(sAuth(admin))).status).toBe(200);
    const second = tokenFromLastMail();
    expect(second).not.toBe(first);
    expect((await api().post(`${API}/auth/invitation/accept`).send({ token: first, password: NEW_PW })).status).toBe(400);
    await sql(`UPDATE survey.account_tokens SET expires_at = NOW() - INTERVAL '1 minute' WHERE used_at IS NULL`);
    expect((await api().post(`${API}/auth/invitation/accept`).send({ token: second, password: NEW_PW })).status).toBe(400);
  });

  it('l\'invitation est réservée à l\'administrateur ; une invitation de compte suspendu est refusée', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    const inv = await mk('investigator');
    expect((await api().post(`${API}/accounts/${inv.id}/invite`).set(sAuth(sup))).status).toBe(403);
    await sql(`UPDATE survey.accounts SET status = 'suspended' WHERE id = $1`, [inv.id]);
    expect((await api().post(`${API}/accounts/${inv.id}/invite`).set(sAuth(admin))).status).toBe(409);
  });

  it('sans service d\'e-mail configuré, le compte est créé mais l\'envoi est signalé « non envoyé » (aucune panne)', async () => {
    process.env.SURVEY_MAIL_TRANSPORT = 'off';
    const admin = await mk('survey_admin');
    const r = await api().post(`${API}/investigators`).set(sAuth(admin)).send({ email: 'x@example.org', full_name: 'Xx Yy', invite: true });
    expect(r.status).toBe(201);
    expect(r.body.data.invitation.sent).toBe(false);
  });

  it('création classique (mot de passe provisoire) toujours possible ; mot de passe obligatoire sans invitation', async () => {
    const admin = await mk('survey_admin');
    expect((await api().post(`${API}/investigators`).set(sAuth(admin)).send({ email: 'a@example.org', full_name: 'Aa Bb' })).status).toBe(400);
    expect((await api().post(`${API}/investigators`).set(sAuth(admin)).send({ email: 'a@example.org', full_name: 'Aa Bb', password: 'Provisoire-1234' })).status).toBe(201);
  });
});

describe('mot de passe oublié', () => {
  it('réponse identique pour un compte connu, inconnu ou suspendu ; un e-mail seulement pour un compte actif', async () => {
    const inv = await mk('investigator');
    const sus = await mk('investigator');
    await sql(`UPDATE survey.accounts SET status = 'suspended' WHERE id = $1`, [sus.id]);
    const a = await api().post(`${API}/auth/forgot-password`).send({ email: inv.email });
    const b = await api().post(`${API}/auth/forgot-password`).send({ email: 'personne@example.org' });
    const c = await api().post(`${API}/auth/forgot-password`).send({ email: sus.email });
    for (const r of [a, b, c]) expect(r.status).toBe(200);
    expect(b.body).toEqual(a.body);
    expect(c.body).toEqual(a.body);
    await new Promise((r) => setTimeout(r, 100));
    expect(memoryOutbox.map((m) => m.to)).toEqual([inv.email]);
  });

  it('un seul message par minute et par compte', async () => {
    const inv = await mk('investigator');
    for (let i = 0; i < 3; i++) await api().post(`${API}/auth/forgot-password`).send({ email: inv.email });
    await new Promise((r) => setTimeout(r, 100));
    expect(memoryOutbox).toHaveLength(1);
  });

  it('réinitialisation : nouveau mot de passe, anciennes sessions coupées, lien à usage unique, ancien mot de passe refusé', async () => {
    const inv = await mk('investigator');
    await api().post(`${API}/auth/forgot-password`).send({ email: inv.email });
    await new Promise((r) => setTimeout(r, 100));
    const t = tokenFromLastMail();
    expect(memoryOutbox[0].text).toMatch(/activer\.html\?m=reset#t=/);
    const r = await api().post(`${API}/auth/reset-password`).send({ token: t, password: NEW_PW });
    expect(r.status).toBe(200);
    expect((await api().get(`${API}/auth/me`).set(sAuth(inv))).status).toBe(401); // ancienne session révoquée
    expect((await login(inv.email, PW)).status).toBe(401);
    expect((await login(inv.email, NEW_PW)).status).toBe(200);
    expect((await api().post(`${API}/auth/reset-password`).send({ token: t, password: 'Autre-Passw0rd!yy' })).status).toBe(400);
  });

  it('un jeton d\'invitation ne sert pas à réinitialiser (et inversement)', async () => {
    const admin = await mk('survey_admin');
    await api().post(`${API}/investigators`).set(sAuth(admin)).send({ email: 'p@example.org', full_name: 'Pp Qq', invite: true });
    const t = tokenFromLastMail();
    expect((await api().post(`${API}/auth/reset-password`).send({ token: t, password: NEW_PW })).status).toBe(400);
    expect((await api().post(`${API}/auth/invitation/accept`).send({ token: t, password: NEW_PW })).status).toBe(200);
  });
});

describe('second facteur (TOTP)', () => {
  async function enroll(u: { token: string }) {
    const b = await api().post(`${API}/auth/2fa/begin`).set(sAuth(u));
    expect(b.status).toBe(200);
    const secret = base32Decode(b.body.data.secret);
    const c = await api().post(`${API}/auth/2fa/confirm`).set(sAuth(u)).send({ code: hotp(secret, stepAt(Date.now()) - 1) });
    expect(c.status).toBe(200);
    return { secret, codes: c.body.data.recovery_codes as string[], uri: b.body.data.otpauth_uri as string };
  }

  it('activation : adresse otpauth, 10 codes de secours, secret chiffré en base, mauvais code refusé', async () => {
    const sup = await mk('supervisor');
    const b = await api().post(`${API}/auth/2fa/begin`).set(sAuth(sup));
    expect(b.body.data.otpauth_uri).toMatch(/^otpauth:\/\/totp\//);
    const bad = await api().post(`${API}/auth/2fa/confirm`).set(sAuth(sup)).send({ code: '000000' });
    expect(bad.status).toBe(400);
    const secret = base32Decode(b.body.data.secret);
    const ok = await api().post(`${API}/auth/2fa/confirm`).set(sAuth(sup)).send({ code: hotp(secret, stepAt(Date.now()) - 1) });
    expect(ok.status).toBe(200);
    expect(ok.body.data.recovery_codes).toHaveLength(10);
    const row = (await sql(`SELECT secret_enc FROM survey.account_totp WHERE account_id = $1`, [sup.id])).rows[0];
    expect(Buffer.from(row.secret_enc).includes(secret)).toBe(false); // jamais en clair
    expect((await sql(`SELECT count(*)::int AS n FROM survey.account_recovery_codes WHERE account_id = $1`, [sup.id])).rows[0].n).toBe(10);
    expect(JSON.stringify((await sql(`SELECT * FROM survey.account_recovery_codes`)).rows)).not.toContain(ok.body.data.recovery_codes[0].replace('-', ''));
    expect((await api().get(`${API}/auth/2fa`).set(sAuth(sup))).body.data).toMatchObject({ enabled: true, recovery_codes_left: 10, required: false });
  });

  it('connexion en deux temps : mot de passe → aucun jeton de session ; code → jeton ; rejeu du même code refusé', async () => {
    const sup = await mk('supervisor');
    const { secret } = await enroll(sup);
    const l = await login(sup.email, PW);
    expect(l.status).toBe(200);
    expect(l.body.data.token).toBeUndefined();
    expect(l.body.data.mfa_required).toBe(true);
    // Le jeton intermédiaire ne donne accès à aucune route.
    expect((await api().get(`${API}/auth/me`).set({ Authorization: `Bearer ${l.body.data.mfa_token}` })).status).toBe(401);
    const code = hotp(secret, stepAt(Date.now()));
    const ok = await api().post(`${API}/auth/login/2fa`).send({ mfa_token: l.body.data.mfa_token, code });
    expect(ok.status).toBe(200);
    expect((await api().get(`${API}/auth/me`).set({ Authorization: `Bearer ${ok.body.data.token}` })).status).toBe(200);
    const replay = await api().post(`${API}/auth/login/2fa`).send({ mfa_token: (await login(sup.email, PW)).body.data.mfa_token, code });
    expect(replay.status).toBe(401);
    // Le jeton de session n'est pas accepté comme jeton intermédiaire.
    expect((await api().post(`${API}/auth/login/2fa`).send({ mfa_token: ok.body.data.token, code: hotp(secret, stepAt(Date.now()) + 1) })).status).toBe(401);
  });

  it('5 codes faux verrouillent la vérification 15 minutes (même avec le bon code ensuite)', async () => {
    const sup = await mk('supervisor');
    const { secret } = await enroll(sup);
    const mfaToken = (await login(sup.email, PW)).body.data.mfa_token;
    for (let i = 0; i < 5; i++) expect((await api().post(`${API}/auth/login/2fa`).send({ mfa_token: mfaToken, code: '000000' })).status).toBe(401);
    const locked = await api().post(`${API}/auth/login/2fa`).send({ mfa_token: mfaToken, code: hotp(secret, stepAt(Date.now())) });
    expect(locked.status).toBe(429);
    expect(locked.body.code).toBe('MFA_LOCKED');
  });

  it('code de secours : usage unique', async () => {
    const sup = await mk('supervisor');
    const { codes } = await enroll(sup);
    const first = await api().post(`${API}/auth/login/2fa`).send({ mfa_token: (await login(sup.email, PW)).body.data.mfa_token, code: codes[0] });
    expect(first.status).toBe(200);
    const second = await api().post(`${API}/auth/login/2fa`).send({ mfa_token: (await login(sup.email, PW)).body.data.mfa_token, code: codes[0] });
    expect(second.status).toBe(401);
    expect((await api().get(`${API}/auth/2fa`).set(sAuth(sup))).body.data.recovery_codes_left).toBe(9);
  });

  it('administrateur : second facteur EXIGÉ — sans lui, seules les routes d\'activation répondent ; après activation tout fonctionne', async () => {
    const admin = await mk('survey_admin');
    process.env.SURVEY_REQUIRE_ADMIN_2FA = 'on';
    const l = await login(admin.email, PW);
    expect(l.status).toBe(200);
    expect(l.body.data.mfa_enrollment_required).toBe(true);
    const t = { token: l.body.data.token };
    expect((await api().get(`${API}/accounts`).set(sAuth(t))).status).toBe(403);
    expect((await api().get(`${API}/accounts`).set(sAuth(t))).body.code).toBe('MFA_ENROLLMENT_REQUIRED');
    expect((await api().get(`${API}/campaigns/${(await seed()).campaignId}/export`).set(sAuth(t))).status).toBe(403);
    expect((await api().get(`${API}/auth/me`).set(sAuth(t))).status).toBe(200);
    await enroll(t);
    expect((await api().get(`${API}/accounts`).set(sAuth(t))).status).toBe(200);
    // Il ne peut pas le désactiver lui-même tant qu'il est obligatoire.
    expect((await api().post(`${API}/auth/2fa/disable`).set(sAuth(t)).send({ password: PW, code: '123456' })).status).toBe(403);
    // Une nouvelle connexion exige le second facteur.
    expect((await login(admin.email, PW)).body.data.mfa_required).toBe(true);
  });

  it('un administrateur réinitialise le second facteur d\'un AUTRE compte, jamais le sien ; les sessions de ce compte sont coupées', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    await enroll(sup);
    expect((await api().post(`${API}/accounts/${admin.id}/reset-2fa`).set(sAuth(admin))).status).toBe(403);
    expect((await api().post(`${API}/accounts/${sup.id}/reset-2fa`).set(sAuth(sup))).status).toBe(403);
    expect((await api().post(`${API}/accounts/${sup.id}/reset-2fa`).set(sAuth(admin))).status).toBe(200);
    expect((await login(sup.email, PW)).body.data.token).toEqual(expect.any(String)); // plus de second facteur
    expect((await sql(`SELECT 1 FROM survey.audit_log WHERE action = 'account.2fa_reset'`)).rowCount).toBe(1);
  });

  it('désactivation par le titulaire (non administrateur) : mot de passe ET code exigés', async () => {
    const sup = await mk('supervisor');
    const { secret } = await enroll(sup);
    expect((await api().post(`${API}/auth/2fa/disable`).set(sAuth(sup)).send({ password: 'faux-mot-de-passe', code: hotp(secret, stepAt(Date.now())) })).status).toBe(401);
    const ok = await api().post(`${API}/auth/2fa/disable`).set(sAuth(sup)).send({ password: PW, code: hotp(secret, stepAt(Date.now()) + 1) });
    expect(ok.status).toBe(200);
    expect((await api().get(`${API}/auth/2fa`).set(sAuth(sup))).status).toBe(401); // sessions coupées
  });
});

describe('import CSV de comptes', () => {
  const CSV = [
    'email;full_name;role;supervisor_email;zone',
    'chef@example.org;Chef Équipe;supervisor;;Dakar',
    'a1@example.org;Awa Un;investigator;chef@example.org;Dakar',
    'a2@example.org;Binta Deux;enqueteur;chef@example.org;Pikine',
  ].join('\r\n');

  it('aperçu : rapport ligne par ligne, aucune écriture ; erreurs détectées', async () => {
    const admin = await mk('survey_admin');
    const bad = CSV + '\r\nnot-an-email;X;investigator;;\r\na1@example.org;Doublon Un;investigator;;\r\nz@example.org;Zed Zed;investigator;inconnu@example.org;\r\nq@example.org;Qq Rr;boss;;';
    const r = await api().post(`${API}/accounts/import`).set(sAuth(admin)).send({ csv: bad });
    expect(r.status).toBe(200);
    expect(r.body.data.ok).toBe(3);
    const byLine = Object.fromEntries(r.body.data.rows.map((x: { line: number; errors: string[] }) => [x.line, x.errors]));
    expect(byLine[5]).toContain('invalid_email');
    expect(byLine[6]).toContain('duplicate_in_file');
    expect(byLine[7]).toContain('unknown_supervisor');
    expect(byLine[8]).toContain('invalid_role');
    expect((await sql(`SELECT count(*)::int AS n FROM survey.accounts WHERE email LIKE '%@example.org'`)).rows[0].n).toBe(0);
  });

  it('création : refusée en bloc s\'il reste une erreur ; sinon comptes créés, rattachés, invités', async () => {
    const admin = await mk('survey_admin');
    const refused = await api().post(`${API}/accounts/import`).set(sAuth(admin)).send({ csv: CSV + '\r\nbad;X;investigator;;', commit: true });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('IMPORT_HAS_ERRORS');
    expect((await sql(`SELECT count(*)::int AS n FROM survey.accounts WHERE email LIKE '%@example.org'`)).rows[0].n).toBe(0);
    const ok = await api().post(`${API}/accounts/import`).set(sAuth(admin)).send({ csv: CSV, commit: true });
    expect(ok.status).toBe(201);
    expect(ok.body.data).toMatchObject({ created: 3, failed: 0, invitations_sent: 3 });
    const rows = (await sql(`SELECT a.email, a.role, s.email AS sup FROM survey.accounts a LEFT JOIN survey.accounts s ON s.id = a.supervisor_id WHERE a.email LIKE '%@example.org' ORDER BY 1`)).rows;
    expect(rows).toEqual([
      { email: 'a1@example.org', role: 'investigator', sup: 'chef@example.org' },
      { email: 'a2@example.org', role: 'investigator', sup: 'chef@example.org' },
      { email: 'chef@example.org', role: 'supervisor', sup: null },
    ]);
    expect(memoryOutbox).toHaveLength(3);
    // Chaque invité active son compte lui-même.
    expect((await api().post(`${API}/auth/invitation/accept`).send({ token: tokenFromLastMail('a1@example.org'), password: NEW_PW })).status).toBe(200);
    // Le même fichier ne peut pas être rejoué.
    expect((await api().post(`${API}/accounts/import`).send({ csv: CSV }).set(sAuth(admin))).body.data.errors).toBe(3);
  });

  it('en-tête manquant, fichier vide, trop de lignes, rôle non administrateur', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    expect((await api().post(`${API}/accounts/import`).set(sAuth(admin)).send({ csv: 'email;role\r\na@b.co;investigator' })).body.code).toBe('IMPORT_BAD_HEADER');
    expect((await api().post(`${API}/accounts/import`).set(sAuth(admin)).send({ csv: 'email;full_name;role' })).body.code).toBe('IMPORT_EMPTY');
    const many = ['email;full_name;role', ...Array.from({ length: 201 }, (_, i) => `u${i}@example.org;User ${i};investigator`)].join('\n');
    expect((await api().post(`${API}/accounts/import`).set(sAuth(admin)).send({ csv: many })).status).toBe(413);
    expect((await api().post(`${API}/accounts/import`).set(sAuth(sup)).send({ csv: CSV })).status).toBe(403);
  });

  it('séparateur « , » et guillemets acceptés ; formule neutralisée dans le nom', async () => {
    const admin = await mk('survey_admin');
    const csv = 'email,full_name,role\r\nq1@example.org,"=HYPERLINK(""x"") Nom, Prénom",investigator';
    const r = await api().post(`${API}/accounts/import`).set(sAuth(admin)).send({ csv });
    expect(r.body.data.rows[0].full_name).not.toMatch(/^=/);
    expect(r.body.data.ok).toBe(1);
  });
});

describe('notifications internes', () => {
  const answers = (n: number) => ({ respondent: { first_name: `P${n}`, last_name: `N${n}` }, started_at: new Date(Date.now() - 300_000).toISOString(), answers: JSON.parse(JSON.stringify(base.answers)) });
  const mine = async (u: { token: string }) => (await api().get(`${API}/notifications`).set(sAuth(u))).body.data;

  it('affectation : l\'enquêteur est notifié ; il peut marquer comme lu ; chacun ne voit que les siennes', async () => {
    const admin = await mk('survey_admin');
    const inv = await mk('investigator', { assign: false });
    const other = await mk('investigator', { assign: false });
    const campaignId = (await sql(`SELECT id FROM survey.campaigns LIMIT 1`)).rows[0].id;
    const a = await api().post(`${API}/campaigns/${campaignId}/assignments`).set(sAuth(admin)).send({ investigator_id: inv.id });
    expect(a.status).toBe(201);
    const n = await mine(inv);
    expect(n.unread).toBe(1);
    expect(n.items[0]).toMatchObject({ kind: 'assignment', read_at: null });
    expect((await mine(other)).items).toEqual([]);
    expect((await api().post(`${API}/notifications/read`).set(sAuth(inv)).send({ id: n.items[0].id })).body.data.updated).toBe(1);
    expect((await mine(inv)).unread).toBe(0);
    expect((await api().post(`${API}/notifications/read`).set(sAuth(other)).send({ id: n.items[0].id })).body.data.updated).toBe(0); // pas celle d'un autre
  });

  it('objectif atteint → administrateurs (une seule fois) ; entretien signalé → superviseur de l\'équipe', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    const inv = await mk('investigator', { supervisor_id: sup.id });
    const campaignId = (await sql(`SELECT id FROM survey.campaigns LIMIT 1`)).rows[0].id;
    await sql(`UPDATE survey.campaigns SET target_interviews = 2 WHERE id = $1`, [campaignId]);
    const send = (n: number, over: object = {}) => api().post(`${API}/responses`).set(sAuth(inv)).send(interviewBody(questionnaireId, { ...answers(n), ...over }));
    expect((await send(1, { started_at: new Date(Date.now() - 5000).toISOString() })).status).toBe(201); // très court → signalé
    expect((await mine(admin)).items.filter((i: { kind: string }) => i.kind === 'target_reached')).toHaveLength(0);
    expect((await send(2)).status).toBe(201);
    expect((await send(3)).status).toBe(201);
    const a = await mine(admin);
    expect(a.items.filter((i: { kind: string }) => i.kind === 'target_reached')).toHaveLength(1);
    const s = await mine(sup);
    expect(s.items.some((i: { kind: string }) => i.kind === 'to_review')).toBe(true);
    expect(JSON.stringify([a, s])).not.toMatch(/P1|N1|first_name/); // aucune donnée de répondant
    expect((await api().get(`${API}/notifications`)).status).toBe(401);
  });

  it('enquêteur inactif : calculé à la consultation, une fois par semaine ; l\'enquêteur actif n\'est pas signalé', async () => {
    const admin = await mk('survey_admin');
    const sup = await mk('supervisor');
    const lazy = await mk('investigator', { supervisor_id: sup.id });
    const busy = await mk('investigator', { supervisor_id: sup.id });
    await sql(`UPDATE survey.campaign_assignments SET created_at = NOW() - INTERVAL '10 days'`);
    expect((await api().post(`${API}/responses`).set(sAuth(busy)).send(interviewBody(questionnaireId, answers(9)))).status).toBe(201);
    const s = (await mine(sup)).items.filter((i: { kind: string }) => i.kind === 'inactive_investigator');
    expect(s).toHaveLength(1);
    expect(s[0].title).toContain('Test investigator'); // nom du compte, jamais celui d'un répondant
    void lazy;
    await mine(sup);
    expect((await mine(sup)).items.filter((i: { kind: string }) => i.kind === 'inactive_investigator')).toHaveLength(1); // pas de doublon
    expect((await mine(admin)).items.filter((i: { kind: string }) => i.kind === 'inactive_investigator')).toHaveLength(1);
    expect((await mine(lazy)).items).toEqual([]);
  });
});
