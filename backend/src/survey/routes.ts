import { NextFunction, Response, Router } from 'express';
import { body, param, query } from 'express-validator';
import { ResponseUtil, SurveyError, validate } from './http';
import { log } from './log';
import { surveyConfig } from './config';
import { getSurveyPool } from './db';
import { SurveyRequest, requireSurveyPermission, signMfaToken, signSurveyToken, surveyAuth, surveyEnabledGate, verifyMfaToken } from './auth';
import crypto from 'crypto';
import * as mfa from './mfa.service';
import * as tokens from './tokens.service';
import * as notifications from './notifications.service';
import * as accountsImport from './accountsImport.service';
import { consume } from './rateLimit/limiter';
import { normalizeIp } from './rateLimit/keys';
import { permissionsOf } from './permissions';
import { surveyAudit } from './audit';
import { THRESHOLDS } from './rateLimit/config';
import { LimiterUnavailable, finalizeLogin, reserveLogin, resetAccountFailures } from './rateLimit/limiter';
import { limitRead, limitWrite } from './rateLimit/middleware';
import * as accounts from './accounts.service';
import * as responses from './responses.service';
import { collectionGate } from './collection';
import * as campaigns from './campaigns.service';
import * as lifecycle from './lifecycle.service';
import * as review from './review.service';
import * as reporting from './reporting.service';
import * as questionnaires from './questionnaires.service';
import * as retention from './retention.service';
import * as erasureRequests from './erasureRequests.service';
import { BASES, Basis } from './reporting';

/**
 * Routes de SEN GP Survey : exactement 69 (25 + 13 de la phase 1 + 4 de la phase 3 + 4 de la phase 4 + 13 de la phase 5 + 6 de la phase 6 + 4 de la phase 7), sous /api/v1/survey (voir tests/survey/surface). Toute autre route répond 404.
 * Chaque route métier déclare EXPLICITEMENT son type de limite (`limitRead` / `limitWrite`), après l'authentification.
 * Aucune route de suppression ni de modification générale des campagnes ; le cycle de vie (activer, pause, reprise, clôture) passe par des routes dédiées ; aucune création de compte hors enquêteurs et superviseurs.
 */
const router = Router();

type Handler = (req: SurveyRequest, res: Response) => Promise<unknown>;
/** Convertit les erreurs métier en réponses HTTP. Une panne de stockage ou du limiteur donne un 503 générique ; le reste, un 500 sans détail. */
const wrap = (fn: Handler) => async (req: SurveyRequest, res: Response, next: NextFunction) => {
  try {
    await fn(req, res);
  } catch (e) {
    if (e instanceof SurveyError) {
      res.status(e.status).json({
        success: false,
        error: e.message,
        message: e.message,
        ...(e.code ? { code: e.code } : {}),
        ...(e.details ? { errors: e.details } : {}),
      });
      return;
    }
    if (e instanceof LimiterUnavailable) {
      log.error({ event: 'limiter_unavailable', request_id: req.requestId, error_category: 'limiter_unavailable' });
      ResponseUtil.unavailable(res);
      return;
    }
    // Base indisponible (connexion refusée, délai, trop de connexions, arrêt du serveur…) : 503 générique, jamais de détail dans la réponse.
    if (isDbUnavailable(e)) {
      log.error({ event: 'db_error', request_id: req.requestId, error_category: 'db_unavailable' });
      ResponseUtil.unavailable(res);
      return;
    }
    next(e);
  }
};

/** Codes SQLSTATE 08 (connexion), 53 (ressources), 57 (arrêt/annulation), 58 (système), 55 (objet non prêt) ; erreurs réseau Node (ECONNREFUSED…) ; délais du pool. */
export function isDbUnavailable(e: unknown): boolean {
  const err = e as { code?: string; message?: string };
  if (typeof err?.code === 'string' && (/^(08|53|55|57|58)/.test(err.code) || /^E[A-Z]+$/.test(err.code))) return true;
  return typeof err?.message === 'string' && /timeout exceeded when trying to connect|Connection terminated|Client has encountered a connection error/i.test(err.message);
}

const actorOf = (req: SurveyRequest) => ({ id: req.surveyUser!.id, role: req.surveyUser!.role });

// --- Santé ------------------------------------------------------------------------------------
// /health : réponse CONSTANTE, sans base, sans version, sans détail de configuration.
router.get('/health', (_req, res) => {
  res.status(200).json({ status: 'ok' });
});

// Toute route CONNUE exige que le service soit configuré (503 générique sinon) ; une route inconnue tombe dans le 404 générique de l'application.
const routeExists = (req: { method: string; path: string }): boolean =>
  (router.stack as unknown as Array<{ route?: { methods: Record<string, boolean> }; match: (p: string) => boolean }>).some(
    (l) => !!l.route && l.route.methods[req.method.toLowerCase()] === true && l.match(req.path)
  );
router.use((req, res, next) => (routeExists(req) ? surveyEnabledGate(req, res, next) : next()));

// /ready : 200 ou 503, sans corps détaillé.
router.get('/ready', async (_req, res) => {
  try {
    await getSurveyPool().query('SELECT 1');
    res.status(200).json({ status: 'ready' });
  } catch {
    res.status(503).json({ status: 'unavailable' });
  }
});

// --- Authentification -------------------------------------------------------------------------
router.post(
  '/auth/login',
  validate([
    body('email').isString().trim().isLength({ min: 3, max: 255 }).withMessage('Invalid email format'),
    body('password').isString().notEmpty().isLength({ max: 1024 }).withMessage('Password is required'),
  ]),
  wrap(async (req, res) => {
    const secret = surveyConfig().secret!;
    // 1. Réservation ATOMIQUE (trois événements « pending ») : refus 429 sans aucune trace partielle.
    const r = await reserveLogin(secret, req.ip, req.body.email);
    if (!r.allowed) {
      log.warn({ event: 'rate_limited', request_id: req.requestId, bucket: r.bucket, status: 429 });
      return ResponseUtil.tooMany(res, r.retryAfterSeconds);
    }
    const t = THRESHOLDS;
    // Alertes au franchissement exact du seuil : seulement le compartiment et le nombre, jamais d'IP ni d'e-mail.
    if (r.counts.ipFailure === t.loginIpFailure.alert) log.warn({ event: 'rate_alert', bucket: 'login_ip_failure', count: r.counts.ipFailure });
    if (r.counts.ipTotal === t.loginIpTotal.alert) log.warn({ event: 'rate_alert', bucket: 'login_ip_total', count: r.counts.ipTotal });
    if (r.counts.accountFailure === t.loginAccountFailure.alert) log.warn({ event: 'rate_alert', bucket: 'login_account_failure', count: r.counts.accountFailure });

    // 2. Vérification des identifiants.
    let result: accounts.AuthResult;
    try {
      result = await accounts.verifyCredentials(req.body.email, req.body.password);
    } catch (e) {
      if (e instanceof SurveyError) {
        // Échec d'authentification : la réservation devient un échec définitif. Si cette écriture échoue, elle reste « pending » (comptée).
        await finalizeLogin(r.reservation, false).catch(() => undefined);
        await surveyAudit({ id: null, role: null }, 'auth.login_failed', undefined, undefined, { status: e.status });
      }
      throw e; // panne de base : la réservation reste « pending », comptée jusqu'à expiration
    }
    // 3. Succès : les événements de quota d'échec cessent de compter (l'événement de tentative totale reste compté).
    await finalizeLogin(r.reservation, true);
    await surveyAudit({ id: result.account.id, role: result.account.role }, 'auth.login', { type: 'account', id: result.account.id });
    if (await mfa.hasConfirmedTotp(result.account.id)) {
      // Mot de passe correct, second facteur à fournir : AUCUN jeton de session à ce stade.
      return ResponseUtil.success(res, { mfa_required: true, mfa_token: signMfaToken(result.account.id, result.token_version) });
    }
    return ResponseUtil.success(res, {
      token: signSurveyToken(result.account, result.token_version),
      account: result.account,
      permissions: permissionsOf(result.account.role),
      mfa_enrollment_required: result.account.role === 'survey_admin' && mfa.mfaRequiredForAdmins(),
    });
  })
);

// --- Routes publiques de la phase 5 (limitées par adresse) ------------------------------------------
const limitPublic = async (req: SurveyRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const r = await consume(surveyConfig().secret!, 'write', `public:${normalizeIp(req.ip)}`);
    if (!r.allowed) { ResponseUtil.tooMany(res, r.retryAfterSeconds); return; }
    next();
  } catch {
    ResponseUtil.unavailable(res);
  }
};
const tokenCheck = body('token').isString().isLength({ min: 20, max: 100 }).withMessage('Invalid link');

router.post(
  '/auth/login/2fa',
  limitPublic,
  validate([body('mfa_token').isString().isLength({ min: 20, max: 1000 }), body('code').isString().isLength({ min: 6, max: 16 }).withMessage('Invalid code')]),
  wrap(async (req, res) => {
    const t = verifyMfaToken(req.body.mfa_token);
    if (!t) return ResponseUtil.unauthorized(res, 'Invalid or expired verification');
    const a = (await getSurveyPool().query(`SELECT id, role, status, token_version FROM survey.accounts WHERE id = $1`, [t.sub])).rows[0];
    if (!a || a.status !== 'active' || Number(a.token_version) !== Number(t.tv)) return ResponseUtil.unauthorized(res, 'Invalid or expired verification');
    if (!(await mfa.verifyLoginCode(a.id, req.body.code))) {
      await surveyAudit({ id: a.id, role: a.role }, 'auth.2fa_failed', { type: 'account', id: a.id });
      return ResponseUtil.unauthorized(res, 'Invalid code');
    }
    await getSurveyPool().query(`UPDATE survey.accounts SET last_login_at = NOW() WHERE id = $1`, [a.id]);
    await surveyAudit({ id: a.id, role: a.role }, 'auth.login_2fa', { type: 'account', id: a.id });
    const account = await accounts.getAccount(a.id);
    return ResponseUtil.success(res, { token: signSurveyToken({ id: a.id, role: a.role }, a.token_version), account, permissions: permissionsOf(a.role) });
  })
);

router.post(
  '/auth/invitation/accept',
  limitPublic,
  validate([tokenCheck, body('password').isString().notEmpty().isLength({ max: 200 })]),
  wrap(async (req, res) => {
    const u = await tokens.acceptInvitation(req.body.token, req.body.password);
    await surveyAudit({ id: u.id, role: u.role }, 'auth.invitation_accepted', { type: 'account', id: u.id });
    const account = await accounts.getAccount(u.id);
    // Un administrateur sans second facteur reçoit un jeton limité à l'activation du second facteur (voir surveyAuth).
    if (await mfa.hasConfirmedTotp(u.id)) return ResponseUtil.success(res, { mfa_required: true, mfa_token: signMfaToken(u.id, u.token_version) });
    return ResponseUtil.success(res, { token: signSurveyToken({ id: u.id, role: u.role }, u.token_version), account, permissions: permissionsOf(u.role), mfa_enrollment_required: u.role === 'survey_admin' && mfa.mfaRequiredForAdmins() });
  })
);

// Réponse IDENTIQUE que le compte existe ou non (aucune énumération).
router.post(
  '/auth/forgot-password',
  limitPublic,
  validate([body('email').isString().trim().isLength({ min: 3, max: 255 })]),
  wrap(async (req, res) => {
    await tokens.requestPasswordReset(req.body.email);
    await surveyAudit({ id: null, role: null }, 'auth.password_reset_requested');
    return ResponseUtil.success(res, { message: 'If an account matches, an e-mail with a link has been sent.' });
  })
);

router.post(
  '/auth/reset-password',
  limitPublic,
  validate([tokenCheck, body('password').isString().notEmpty().isLength({ max: 200 })]),
  wrap(async (req, res) => {
    const id = await tokens.resetPasswordWithToken(req.body.token, req.body.password);
    await surveyAudit({ id, role: null }, 'auth.password_reset', { type: 'account', id });
    return ResponseUtil.success(res, { message: 'Password updated. You can sign in.' });
  })
);

// --- Second facteur (TOTP) --------------------------------------------------------------------------
router.get('/auth/2fa', surveyAuth, limitRead, wrap(async (req, res) => {
  const s = await mfa.status(req.surveyUser!.id);
  return ResponseUtil.success(res, { ...s, required: req.surveyUser!.role === 'survey_admin' && mfa.mfaRequiredForAdmins() });
}));

router.post('/auth/2fa/begin', surveyAuth, limitWrite, wrap(async (req, res) => ResponseUtil.success(res, await mfa.beginEnrollment(req.surveyUser!.id, req.surveyUser!.email))));

router.post(
  '/auth/2fa/confirm',
  surveyAuth,
  limitWrite,
  validate([body('code').isString().isLength({ min: 6, max: 8 })]),
  wrap(async (req, res) => {
    const codes = await mfa.confirmEnrollment(req.surveyUser!.id, req.body.code);
    await surveyAudit(actorOf(req), 'auth.2fa_enabled', { type: 'account', id: req.surveyUser!.id });
    return ResponseUtil.success(res, { recovery_codes: codes });
  })
);

router.post(
  '/auth/2fa/disable',
  surveyAuth,
  limitWrite,
  validate([body('password').isString().notEmpty(), body('code').isString().isLength({ min: 6, max: 16 })]),
  wrap(async (req, res) => {
    const u = req.surveyUser!;
    if (u.role === 'survey_admin' && mfa.mfaRequiredForAdmins()) return ResponseUtil.forbidden(res, 'Two-factor authentication is mandatory for administrators');
    if (!(await accounts.verifyOwnPassword(u.id, req.body.password)) || !(await mfa.verifyLoginCode(u.id, req.body.code))) return ResponseUtil.unauthorized(res, 'Invalid password or code');
    await mfa.disable(u.id);
    await surveyAudit(actorOf(req), 'auth.2fa_disabled', { type: 'account', id: u.id });
    return ResponseUtil.success(res, { enabled: false });
  })
);

router.post(
  '/accounts/:id/reset-2fa',
  surveyAuth,
  limitWrite,
  requireSurveyPermission('accounts:write'),
  validate([param('id').isUUID().withMessage('Invalid id')]),
  wrap(async (req, res) => {
    if (req.params.id === req.surveyUser!.id) return ResponseUtil.forbidden(res, 'Use another administrator to reset your own second factor');
    if (!(await accounts.getAccount(req.params.id))) return ResponseUtil.notFound(res, 'Account not found');
    await mfa.disable(req.params.id);
    await surveyAudit(actorOf(req), 'account.2fa_reset', { type: 'account', id: req.params.id });
    return ResponseUtil.success(res, { enabled: false });
  })
);

// --- Invitations et import de comptes (administrateur) ------------------------------------------------
router.post(
  '/accounts/:id/invite',
  surveyAuth,
  limitWrite,
  requireSurveyPermission('accounts:write'),
  validate([param('id').isUUID().withMessage('Invalid id')]),
  wrap(async (req, res) => {
    const r = await tokens.inviteAccount(req.params.id, req.surveyUser!.id);
    await surveyAudit(actorOf(req), 'account.invited', { type: 'account', id: req.params.id }, undefined, { sent: r.sent });
    return ResponseUtil.success(res, r);
  })
);

router.post(
  '/accounts/import',
  surveyAuth,
  limitWrite,
  requireSurveyPermission('accounts:write'),
  validate([body('csv').isString().notEmpty().isLength({ max: 120000 }), body('commit').optional().isBoolean({ strict: true })]),
  wrap(async (req, res) => {
    if (req.body.commit === true) return ResponseUtil.created(res, await accountsImport.commitImport(req.body.csv, actorOf(req)));
    return ResponseUtil.success(res, await accountsImport.validateImport(req.body.csv));
  })
);

// --- Notifications internes ----------------------------------------------------------------------------
router.get(
  '/notifications',
  surveyAuth,
  limitRead,
  validate([query('limit').optional().isInt({ min: 1, max: 100 }), query('unread').optional().isIn(['0', '1'])]),
  wrap(async (req, res) => ResponseUtil.success(res, await notifications.list(req.surveyUser!, parseInt(String(req.query.limit || '30'), 10), req.query.unread === '1')))
);

router.post(
  '/notifications/read',
  surveyAuth,
  limitWrite,
  validate([body('id').optional().isInt({ min: 1 }), body('all').optional().isBoolean({ strict: true })]),
  wrap(async (req, res) => {
    const n = req.body.all === true ? await notifications.markRead(req.surveyUser!, 'all') : await notifications.markRead(req.surveyUser!, parseInt(String(req.body.id), 10));
    return ResponseUtil.success(res, { updated: n });
  })
);

router.get('/auth/me', surveyAuth, limitRead, wrap(async (req, res) => {
  const account = await accounts.getAccount(req.surveyUser!.id);
  return ResponseUtil.success(res, { account, permissions: permissionsOf(req.surveyUser!.role) });
}));

router.post(
  '/auth/change-password',
  surveyAuth,
  limitWrite,
  validate([
    body('current_password').isString().notEmpty().withMessage('Current password is required'),
    body('new_password').isString().notEmpty().withMessage('New password is required'),
  ]),
  wrap(async (req, res) => {
    const tv = await accounts.changeOwnPassword(req.surveyUser!.id, req.body.current_password, req.body.new_password);
    await surveyAudit(actorOf(req), 'auth.password_changed', { type: 'account', id: req.surveyUser!.id });
    return ResponseUtil.success(res, { token: signSurveyToken({ id: req.surveyUser!.id, role: req.surveyUser!.role }, tv) });
  })
);

// --- Comptes ----------------------------------------------------------------------------------
router.get('/accounts', surveyAuth, limitRead, wrap(async (req, res) => {
  const u = req.surveyUser!;
  if (u.role === 'investigator') return ResponseUtil.forbidden(res, 'Insufficient permissions');
  return ResponseUtil.success(res, await accounts.listAccounts(u));
}));

router.post(
  '/accounts/:id/reset-password',
  surveyAuth,
  limitWrite,
  requireSurveyPermission('accounts:write'),
  validate([param('id').isUUID().withMessage('Invalid id'), body('password').isString().notEmpty().withMessage('Password is required')]),
  wrap(async (req, res) => {
    const email = await accounts.resetPassword(req.params.id, req.body.password);
    // Le journal d'événements du limiteur est la seule source des échecs : on remet à zéro le compteur de CE compte.
    let counterReset = true;
    try {
      await resetAccountFailures(surveyConfig().secret!, email);
    } catch {
      counterReset = false;
      log.error({ event: 'limiter_reset_failed', request_id: req.requestId, error_category: 'limiter_unavailable' });
    }
    await surveyAudit(actorOf(req), 'account.password_reset', { type: 'account', id: req.params.id }, undefined, { counter_reset: counterReset });
    return ResponseUtil.success(res, undefined, 'Password reset; the user must change it at next login');
  })
);

// --- Enquêteurs (phase 3.5) ---------------------------------------------------------------------
// Réservés à l'administrateur de l'enquête (accounts:read / accounts:write). Ils s'appuient sur le service des comptes existant et
// n'agissent que sur les comptes de rôle `investigator`. La réinitialisation du mot de passe réutilise POST /accounts/:id/reset-password.
const INVESTIGATOR_STATUSES = ['active', 'suspended', 'disabled'];
const notAllowed = (field: string) =>
  body(field).not().exists().withMessage(`${field} cannot be set from the investigator screens`);

router.get(
  '/investigators',
  surveyAuth,
  limitRead,
  requireSurveyPermission('accounts:read'),
  validate([
    query('q').optional().isString().isLength({ max: 100 }),
    query('status').optional().isIn(INVESTIGATOR_STATUSES),
    query('zone').optional().isString().isLength({ max: 120 }),
    query('limit').optional().isInt({ min: 1, max: 50 }),
    query('offset').optional().isInt({ min: 0 }),
  ]),
  wrap(async (req, res) => {
    const qs = req.query as Record<string, string | undefined>;
    return ResponseUtil.success(
      res,
      await accounts.listInvestigators({
        q: qs.q?.trim() || undefined,
        status: qs.status as accounts.AccountStatus | undefined,
        zone: qs.zone || undefined,
        limit: parseInt(qs.limit || '10', 10),
        offset: parseInt(qs.offset || '0', 10),
      })
    );
  })
);

router.get(
  '/investigators/:id',
  surveyAuth,
  limitRead,
  requireSurveyPermission('accounts:read'),
  validate([param('id').isUUID().withMessage('Invalid id')]),
  wrap(async (req, res) => ResponseUtil.success(res, await accounts.getInvestigator(req.params.id)))
);

router.post(
  '/investigators',
  surveyAuth,
  limitWrite,
  requireSurveyPermission('accounts:write'),
  validate([
    body('email').isEmail().withMessage('Invalid email format'),
    body('full_name').isString().trim().isLength({ min: 2, max: 160 }).withMessage('Full name is required'),
    body('invite').optional().isBoolean({ strict: true }),
    body('password').if((_v: unknown, { req }) => req.body?.invite !== true).isString().notEmpty().withMessage('Password is required'),
    body('supervisor_id').optional({ values: 'null' }).isUUID().withMessage('Invalid supervisor_id'),
    body('zone').optional({ values: 'null' }).isString().isLength({ max: 120 }),
    notAllowed('role'),
    notAllowed('status'),
  ]),
  wrap(async (req, res) => {
    const { email, full_name, supervisor_id, zone } = req.body;
    const invite = req.body.invite === true;
    const password = invite ? crypto.randomBytes(24).toString('base64url') : req.body.password;
    const account = await accounts.createInvestigator({ email, full_name, password, supervisor_id, zone }, req.surveyUser!.id);
    await surveyAudit(actorOf(req), 'account.created', { type: 'account', id: account.id }, undefined, { role: account.role, invited: invite });
    const invitation = invite ? await tokens.inviteAccount(account.id, req.surveyUser!.id) : undefined;
    return ResponseUtil.created(res, invitation ? { ...account, invitation } : account);
  })
);

router.patch(
  '/investigators/:id',
  surveyAuth,
  limitWrite,
  requireSurveyPermission('accounts:write'),
  validate([
    param('id').isUUID().withMessage('Invalid id'),
    body('email').optional().isEmail().withMessage('Invalid email format'),
    body('full_name').optional().isString().trim().isLength({ min: 2, max: 160 }),
    body('supervisor_id').optional({ values: 'null' }).isUUID().withMessage('Invalid supervisor_id'),
    body('zone').optional({ values: 'null' }).isString().isLength({ max: 120 }),
    notAllowed('role'),
    notAllowed('status'),
    notAllowed('phone'),
    body().custom((b) => ['email', 'full_name', 'supervisor_id', 'zone'].some((k) => b && b[k] !== undefined)).withMessage('Nothing to update'),
  ]),
  wrap(async (req, res) => {
    const { email, full_name, supervisor_id, zone } = req.body;
    const account = await accounts.updateInvestigator(req.params.id, { email, full_name, supervisor_id, zone }, req.surveyUser!.id);
    await surveyAudit(actorOf(req), 'account.updated', { type: 'account', id: account.id }, undefined, {
      fields: ['email', 'full_name', 'supervisor_id', 'zone'].filter((k) => (req.body as Record<string, unknown>)[k] !== undefined),
    });
    return ResponseUtil.success(res, account);
  })
);

router.post(
  '/investigators/:id/status',
  surveyAuth,
  limitWrite,
  requireSurveyPermission('accounts:write'),
  validate([param('id').isUUID().withMessage('Invalid id'), body('status').isIn(['active', 'suspended']).withMessage('status must be active or suspended')]),
  wrap(async (req, res) => {
    const { account, from } = await accounts.setInvestigatorStatus(req.params.id, req.body.status);
    await surveyAudit(actorOf(req), 'account.updated', { type: 'account', id: account.id }, undefined, { fields: ['status'], from, to: account.status });
    return ResponseUtil.success(res, account);
  })
);

// --- Superviseurs (phase 3.6) ---------------------------------------------------------------------
// Même organisation que les enquêteurs, au-dessus du même service de comptes et restreinte au rôle `supervisor`. Suspendre un
// superviseur ne modifie aucun enquêteur ; la réinitialisation du mot de passe réutilise POST /accounts/:id/reset-password.
router.get(
  '/supervisors',
  surveyAuth,
  limitRead,
  requireSurveyPermission('accounts:read'),
  validate([
    query('q').optional().isString().isLength({ max: 100 }),
    query('status').optional().isIn(INVESTIGATOR_STATUSES),
    query('zone').optional().isString().isLength({ max: 120 }),
    query('limit').optional().isInt({ min: 1, max: 50 }),
    query('offset').optional().isInt({ min: 0 }),
  ]),
  wrap(async (req, res) => {
    const qs = req.query as Record<string, string | undefined>;
    return ResponseUtil.success(
      res,
      await accounts.listSupervisors({
        q: qs.q?.trim() || undefined,
        status: qs.status as accounts.AccountStatus | undefined,
        zone: qs.zone || undefined,
        limit: parseInt(qs.limit || '10', 10),
        offset: parseInt(qs.offset || '0', 10),
      })
    );
  })
);

router.get(
  '/supervisors/:id',
  surveyAuth,
  limitRead,
  requireSurveyPermission('accounts:read'),
  validate([param('id').isUUID().withMessage('Invalid id')]),
  wrap(async (req, res) => ResponseUtil.success(res, await accounts.getSupervisor(req.params.id)))
);

router.post(
  '/supervisors',
  surveyAuth,
  limitWrite,
  requireSurveyPermission('accounts:write'),
  validate([
    body('email').isEmail().withMessage('Invalid email format'),
    body('full_name').isString().trim().isLength({ min: 2, max: 160 }).withMessage('Full name is required'),
    body('invite').optional().isBoolean({ strict: true }),
    body('password').if((_v: unknown, { req }) => req.body?.invite !== true).isString().notEmpty().withMessage('Password is required'),
    body('zone').optional({ values: 'null' }).isString().isLength({ max: 120 }),
    notAllowed('role'),
    notAllowed('status'),
    notAllowed('supervisor_id'),
  ]),
  wrap(async (req, res) => {
    const { email, full_name, zone } = req.body;
    const invite = req.body.invite === true;
    const password = invite ? crypto.randomBytes(24).toString('base64url') : req.body.password;
    const account = await accounts.createSupervisor({ email, full_name, password, zone }, req.surveyUser!.id);
    await surveyAudit(actorOf(req), 'account.created', { type: 'account', id: account.id }, undefined, { role: account.role, invited: invite });
    const invitation = invite ? await tokens.inviteAccount(account.id, req.surveyUser!.id) : undefined;
    return ResponseUtil.created(res, invitation ? { ...account, invitation } : account);
  })
);

router.patch(
  '/supervisors/:id',
  surveyAuth,
  limitWrite,
  requireSurveyPermission('accounts:write'),
  validate([
    param('id').isUUID().withMessage('Invalid id'),
    body('email').optional().isEmail().withMessage('Invalid email format'),
    body('full_name').optional().isString().trim().isLength({ min: 2, max: 160 }),
    body('zone').optional({ values: 'null' }).isString().isLength({ max: 120 }),
    notAllowed('role'),
    notAllowed('status'),
    notAllowed('phone'),
    notAllowed('supervisor_id'),
    body().custom((b) => ['email', 'full_name', 'zone'].some((k) => b && b[k] !== undefined)).withMessage('Nothing to update'),
  ]),
  wrap(async (req, res) => {
    const { email, full_name, zone } = req.body;
    const account = await accounts.updateSupervisor(req.params.id, { email, full_name, zone }, req.surveyUser!.id);
    await surveyAudit(actorOf(req), 'account.updated', { type: 'account', id: account.id }, undefined, {
      fields: ['email', 'full_name', 'zone'].filter((k) => (req.body as Record<string, unknown>)[k] !== undefined),
    });
    return ResponseUtil.success(res, account);
  })
);

router.post(
  '/supervisors/:id/status',
  surveyAuth,
  limitWrite,
  requireSurveyPermission('accounts:write'),
  validate([param('id').isUUID().withMessage('Invalid id'), body('status').isIn(['active', 'suspended']).withMessage('status must be active or suspended')]),
  wrap(async (req, res) => {
    const { account, from } = await accounts.setSupervisorStatus(req.params.id, req.body.status);
    await surveyAudit(actorOf(req), 'account.updated', { type: 'account', id: account.id }, undefined, { fields: ['status'], from, to: account.status });
    return ResponseUtil.success(res, account);
  })
);

// --- Campagnes ---------------------------------------------------------------------------------
// Réservées à l'administrateur de l'enquête (campaigns:read / campaigns:write). Superviseurs et enquêteurs : 403.
const isoDate = (v: unknown) =>
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);

router.get(
  '/campaigns',
  surveyAuth,
  limitRead,
  requireSurveyPermission('campaigns:read'),
  validate([
    query('q').optional().isString().isLength({ max: 100 }),
    query('status').optional().isIn([...campaigns.CAMPAIGN_STATUSES]),
    query('from').optional().custom(isoDate).withMessage('from must be a date YYYY-MM-DD'),
    query('to').optional().custom(isoDate).withMessage('to must be a date YYYY-MM-DD'),
    query('sort').optional().isIn(['created', 'name', 'period']),
    query('dir').optional().isIn(['asc', 'desc']),
    query('limit').optional().isInt({ min: 1, max: 50 }),
    query('offset').optional().isInt({ min: 0 }),
  ]),
  wrap(async (req, res) => {
    const qs = req.query as Record<string, string | undefined>;
    return ResponseUtil.success(
      res,
      await campaigns.listCampaigns({
        q: qs.q?.trim() || undefined,
        status: qs.status as campaigns.CampaignStatus | undefined,
        from: qs.from,
        to: qs.to,
        sort: qs.sort as 'created' | 'name' | 'period' | undefined,
        dir: qs.dir as 'asc' | 'desc' | undefined,
        limit: parseInt(qs.limit || '10', 10),
        offset: parseInt(qs.offset || '0', 10),
      })
    );
  })
);

const positiveInt = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 2147483647;

// Versions publiées sélectionnables pour une nouvelle campagne : lecture seule, sans contenu, réservée à l'administrateur.
router.get(
  '/questionnaires/published',
  surveyAuth,
  limitRead,
  requireSurveyPermission('campaigns:write'),
  wrap(async (_req, res) => ResponseUtil.success(res, await campaigns.listPublishedQuestionnaires()))
);

// Création : TOUJOURS en brouillon, avec questionnaire et version exacts (une transaction). L'activation reste distincte.
router.post(
  '/campaigns',
  surveyAuth,
  limitWrite,
  requireSurveyPermission('campaigns:write'),
  validate([
    body('name').isString().trim().isLength({ min: 3, max: 160 }).withMessage('name must be 3 to 160 characters'),
    body('description').optional({ values: 'null' }).isString().isLength({ max: 300 }),
    body('starts_on').custom(isoDate).withMessage('starts_on is required and must be a date YYYY-MM-DD'),
    body('ends_on').custom(isoDate).withMessage('ends_on is required and must be a date YYYY-MM-DD'),
    body('questionnaire_id').isUUID().withMessage('questionnaire_id is required'),
    body('target_interviews').optional({ values: 'null' }).custom(positiveInt).withMessage('target_interviews must be a positive integer'),
  ]),
  wrap(async (req, res) => {
    // Clé d'idempotence : en-tête facultatif (sans lui, la création n'est pas protégée contre le rejeu), mais s'il est présent il doit
    // être un UUID v4. Elle est liée au compte du jeton et à l'opération `campaign.create` par le service.
    const rawKey = req.header('Idempotency-Key');
    if (rawKey !== undefined && !campaigns.isIdempotencyKey(rawKey)) {
      throw new SurveyError(400, 'Idempotency-Key must be a UUID v4', 'INVALID_IDEMPOTENCY_KEY');
    }
    // La campagne, sa trace d'audit `campaign.created` et le résultat à rejouer sont validés dans la même transaction (le service).
    const r = await campaigns.createCampaign(req.body, { actor: actorOf(req), idempotencyKey: rawKey });
    if (r.replayed) {
      res.setHeader('Idempotency-Replayed', 'true');
      res.setHeader('Access-Control-Expose-Headers', 'Idempotency-Replayed'); // lisible par un client navigateur d'une autre origine
    }
    return ResponseUtil.created(res, r.campaign); // 201 : le statut mémorisé est toujours 201 (création)
  })
);

// Détail d'une campagne (écran « Détail d'une campagne ») : agrégats uniquement, aucune donnée individuelle.
router.get(
  '/campaigns/:id',
  surveyAuth,
  limitRead,
  requireSurveyPermission('campaigns:read'),
  validate([param('id').isUUID().withMessage('Invalid id')]),
  wrap(async (req, res) => ResponseUtil.success(res, await campaigns.getCampaignDetail(req.params.id)))
);

// Objectif de collecte : brouillon seulement (409 TARGET_LOCKED sinon). `null` retire l'objectif. Audit atomique : ancienne et nouvelle valeur, dans la même transaction.
router.patch(
  '/campaigns/:id/target',
  surveyAuth,
  limitWrite,
  requireSurveyPermission('campaigns:write'),
  validate([
    param('id').isUUID().withMessage('Invalid id'),
    body('target_interviews')
      .custom((v, { req }) => Object.prototype.hasOwnProperty.call(req.body, 'target_interviews') && (v === null || positiveInt(v)))
      .withMessage('target_interviews must be a positive integer or null'),
  ]),
  wrap(async (req, res) => {
    // L'audit est écrit dans la même transaction que la modification (voir updateTargetInterviews).
    await campaigns.updateTargetInterviews(req.params.id, req.body.target_interviews, actorOf(req));
    return ResponseUtil.success(res, await campaigns.getCampaignDetail(req.params.id));
  })
);


// --- Cycle de vie des campagnes (phase 1) ---------------------------------------------------------
// Les transitions sont aussi imposées par la base (déclencheur campaign_rules). Chaque transition est auditée et laisse un événement.
const lifecycleRoute = (action: lifecycle.LifecycleAction) =>
  router.post(
    `/campaigns/:id/${action === 'activate' ? 'activate' : action}`,
    surveyAuth,
    limitWrite,
    requireSurveyPermission('campaigns:write'),
    validate([
      param('id').isUUID().withMessage('Invalid id'),
      body('consent_validated').optional().isBoolean({ strict: true }).withMessage('consent_validated must be a boolean'),
    ]),
    wrap(async (req, res) => {
      const r = await lifecycle.transitionCampaign(req.params.id, action, actorOf(req), { consentValidated: req.body?.consent_validated === true });
      return ResponseUtil.success(res, r);
    })
  );
lifecycleRoute('activate');
lifecycleRoute('pause');
lifecycleRoute('resume');
lifecycleRoute('close');

// --- Affectations et objectifs par zone -----------------------------------------------------------
router.get(
  '/campaigns/:id/assignments',
  surveyAuth,
  limitRead,
  requireSurveyPermission('campaigns:read'),
  validate([param('id').isUUID().withMessage('Invalid id')]),
  wrap(async (req, res) => {
    await campaigns.getCampaignDetail(req.params.id); // 404 si la campagne n'existe pas
    return ResponseUtil.success(res, await lifecycle.listAssignments(req.params.id));
  })
);

router.post(
  '/campaigns/:id/assignments',
  surveyAuth,
  limitWrite,
  requireSurveyPermission('campaigns:write'),
  validate([
    param('id').isUUID().withMessage('Invalid id'),
    body('investigator_id').isUUID().withMessage('investigator_id is required'),
    body('zone_id').optional({ values: 'null' }).isUUID().withMessage('Invalid zone_id'),
    body('target_interviews').optional({ values: 'null' }).custom(positiveInt).withMessage('target_interviews must be a positive integer'),
  ]),
  wrap(async (req, res) => ResponseUtil.created(res, await lifecycle.assignInvestigator(req.params.id, req.body, actorOf(req))))
);

router.post(
  '/campaigns/:id/assignments/:aid/end',
  surveyAuth,
  limitWrite,
  requireSurveyPermission('campaigns:write'),
  validate([param('id').isUUID().withMessage('Invalid id'), param('aid').isUUID().withMessage('Invalid id')]),
  wrap(async (req, res) => ResponseUtil.success(res, await lifecycle.endAssignment(req.params.id, req.params.aid, actorOf(req))))
);

router.put(
  '/campaigns/:id/quotas',
  surveyAuth,
  limitWrite,
  requireSurveyPermission('campaigns:write'),
  validate([
    param('id').isUUID().withMessage('Invalid id'),
    body('quotas').isArray({ max: 200 }).withMessage('quotas must be an array'),
    body('quotas.*.zone_id').isUUID().withMessage('Invalid zone_id'),
    body('quotas.*.target_interviews').custom(positiveInt).withMessage('target_interviews must be a positive integer'),
  ]),
  wrap(async (req, res) => ResponseUtil.success(res, await lifecycle.setQuotas(req.params.id, req.body.quotas, actorOf(req))))
);

// Avancement : l'administrateur voit tout, un superviseur seulement les enquêteurs rattachés à lui. Aucune identité de répondant.
router.get(
  '/campaigns/:id/progress',
  surveyAuth,
  limitRead,
  validate([param('id').isUUID().withMessage('Invalid id')]),
  wrap(async (req, res) => {
    const u = req.surveyUser!;
    const perms = permissionsOf(u.role);
    if (!perms.includes('campaigns:read') && !perms.includes('campaigns:progress:team')) return ResponseUtil.forbidden(res, 'Insufficient permissions');
    return ResponseUtil.success(res, await lifecycle.campaignProgress(req.params.id, u));
  })
);

router.get(
  '/me/campaigns',
  surveyAuth,
  limitRead,
  requireSurveyPermission('campaigns:read:assigned'),
  wrap(async (req, res) => ResponseUtil.success(res, await lifecycle.myCampaigns(req.surveyUser!)))
);

// --- Zones ----------------------------------------------------------------------------------------
router.get('/zones', surveyAuth, limitRead, requireSurveyPermission('zones:read'), wrap(async (_req, res) => ResponseUtil.success(res, await lifecycle.listZones())));

router.post(
  '/zones',
  surveyAuth,
  limitWrite,
  requireSurveyPermission('zones:write'),
  validate([
    body('name').isString().trim().isLength({ min: 2, max: 120 }).withMessage('name must be 2 to 120 characters'),
    body('parent_id').optional({ values: 'null' }).isUUID().withMessage('Invalid parent_id'),
  ]),
  wrap(async (req, res) => ResponseUtil.created(res, await lifecycle.createZone(req.body, actorOf(req))))
);

router.patch(
  '/zones/:id',
  surveyAuth,
  limitWrite,
  requireSurveyPermission('zones:write'),
  validate([param('id').isUUID().withMessage('Invalid id'), body('name').isString().trim().isLength({ min: 2, max: 120 }).withMessage('name must be 2 to 120 characters')]),
  wrap(async (req, res) => ResponseUtil.success(res, await lifecycle.renameZone(req.params.id, req.body.name, actorOf(req))))
);

// --- Contrôle qualité (phase 3) -------------------------------------------------------------------
// Administrateur : tout ; superviseur : uniquement les enquêteurs rattachés à lui. Jamais d'identité ni de contact du répondant. Les revues sont en ajout seul.
const canReview = (req: SurveyRequest) => permissionsOf(req.surveyUser!.role).some((p) => p === 'reviews:all' || p === 'reviews:team');
router.get(
  '/reviews/queue',
  surveyAuth,
  limitRead,
  validate([
    query('state').optional().isIn(['to_review', 'reviewed', 'all']),
    query('campaign_id').optional().isUUID().withMessage('Invalid campaign_id'),
    query('flagged').optional().isIn(['0', '1']),
    query('limit').optional().isInt({ min: 1, max: 50 }),
    query('offset').optional().isInt({ min: 0 }),
  ]),
  wrap(async (req, res) => {
    if (!canReview(req)) return ResponseUtil.forbidden(res, 'Insufficient permissions');
    const q = req.query as Record<string, string | undefined>;
    return ResponseUtil.success(res, await review.reviewQueue(req.surveyUser!, {
      state: (q.state as review.QueueState) || 'to_review', campaignId: q.campaign_id, flaggedOnly: q.flagged === '1',
      limit: parseInt(q.limit || '20', 10), offset: parseInt(q.offset || '0', 10),
    }));
  })
);

router.get(
  '/reviews/quality',
  surveyAuth,
  limitRead,
  validate([query('campaign_id').optional().isUUID().withMessage('Invalid campaign_id')]),
  wrap(async (req, res) => {
    if (!canReview(req)) return ResponseUtil.forbidden(res, 'Insufficient permissions');
    return ResponseUtil.success(res, await review.qualitySummary(req.surveyUser!, req.query.campaign_id ? String(req.query.campaign_id) : undefined));
  })
);

router.get(
  '/reviews/responses/:id',
  surveyAuth,
  limitRead,
  validate([param('id').isUUID().withMessage('Invalid id')]),
  wrap(async (req, res) => {
    if (!canReview(req)) return ResponseUtil.forbidden(res, 'Insufficient permissions');
    return ResponseUtil.success(res, await review.reviewDetail(req.surveyUser!, req.params.id));
  })
);

router.post(
  '/reviews/responses/:id',
  surveyAuth,
  limitWrite,
  validate([
    param('id').isUUID().withMessage('Invalid id'),
    body('decision').isIn(['valid', 'flagged', 'rejected']).withMessage('decision must be valid, flagged or rejected'),
    body('reason_code').optional({ values: 'null' }).isString().isLength({ max: 40 }),
  ]),
  wrap(async (req, res) => {
    if (!canReview(req)) return ResponseUtil.forbidden(res, 'Insufficient permissions');
    return ResponseUtil.created(res, await review.submitReview(req.surveyUser!, req.params.id, req.body.decision, req.body.reason_code, actorOf(req)));
  })
);

// --- Résultats (phase 4) --------------------------------------------------------------------------
// Administrateur : toutes les campagnes ; superviseur : son équipe seulement. Requêtes sous le rôle SQL de lecture seule ; effectifs inférieurs à 5 masqués ; jamais d'identité ni de contact.
const canReport = (req: SurveyRequest) => permissionsOf(req.surveyUser!.role).some((p) => p === 'reports:all' || p === 'reports:team');
const basisOf = (v: unknown): Basis => (BASES as readonly string[]).includes(String(v)) ? (v as Basis) : 'retained';
const basisCheck = query('basis').optional().isIn(['retained', 'valid', 'all']);
const zoneCheck = query('zone_id').optional().isUUID().withMessage('Invalid zone_id');
const questionIdCheck = (name: string) => query(name).isString().matches(/^[A-Za-z0-9_.-]{1,80}$/).withMessage(`Invalid ${name}`);

router.get(
  '/reporting/overview',
  surveyAuth,
  limitRead,
  wrap(async (req, res) => {
    if (!canReport(req)) return ResponseUtil.forbidden(res, 'Insufficient permissions');
    return ResponseUtil.success(res, await reporting.overview(req.surveyUser!));
  })
);

router.get(
  '/campaigns/:id/results',
  surveyAuth,
  limitRead,
  validate([param('id').isUUID().withMessage('Invalid id'), basisCheck, zoneCheck]),
  wrap(async (req, res) => {
    if (!canReport(req)) return ResponseUtil.forbidden(res, 'Insufficient permissions');
    return ResponseUtil.success(res, await reporting.campaignResults(req.surveyUser!, req.params.id, { basis: basisOf(req.query.basis), zoneId: req.query.zone_id ? String(req.query.zone_id) : undefined }));
  })
);

router.get(
  '/campaigns/:id/crosstab',
  surveyAuth,
  limitRead,
  validate([param('id').isUUID().withMessage('Invalid id'), questionIdCheck('row'), questionIdCheck('col'), basisCheck, zoneCheck]),
  wrap(async (req, res) => {
    if (!canReport(req)) return ResponseUtil.forbidden(res, 'Insufficient permissions');
    return ResponseUtil.success(res, await reporting.campaignCrosstab(req.surveyUser!, req.params.id, String(req.query.row), String(req.query.col),
      { basis: basisOf(req.query.basis), zoneId: req.query.zone_id ? String(req.query.zone_id) : undefined }));
  })
);

// Export CSV pseudonymisé (administrateur) : audité AVANT livraison ; borné à 50 000 entretiens.
router.get(
  '/campaigns/:id/export',
  surveyAuth,
  limitRead,
  requireSurveyPermission('reports:export'),
  validate([param('id').isUUID().withMessage('Invalid id'), basisCheck, query('file').optional().isIn(['data', 'codebook']), query('sep').optional().isIn(['semicolon', 'comma'])]),
  wrap(async (req, res) => {
    const out = await reporting.exportCampaign(req.surveyUser!, req.params.id,
      { basis: basisOf(req.query.basis), file: req.query.file === 'codebook' ? 'codebook' : 'data', separator: req.query.sep === 'comma' ? ',' : ';' }, actorOf(req));
    res.status(200).set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${out.filename}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Export-Sha256': out.sha256,
      'X-Export-Rows': String(out.rows),
    }).send(out.body);
  })
);

// --- Éditeur de questionnaires (phase 6, administrateur) --------------------------------------------------
// Brouillon → publié (immuable, confirmation juridique enregistrée) → retiré. Déclarées APRÈS /questionnaires/published et /questionnaires/active.
const qWrite = requireSurveyPermission('questionnaires:write');
const qId = param('id').isUUID().withMessage('Invalid id');
router.get('/questionnaires', surveyAuth, limitRead, qWrite, wrap(async (_req, res) => ResponseUtil.success(res, await questionnaires.list())));

router.post(
  '/questionnaires',
  surveyAuth,
  limitWrite,
  qWrite,
  validate([
    body('title').isString().trim().isLength({ min: 3, max: 160 }).withMessage('Title is required'),
    body('language').optional().isIn(['fr', 'wo', 'en', 'pt', 'ar']),
    body('copy_from').optional({ values: 'null' }).isUUID().withMessage('Invalid copy_from'),
    body('as').optional().isIn(['new_version', 'new_family']),
  ]),
  wrap(async (req, res) => ResponseUtil.created(res, await questionnaires.create({ title: req.body.title, language: req.body.language, copy_from: req.body.copy_from || undefined, as: req.body.as }, actorOf(req))))
);

router.put(
  '/questionnaires/:id',
  surveyAuth,
  limitWrite,
  qWrite,
  validate([qId, body('definition').isObject().withMessage('definition is required')]),
  wrap(async (req, res) => ResponseUtil.success(res, await questionnaires.save(req.params.id, req.body.definition, actorOf(req))))
);

router.post(
  '/questionnaires/:id/publish',
  surveyAuth,
  limitWrite,
  qWrite,
  validate([qId, body('consent_validated').isBoolean({ strict: true }).withMessage('consent_validated must be a boolean')]),
  wrap(async (req, res) => {
    const r = await questionnaires.publish(req.params.id, req.body.consent_validated, actorOf(req));
    return ResponseUtil.success(res, r);
  })
);

router.post('/questionnaires/:id/retire', surveyAuth, limitWrite, qWrite, validate([qId]), wrap(async (req, res) => ResponseUtil.success(res, await questionnaires.retire(req.params.id, actorOf(req)))));

// --- Questionnaire ----------------------------------------------------------------------------
// Le schéma versionné (questions, options, conditions, consentement) vient de la base : aucune question n'est codée en dur.
router.get('/questionnaires/active', surveyAuth, limitRead, requireSurveyPermission('questionnaires:read'), collectionGate, validate([query('campaign_id').optional().isUUID().withMessage('Invalid campaign_id')]), wrap(async (req, res) => {
  const q = await responses.getActiveQuestionnaire(req.surveyUser!, req.query.campaign_id ? String(req.query.campaign_id) : undefined);
  if (!q) return ResponseUtil.notFound(res, 'No active questionnaire');
  return ResponseUtil.success(res, q);
}));

// Après /questionnaires/active (sinon « active » serait lu comme un identifiant).
router.get('/questionnaires/:id', surveyAuth, limitRead, qWrite, validate([qId]), wrap(async (req, res) => ResponseUtil.success(res, await questionnaires.get(req.params.id))));

// --- Réponses ---------------------------------------------------------------------------------
// Un entretien n'est enregistré que COMPLET : consentement explicite (true) ET réponses valides contre la version exacte du questionnaire
// (questions obligatoires, affichage conditionnel). Aucun enregistrement « consentement seul ». L'enquêteur est TOUJOURS celui du jeton.
router.post(
  '/responses',
  surveyAuth,
  limitWrite,
  requireSurveyPermission('responses:create'),
  collectionGate,
  validate([
    body('client_uuid').exists().isUUID().withMessage('client_uuid is required and must be a UUID'),
    body('erasure_reference').isString().matches(/^v[1-9]\d{0,3}-[0-9a-fA-F]{4}(?:-[0-9a-fA-F]{4}){7}$/).withMessage('Invalid erasure_reference'),
    body('consent_given').isBoolean({ strict: true }).withMessage('consent_given must be a boolean'),
    body('consent_text_version').isString().trim().isLength({ min: 1, max: 40 }).withMessage('consent_text_version is required'),
    body('questionnaire_id').isUUID().withMessage('questionnaire_id is required'),
    body('campaign_id').optional({ values: 'null' }).isUUID().withMessage('Invalid campaign_id'),
    body('questionnaire_version').optional({ values: 'null' }).isInt({ min: 1 }),
    body('language').optional({ values: 'null' }).isString().isLength({ max: 8 }),
    body('started_at').optional({ values: 'null' }).isISO8601().withMessage('Invalid started_at'),
    body('answers').isObject().withMessage('answers is required'),
    body('respondent').optional().isObject().withMessage('respondent must be an object'),
    body('contact').optional({ values: 'null' }).isString().isLength({ max: 500 }),
  ]),
  wrap(async (req, res) => {
    const client_uuid = req.body.client_uuid;
    const { response, created } = await responses.submitInterview(req.surveyUser!, {
      client_uuid,
      erasure_reference: req.body.erasure_reference,
      questionnaire_id: req.body.questionnaire_id,
      campaign_id: req.body.campaign_id ?? undefined,
      questionnaire_version: req.body.questionnaire_version ?? undefined,
      consent_given: req.body.consent_given,
      consent_text_version: req.body.consent_text_version,
      language: req.body.language,
      started_at: req.body.started_at,
      respondent: req.body.respondent || {},
      answers: req.body.answers,
      contact: req.body.contact,
    });
    return created ? ResponseUtil.created(res, response) : ResponseUtil.success(res, response);
  })
);

router.get(
  '/responses',
  surveyAuth,
  limitRead,
  validate([query('limit').optional().isInt({ min: 1, max: 100 }), query('offset').optional().isInt({ min: 0 })]),
  wrap(async (req, res) => {
    const u = req.surveyUser!;
    if (!permissionsOf(u.role).some((p) => p.startsWith('responses:read'))) return ResponseUtil.forbidden(res, 'Insufficient permissions');
    const limit = parseInt(String(req.query.limit || '50'), 10);
    const offset = parseInt(String(req.query.offset || '0'), 10);
    const r = await responses.listResponses(u, limit, offset);
    // `data` reste la liste (compatibilité) ; les totaux EXACTS (jamais déduits de la liste tronquée) sont dans `meta`.
    return ResponseUtil.success(res, r.items, undefined, { total: r.total, today: r.today });
  })
);

// --- Conformité (phase 7, administrateur) ----------------------------------------------------------------
// Conservation : 24 mois après la clôture d'une campagne (purge automatique, voir retention.service). Registre des demandes d'effacement : SUIVI seulement,
// l'effacement lui-même reste une procédure d'exploitation (jamais exécuté par le service web).
const compliance = requireSurveyPermission('compliance:manage');
router.get('/compliance/retention', surveyAuth, limitRead, compliance, wrap(async (_req, res) => ResponseUtil.success(res, await retention.overview())));
router.get('/erasure-requests', surveyAuth, limitRead, compliance, validate([query('status').optional().isIn(['open', 'all'])]),
  wrap(async (req, res) => ResponseUtil.success(res, await erasureRequests.list(req.query.status as string | undefined))));
router.post(
  '/erasure-requests',
  surveyAuth,
  limitWrite,
  compliance,
  validate([
    body('channel').isIn([...erasureRequests.CHANNELS]).withMessage('Invalid channel'),
    body('received_on').optional({ values: 'null' }).isISO8601({ strict: true, strictSeparator: true }).withMessage('Invalid received_on'),
    body('note').optional({ values: 'null' }).isString().isLength({ max: 400 }).withMessage('Note too long'),
  ]),
  wrap(async (req, res) => ResponseUtil.created(res, await erasureRequests.create({ channel: req.body.channel, received_on: req.body.received_on || undefined, note: req.body.note || undefined }, actorOf(req))))
);
router.patch(
  '/erasure-requests/:id',
  surveyAuth,
  limitWrite,
  compliance,
  validate([
    param('id').isUUID().withMessage('Invalid id'),
    body('status').optional().isIn([...erasureRequests.STATUSES]).withMessage('Invalid status'),
    body('operation_id').optional({ values: 'null' }).isUUID().withMessage('Invalid operation_id'),
    body('note').optional({ values: 'null' }).isString().isLength({ max: 400 }).withMessage('Note too long'),
  ]),
  wrap(async (req, res) => ResponseUtil.success(res, await erasureRequests.update(req.params.id, { status: req.body.status, operation_id: req.body.operation_id, note: req.body.note }, actorOf(req))))
);

export default router;
