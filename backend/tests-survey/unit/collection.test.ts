import { ErasureKeyError } from '../../src/survey/erasureKeys';
import { collectionGate, collectionState, publicationPrerequisitesMissing, requireCollectionKeyring, startupCollectionState } from '../../src/survey/collection';
import { SurveyError } from '../../src/survey/http';

const KEY = 'erasure-unit-test-key-0123456789abcdef-1';
const JWT = 'survey-unit-test-jwt-secret-0123456789abcdef';
const env = (o: Record<string, string> = {}) => ({ NODE_ENV: 'production', SURVEY_JWT_SECRET: JWT, ...o }) as NodeJS.ProcessEnv;

describe('état de la collecte', () => {
  it('clé absente : désactivée, sans clé provisoire', () => {
    expect(collectionState(env())).toEqual({ enabled: false, reason: 'erasure_key_absent' });
  });
  it('clé valide : activée avec sa version', () => {
    const s = collectionState(env({ SURVEY_ERASURE_HMAC_KEY: KEY }));
    expect(s.enabled).toBe(true);
    if (s.enabled) expect(s.keyring.currentVersion).toBe(1);
  });
  it.each([
    ['trop courte', { SURVEY_ERASURE_HMAC_KEY: 'short' }],
    ['identique au secret des jetons', { SURVEY_ERASURE_HMAC_KEY: JWT }],
    ['version invalide', { SURVEY_ERASURE_HMAC_KEY: KEY, SURVEY_ERASURE_HMAC_KEY_VERSION: '0' }],
    ['clés retirées illisibles', { SURVEY_ERASURE_HMAC_KEY: KEY, SURVEY_ERASURE_HMAC_KEYS_RETIRED: 'not-json' }],
  ])('clé invalide (%s) : jamais « activée » (fermé par défaut)', (_n, o) => {
    expect(collectionState(env(o))).toEqual({ enabled: false, reason: 'erasure_key_invalid' });
  });
  it('requireCollectionKeyring : 503 COLLECTION_DISABLED sans clé, trousseau avec clé', () => {
    try {
      requireCollectionKeyring(env());
      throw new Error('expected a refusal');
    } catch (e) {
      expect(e).toBeInstanceOf(SurveyError);
      expect((e as SurveyError).status).toBe(503);
      expect((e as SurveyError).code).toBe('COLLECTION_DISABLED');
    }
    expect(requireCollectionKeyring(env({ SURVEY_ERASURE_HMAC_KEY: KEY })).currentVersion).toBe(1);
  });
});

describe('politique de démarrage', () => {
  it('production sans clé : démarrage autorisé, collecte désactivée', () => {
    expect(startupCollectionState(true, env())).toEqual({ enabled: false, reason: 'erasure_key_absent' });
  });
  it('production avec clé valide : collecte activée', () => {
    expect(startupCollectionState(true, env({ SURVEY_ERASURE_HMAC_KEY: KEY })).enabled).toBe(true);
  });
  it.each([
    ['trop courte', { SURVEY_ERASURE_HMAC_KEY: 'short' }],
    ['égale au secret des jetons', { SURVEY_ERASURE_HMAC_KEY: JWT }],
    ['version hors plage', { SURVEY_ERASURE_HMAC_KEY: KEY, SURVEY_ERASURE_HMAC_KEY_VERSION: '10000' }],
    ['clés retirées invalides', { SURVEY_ERASURE_HMAC_KEY: KEY, SURVEY_ERASURE_HMAC_KEYS_RETIRED: '[1]' }],
  ])('production avec clé invalide (%s) : le démarrage échoue', (_n, o) => {
    expect(() => startupCollectionState(true, env(o))).toThrow(ErasureKeyError);
  });
});

describe('garde de route', () => {
  const run = () => {
    const res: any = { statusCode: 0, body: undefined as unknown };
    res.status = (c: number) => { res.statusCode = c; return res; };
    res.json = (b: unknown) => { res.body = b; return res; };
    const next = jest.fn();
    collectionGate({} as any, res, next);
    return { res, next };
  };
  const saved = process.env.SURVEY_ERASURE_HMAC_KEY;
  afterEach(() => { if (saved === undefined) delete process.env.SURVEY_ERASURE_HMAC_KEY; else process.env.SURVEY_ERASURE_HMAC_KEY = saved; });
  it('sans clé : 503 avec code, sans appeler la suite', () => {
    delete process.env.SURVEY_ERASURE_HMAC_KEY;
    const { res, next } = run();
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(503);
    expect(res.body).toMatchObject({ success: false, code: 'COLLECTION_DISABLED' });
  });
  it('avec clé : passe', () => {
    process.env.SURVEY_ERASURE_HMAC_KEY = KEY;
    const { next } = run();
    expect(next).toHaveBeenCalledTimes(1);
  });
});

describe('prérequis de publication', () => {
  const ok = env({ SURVEY_ERASURE_HMAC_KEY: KEY, SURVEY_CONFIRM_PUBLISH_V1: 'legal-consent-validated' });
  it('tous réunis : rien ne manque', () => expect(publicationPrerequisitesMissing(ok, true)).toEqual([]));
  it('sans clé : refus', () => expect(publicationPrerequisitesMissing({ ...ok, SURVEY_ERASURE_HMAC_KEY: undefined }, true).join()).toMatch(/SURVEY_ERASURE_HMAC_KEY/));
  it('clé invalide : refus', () => expect(publicationPrerequisitesMissing({ ...ok, SURVEY_ERASURE_HMAC_KEY: 'short' }, true).join()).toMatch(/SURVEY_ERASURE_HMAC_KEY/));
  it('sans confirmation juridique : refus', () => expect(publicationPrerequisitesMissing({ ...ok, SURVEY_CONFIRM_PUBLISH_V1: undefined }, true).join()).toMatch(/SURVEY_CONFIRM_PUBLISH_V1/));
  it('sans registre désigné : refus', () => expect(publicationPrerequisitesMissing(ok, false).join()).toMatch(/ledger/));
  it('rien : trois prérequis manquants', () => expect(publicationPrerequisitesMissing(env(), false)).toHaveLength(3));
});
