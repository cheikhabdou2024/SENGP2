import { NextFunction, Response, Router } from 'express';
import { body, param, query } from 'express-validator';
import crypto from 'crypto';
import { RateLimitMiddleware } from '../middlewares/rateLimit.middleware';
import { ValidationMiddleware } from '../middlewares/validation.middleware';
import { ResponseUtil } from '../utils/response';
import logger from '../utils/logger';
import { surveyConfig } from './config';
import { getSurveyPool } from './db';
import { SurveyError } from './errors';
import { SurveyRequest, requireSurveyPermission, signSurveyToken, surveyAuth, surveyEnabledGate } from './auth';
import { SURVEY_ROLES, permissionsOf } from './permissions';
import { surveyAudit } from './audit';
import * as accounts from './accounts.service';
import * as responses from './responses.service';
import * as campaigns from './campaigns.service';

const router = Router();
const validate = ValidationMiddleware.validate;

type Handler = (req: SurveyRequest, res: Response) => Promise<unknown>;
/** Convertit les erreurs métier en réponses HTTP ; toute autre erreur reste une 500 sans détail. */
const wrap = (fn: Handler) => async (req: SurveyRequest, res: Response, next: NextFunction) => {
  try {
    await fn(req, res);
  } catch (e) {
    if (e instanceof SurveyError) {
      res.status(e.status).json({
        success: false,
        message: e.message,
        ...(e.code ? { code: e.code } : {}),
        ...(e.details ? { errors: e.details } : {}),
      });
      return;
    }
    logger.error('Survey route error', { path: req.path, message: (e as Error).message });
    next(e);
  }
};

const ip = (req: SurveyRequest) => req.ip || undefined;
const actorOf = (req: SurveyRequest) => ({ id: req.surveyUser!.id, role: req.surveyUser!.role });

// Santé du module : sans authentification et sans base, pour les contrôles de déploiement.
router.get('/health', (_req, res) => {
  const cfg = surveyConfig();
  res.status(cfg.enabled ? 200 : 503).json({ success: cfg.enabled, module: 'survey', enabled: cfg.enabled });
});

// Tout le reste exige que le module soit configuré.
router.use(surveyEnabledGate);

router.get('/ready', wrap(async (_req, res) => {
  await getSurveyPool().query('SELECT 1');
  return res.status(200).json({ success: true, database: 'up' });
}));

// --- Authentification -------------------------------------------------------------------------
router.post(
  '/auth/login',
  RateLimitMiddleware.auth,
  validate([
    body('email').isString().trim().isLength({ min: 3, max: 255 }).withMessage('Invalid email format'),
    body('password').isString().notEmpty().withMessage('Password is required'),
  ]),
  wrap(async (req, res) => {
    try {
      const { account, token_version } = await accounts.authenticate(req.body.email, req.body.password);
      await surveyAudit({ id: account.id, role: account.role }, 'auth.login', { type: 'account', id: account.id }, ip(req));
      return ResponseUtil.success(res, {
        token: signSurveyToken(account, token_version),
        account,
        permissions: permissionsOf(account.role),
      });
    } catch (e) {
      if (e instanceof SurveyError && (e.status === 401 || e.status === 429 || e.status === 403)) {
        // Jamais l'e-mail ni le mot de passe dans le journal : seulement le fait et l'adresse IP.
        await surveyAudit({ id: null, role: null }, 'auth.login_failed', undefined, ip(req), { status: e.status });
      }
      throw e;
    }
  })
);

router.get('/auth/me', surveyAuth, wrap(async (req, res) => {
  const account = await accounts.getAccount(req.surveyUser!.id);
  return ResponseUtil.success(res, { account, permissions: permissionsOf(req.surveyUser!.role) });
}));

router.post(
  '/auth/change-password',
  RateLimitMiddleware.auth,
  surveyAuth,
  validate([
    body('current_password').isString().notEmpty().withMessage('Current password is required'),
    body('new_password').isString().notEmpty().withMessage('New password is required'),
  ]),
  wrap(async (req, res) => {
    const tv = await accounts.changeOwnPassword(req.surveyUser!.id, req.body.current_password, req.body.new_password);
    await surveyAudit(actorOf(req), 'auth.password_changed', { type: 'account', id: req.surveyUser!.id }, ip(req));
    return ResponseUtil.success(res, { token: signSurveyToken({ id: req.surveyUser!.id, role: req.surveyUser!.role }, tv) });
  })
);

// --- Comptes ----------------------------------------------------------------------------------
router.get('/accounts', surveyAuth, wrap(async (req, res) => {
  const u = req.surveyUser!;
  if (u.role === 'investigator') return ResponseUtil.forbidden(res, 'Insufficient permissions');
  return ResponseUtil.success(res, await accounts.listAccounts(u));
}));

router.post(
  '/accounts',
  surveyAuth,
  requireSurveyPermission('accounts:write'),
  validate([
    body('email').isEmail().withMessage('Invalid email format'),
    body('full_name').isString().trim().isLength({ min: 2, max: 160 }).withMessage('Full name is required'),
    body('role').isIn([...SURVEY_ROLES]).withMessage('Invalid role'),
    body('password').isString().notEmpty().withMessage('Password is required'),
    body('supervisor_id').optional({ values: 'null' }).isUUID().withMessage('Invalid supervisor_id'),
    body('phone').optional({ values: 'null' }).isString().isLength({ max: 40 }),
    body('zone').optional({ values: 'null' }).isString().isLength({ max: 120 }),
  ]),
  wrap(async (req, res) => {
    const account = await accounts.createAccount(req.body, req.surveyUser!.id);
    await surveyAudit(actorOf(req), 'account.created', { type: 'account', id: account.id }, ip(req), { role: account.role });
    return ResponseUtil.created(res, account);
  })
);

router.patch(
  '/accounts/:id',
  surveyAuth,
  requireSurveyPermission('accounts:write'),
  validate([
    param('id').isUUID().withMessage('Invalid id'),
    body('role').optional().isIn([...SURVEY_ROLES]).withMessage('Invalid role'),
    body('status').optional().isIn(['active', 'suspended', 'disabled']).withMessage('Invalid status'),
    body('supervisor_id').optional({ values: 'null' }).isUUID().withMessage('Invalid supervisor_id'),
    body('full_name').optional().isString().trim().isLength({ min: 2, max: 160 }),
    body('phone').optional({ values: 'null' }).isString().isLength({ max: 40 }),
    body('zone').optional({ values: 'null' }).isString().isLength({ max: 120 }),
  ]),
  wrap(async (req, res) => {
    const { role, status, supervisor_id, full_name, phone, zone } = req.body;
    const account = await accounts.updateAccount(req.params.id, { role, status, supervisor_id, full_name, phone, zone }, req.surveyUser!.id);
    await surveyAudit(actorOf(req), 'account.updated', { type: 'account', id: account.id }, ip(req), {
      fields: Object.keys({ role, status, supervisor_id, full_name, phone, zone }).filter((k) => (req.body as any)[k] !== undefined),
    });
    return ResponseUtil.success(res, account);
  })
);

router.post(
  '/accounts/:id/reset-password',
  surveyAuth,
  requireSurveyPermission('accounts:write'),
  validate([param('id').isUUID().withMessage('Invalid id'), body('password').isString().notEmpty().withMessage('Password is required')]),
  wrap(async (req, res) => {
    await accounts.resetPassword(req.params.id, req.body.password);
    await surveyAudit(actorOf(req), 'account.password_reset', { type: 'account', id: req.params.id }, ip(req));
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
  requireSurveyPermission('accounts:read'),
  validate([param('id').isUUID().withMessage('Invalid id')]),
  wrap(async (req, res) => ResponseUtil.success(res, await accounts.getInvestigator(req.params.id)))
);

router.post(
  '/investigators',
  surveyAuth,
  requireSurveyPermission('accounts:write'),
  validate([
    body('email').isEmail().withMessage('Invalid email format'),
    body('full_name').isString().trim().isLength({ min: 2, max: 160 }).withMessage('Full name is required'),
    body('password').isString().notEmpty().withMessage('Password is required'),
    body('supervisor_id').optional({ values: 'null' }).isUUID().withMessage('Invalid supervisor_id'),
    body('zone').optional({ values: 'null' }).isString().isLength({ max: 120 }),
    notAllowed('role'),
    notAllowed('status'),
  ]),
  wrap(async (req, res) => {
    const { email, full_name, password, supervisor_id, zone } = req.body;
    const account = await accounts.createInvestigator({ email, full_name, password, supervisor_id, zone }, req.surveyUser!.id);
    await surveyAudit(actorOf(req), 'account.created', { type: 'account', id: account.id }, ip(req), { role: account.role });
    return ResponseUtil.created(res, account);
  })
);

router.patch(
  '/investigators/:id',
  surveyAuth,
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
    await surveyAudit(actorOf(req), 'account.updated', { type: 'account', id: account.id }, ip(req), {
      fields: ['email', 'full_name', 'supervisor_id', 'zone'].filter((k) => (req.body as Record<string, unknown>)[k] !== undefined),
    });
    return ResponseUtil.success(res, account);
  })
);

router.post(
  '/investigators/:id/status',
  surveyAuth,
  requireSurveyPermission('accounts:write'),
  validate([param('id').isUUID().withMessage('Invalid id'), body('status').isIn(['active', 'suspended']).withMessage('status must be active or suspended')]),
  wrap(async (req, res) => {
    const { account, from } = await accounts.setInvestigatorStatus(req.params.id, req.body.status);
    await surveyAudit(actorOf(req), 'account.updated', { type: 'account', id: account.id }, ip(req), { fields: ['status'], from, to: account.status });
    return ResponseUtil.success(res, account);
  })
);

// --- Superviseurs (phase 3.6) ---------------------------------------------------------------------
// Même organisation que les enquêteurs, au-dessus du même service de comptes et restreinte au rôle `supervisor`. Suspendre un
// superviseur ne modifie aucun enquêteur ; la réinitialisation du mot de passe réutilise POST /accounts/:id/reset-password.
router.get(
  '/supervisors',
  surveyAuth,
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
  requireSurveyPermission('accounts:read'),
  validate([param('id').isUUID().withMessage('Invalid id')]),
  wrap(async (req, res) => ResponseUtil.success(res, await accounts.getSupervisor(req.params.id)))
);

router.post(
  '/supervisors',
  surveyAuth,
  requireSurveyPermission('accounts:write'),
  validate([
    body('email').isEmail().withMessage('Invalid email format'),
    body('full_name').isString().trim().isLength({ min: 2, max: 160 }).withMessage('Full name is required'),
    body('password').isString().notEmpty().withMessage('Password is required'),
    body('zone').optional({ values: 'null' }).isString().isLength({ max: 120 }),
    notAllowed('role'),
    notAllowed('status'),
    notAllowed('supervisor_id'),
  ]),
  wrap(async (req, res) => {
    const { email, full_name, password, zone } = req.body;
    const account = await accounts.createSupervisor({ email, full_name, password, zone }, req.surveyUser!.id);
    await surveyAudit(actorOf(req), 'account.created', { type: 'account', id: account.id }, ip(req), { role: account.role });
    return ResponseUtil.created(res, account);
  })
);

router.patch(
  '/supervisors/:id',
  surveyAuth,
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
    await surveyAudit(actorOf(req), 'account.updated', { type: 'account', id: account.id }, ip(req), {
      fields: ['email', 'full_name', 'zone'].filter((k) => (req.body as Record<string, unknown>)[k] !== undefined),
    });
    return ResponseUtil.success(res, account);
  })
);

router.post(
  '/supervisors/:id/status',
  surveyAuth,
  requireSurveyPermission('accounts:write'),
  validate([param('id').isUUID().withMessage('Invalid id'), body('status').isIn(['active', 'suspended']).withMessage('status must be active or suspended')]),
  wrap(async (req, res) => {
    const { account, from } = await accounts.setSupervisorStatus(req.params.id, req.body.status);
    await surveyAudit(actorOf(req), 'account.updated', { type: 'account', id: account.id }, ip(req), { fields: ['status'], from, to: account.status });
    return ResponseUtil.success(res, account);
  })
);

// --- Campagnes ---------------------------------------------------------------------------------
// Réservées à l'administrateur de l'enquête (campaigns:read / campaigns:write). Superviseurs et enquêteurs : 403.
const isoDate = (v: unknown) =>
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
const dateField = (f: string) => body(f).optional({ values: 'null' }).custom(isoDate).withMessage(`${f} must be a date YYYY-MM-DD`);

router.get(
  '/campaigns',
  surveyAuth,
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
  requireSurveyPermission('campaigns:write'),
  wrap(async (_req, res) => ResponseUtil.success(res, await campaigns.listPublishedQuestionnaires()))
);

// Création : TOUJOURS en brouillon, avec questionnaire et version exacts (une transaction). L'activation reste distincte.
router.post(
  '/campaigns',
  surveyAuth,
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
    const r = await campaigns.createCampaign(req.body, { actor: actorOf(req), ip: ip(req), idempotencyKey: rawKey });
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
  requireSurveyPermission('campaigns:read'),
  validate([param('id').isUUID().withMessage('Invalid id')]),
  wrap(async (req, res) => ResponseUtil.success(res, await campaigns.getCampaignDetail(req.params.id)))
);

// Objectif de collecte : brouillon seulement (409 TARGET_LOCKED sinon). `null` retire l'objectif. Audit atomique : ancienne et nouvelle valeur, dans la même transaction.
router.patch(
  '/campaigns/:id/target',
  surveyAuth,
  requireSurveyPermission('campaigns:write'),
  validate([
    param('id').isUUID().withMessage('Invalid id'),
    body('target_interviews')
      .custom((v, { req }) => Object.prototype.hasOwnProperty.call(req.body, 'target_interviews') && (v === null || positiveInt(v)))
      .withMessage('target_interviews must be a positive integer or null'),
  ]),
  wrap(async (req, res) => {
    // L'audit est écrit dans la même transaction que la modification (voir updateTargetInterviews).
    await campaigns.updateTargetInterviews(req.params.id, req.body.target_interviews, actorOf(req), ip(req));
    return ResponseUtil.success(res, await campaigns.getCampaignDetail(req.params.id));
  })
);

router.patch(
  '/campaigns/:id',
  surveyAuth,
  requireSurveyPermission('campaigns:write'),
  validate([
    param('id').isUUID().withMessage('Invalid id'),
    body('name').optional().isString().trim().isLength({ min: 3, max: 160 }),
    body('description').optional({ values: 'null' }).isString().isLength({ max: 300 }),
    body('questionnaire_id').optional({ values: 'null' }).isUUID().withMessage('Invalid questionnaire_id'),
    dateField('starts_on'),
    dateField('ends_on'),
  ]),
  wrap(async (req, res) => {
    const { name, description, starts_on, ends_on, questionnaire_id } = req.body;
    const c = await campaigns.updateCampaign(req.params.id, { name, description, starts_on, ends_on, questionnaire_id });
    await surveyAudit(actorOf(req), 'campaign.updated', { type: 'campaign', id: c.id }, ip(req), {
      fields: ['name', 'description', 'starts_on', 'ends_on', 'questionnaire_id'].filter((k) => (req.body as Record<string, unknown>)[k] !== undefined),
    });
    return ResponseUtil.success(res, c);
  })
);

router.post(
  '/campaigns/:id/status',
  surveyAuth,
  requireSurveyPermission('campaigns:write'),
  validate([param('id').isUUID().withMessage('Invalid id'), body('status').isIn([...campaigns.CAMPAIGN_STATUSES]).withMessage('Invalid status')]),
  wrap(async (req, res) => {
    const { campaign, from } = await campaigns.changeStatus(req.params.id, req.body.status);
    await surveyAudit(actorOf(req), 'campaign.status_changed', { type: 'campaign', id: campaign.id }, ip(req), { from, to: campaign.status });
    return ResponseUtil.success(res, campaign);
  })
);

router.delete(
  '/campaigns/:id',
  surveyAuth,
  requireSurveyPermission('campaigns:write'),
  validate([param('id').isUUID().withMessage('Invalid id')]),
  wrap(async (req, res) => {
    await campaigns.deleteCampaign(req.params.id);
    await surveyAudit(actorOf(req), 'campaign.deleted', { type: 'campaign', id: req.params.id }, ip(req));
    return ResponseUtil.success(res, undefined, 'Campaign deleted');
  })
);

// --- Questionnaire ----------------------------------------------------------------------------
// Le schéma versionné (questions, options, conditions, consentement) vient de la base : l'application
// de l'enquêteur n'a aucune question codée en dur.
router.get('/questionnaires/active', surveyAuth, requireSurveyPermission('questionnaires:read'), wrap(async (_req, res) => {
  const q = await responses.getActiveQuestionnaire();
  if (!q) return ResponseUtil.notFound(res, 'No active questionnaire');
  return ResponseUtil.success(res, q);
}));

// --- Réponses ---------------------------------------------------------------------------------
// Avec `answers` : entretien complet (validé contre la version du questionnaire). Sans `answers` :
// simple enregistrement du consentement (squelette de la phase 1).
router.post(
  '/responses',
  surveyAuth,
  requireSurveyPermission('responses:create'),
  validate([
    body('client_uuid').optional().isUUID().withMessage('Invalid client_uuid'),
    body('consent_given').isBoolean({ strict: true }).withMessage('consent_given must be a boolean'),
    body('consent_text_version').isString().trim().isLength({ min: 1, max: 40 }).withMessage('consent_text_version is required'),
    body('campaign_id').optional({ values: 'null' }).isUUID().withMessage('Invalid campaign_id'),
    body('questionnaire_id').optional({ values: 'null' }).isUUID().withMessage('Invalid questionnaire_id'),
    body('questionnaire_version').optional({ values: 'null' }).isInt({ min: 1 }),
    body('language').optional({ values: 'null' }).isString().isLength({ max: 8 }),
    body('approx_zone').optional({ values: 'null' }).isString().isLength({ max: 120 }),
    body('started_at').optional({ values: 'null' }).isISO8601().withMessage('Invalid started_at'),
    body('answers').optional().isObject().withMessage('answers must be an object'),
    body('respondent').optional().isObject().withMessage('respondent must be an object'),
    body('contact').optional({ values: 'null' }).isString().isLength({ max: 500 }),
  ]),
  wrap(async (req, res) => {
    const client_uuid = req.body.client_uuid || crypto.randomUUID();
    if (req.body.answers !== undefined) {
      if (!req.body.questionnaire_id) throw new SurveyError(400, 'questionnaire_id is required with answers');
      const { response, created } = await responses.submitInterview(req.surveyUser!, {
        client_uuid,
        questionnaire_id: req.body.questionnaire_id,
        questionnaire_version: req.body.questionnaire_version ?? undefined,
        consent_given: req.body.consent_given,
        consent_text_version: req.body.consent_text_version,
        language: req.body.language,
        started_at: req.body.started_at,
        respondent: req.body.respondent || {},
        answers: req.body.answers,
        contact: req.body.contact,
      });
      if (created) await surveyAudit(actorOf(req), 'response.submitted', { type: 'response', id: response.id }, ip(req), { questionnaire_version: response.questionnaire_version });
      return created ? ResponseUtil.created(res, response) : ResponseUtil.success(res, response);
    }
    const { response, created } = await responses.createResponse(req.surveyUser!, { ...req.body, client_uuid });
    if (created) await surveyAudit(actorOf(req), 'response.created', { type: 'response', id: response.id }, ip(req));
    return created ? ResponseUtil.created(res, response) : ResponseUtil.success(res, response);
  })
);

router.get(
  '/responses',
  surveyAuth,
  validate([query('limit').optional().isInt({ min: 1, max: 100 }), query('offset').optional().isInt({ min: 0 })]),
  wrap(async (req, res) => {
    const u = req.surveyUser!;
    if (!permissionsOf(u.role).some((p) => p.startsWith('responses:read'))) return ResponseUtil.forbidden(res, 'Insufficient permissions');
    const limit = parseInt(String(req.query.limit || '50'), 10);
    const offset = parseInt(String(req.query.offset || '0'), 10);
    return ResponseUtil.success(res, await responses.listResponses(u, limit, offset));
  })
);

router.get(
  '/responses/:id',
  surveyAuth,
  validate([param('id').isUUID().withMessage('Invalid id')]),
  wrap(async (req, res) => {
    const u = req.surveyUser!;
    if (!permissionsOf(u.role).some((p) => p.startsWith('responses:read'))) return ResponseUtil.forbidden(res, 'Insufficient permissions');
    return ResponseUtil.success(res, await responses.getResponse(u, req.params.id));
  })
);

export default router;
