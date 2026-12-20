import router from '../../src/survey/routes';
import { rateKindOf } from '../../src/survey/rateLimit/middleware';

/** Surface de l'API Survey : exactement 69 routes, aucune autre, et un type de limite EXPLICITE sur chaque route authentifiée. */
const EXPECTED = [
  'GET /health', 'GET /ready',
  'POST /auth/login', 'GET /auth/me', 'POST /auth/change-password',
  'GET /accounts', 'POST /accounts/:id/reset-password',
  'GET /investigators', 'GET /investigators/:id', 'POST /investigators', 'PATCH /investigators/:id', 'POST /investigators/:id/status',
  'GET /supervisors', 'GET /supervisors/:id', 'POST /supervisors', 'PATCH /supervisors/:id', 'POST /supervisors/:id/status',
  'GET /campaigns', 'GET /campaigns/:id', 'POST /campaigns', 'PATCH /campaigns/:id/target', 'GET /questionnaires/published',
  'GET /questionnaires/active',
  'POST /responses', 'GET /responses',
  // Phase 1 : cycle de vie, affectations, objectifs, avancement, zones.
  'POST /campaigns/:id/activate', 'POST /campaigns/:id/pause', 'POST /campaigns/:id/resume', 'POST /campaigns/:id/close',
  'GET /campaigns/:id/assignments', 'POST /campaigns/:id/assignments', 'POST /campaigns/:id/assignments/:aid/end', 'PUT /campaigns/:id/quotas',
  'GET /campaigns/:id/progress', 'GET /me/campaigns', 'GET /zones', 'POST /zones', 'PATCH /zones/:id',
  // Phase 3 : contrôle qualité.
  'GET /reviews/queue', 'GET /reviews/quality', 'GET /reviews/responses/:id', 'POST /reviews/responses/:id',
  // Phase 4 : résultats et export.
  'GET /reporting/overview', 'GET /campaigns/:id/results', 'GET /campaigns/:id/crosstab', 'GET /campaigns/:id/export',
  // Phase 5 : second facteur, invitations, réinitialisation, import, notifications.
  'POST /auth/login/2fa', 'POST /auth/invitation/accept', 'POST /auth/forgot-password', 'POST /auth/reset-password',
  'GET /auth/2fa', 'POST /auth/2fa/begin', 'POST /auth/2fa/confirm', 'POST /auth/2fa/disable', 'POST /accounts/:id/reset-2fa',
  'POST /accounts/:id/invite', 'POST /accounts/import', 'GET /notifications', 'POST /notifications/read',
  // Phase 6 : éditeur de questionnaires.
  'GET /questionnaires', 'POST /questionnaires', 'GET /questionnaires/:id', 'PUT /questionnaires/:id', 'POST /questionnaires/:id/publish', 'POST /questionnaires/:id/retire',
  // Phase 7 : conformité (conservation, registre des demandes d'effacement).
  'GET /compliance/retention', 'GET /erasure-requests', 'POST /erasure-requests', 'PATCH /erasure-requests/:id',
];

const REMOVED = [
  'DELETE /campaigns/:id', 'POST /campaigns/:id/status', 'DELETE /zones/:id', 'DELETE /campaigns/:id/assignments/:aid', 'PATCH /campaigns/:id', 'GET /responses/:id', 'POST /accounts', 'PATCH /accounts/:id',
];

interface Layer { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: unknown }> } }
const routes = (router as unknown as { stack: Layer[] }).stack
  .filter((l) => l.route)
  .flatMap((l) => Object.keys(l.route!.methods).map((m) => ({ id: `${m.toUpperCase()} ${l.route!.path}`, method: m.toUpperCase(), handlers: l.route!.stack.map((s) => s.handle) })));

describe('surface de l\'API Survey', () => {
  it('expose exactement les 69 routes prévues', () => {
    expect(routes.map((r) => r.id).sort()).toEqual([...EXPECTED].sort());
    expect(routes).toHaveLength(69);
  });

  it('n\'expose aucune des routes supprimées', () => {
    for (const r of REMOVED) expect(routes.map((x) => x.id)).not.toContain(r);
  });

  it('chaque route authentifiée déclare un limiteur explicite : lecture pour GET, écriture sinon', () => {
    const exempt = new Set(['GET /health', 'GET /ready', 'POST /auth/login', 'POST /auth/login/2fa', 'POST /auth/invitation/accept', 'POST /auth/forgot-password', 'POST /auth/reset-password']);
    for (const r of routes) {
      const kinds = r.handlers.map(rateKindOf).filter(Boolean);
      if (exempt.has(r.id)) {
        expect(kinds).toEqual([]);
        continue;
      }
      expect({ route: r.id, kinds }).toEqual({ route: r.id, kinds: [r.method === 'GET' ? 'read' : 'write'] });
    }
  });

  it('le limiteur est placé APRÈS l\'authentification', () => {
    for (const r of routes) {
      const idx = r.handlers.findIndex((h) => rateKindOf(h));
      if (idx < 0) continue;
      expect(idx).toBeGreaterThanOrEqual(1);
      expect((r.handlers[idx - 1] as { name?: string }).name).toBe('surveyAuth');
    }
  });
});

describe('classification des pannes de base', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { isDbUnavailable } = require('../../src/survey/routes') as typeof import('../../src/survey/routes');
  it('indisponibilité réseau, trop de connexions, arrêt serveur, délai du pool : 503 ; erreur de logique : non', () => {
    for (const e of [{ code: 'ECONNREFUSED' }, { code: 'ETIMEDOUT' }, { code: '53300' }, { code: '57P01' }, { code: '08006' }, { message: 'timeout exceeded when trying to connect' }, { message: 'Connection terminated unexpectedly' }]) {
      expect(isDbUnavailable(e)).toBe(true);
    }
    for (const e of [{ code: '23505' }, { code: '42501' }, { message: 'boom' }, new Error('x'), null, undefined]) expect(isDbUnavailable(e)).toBe(false);
  });
});
