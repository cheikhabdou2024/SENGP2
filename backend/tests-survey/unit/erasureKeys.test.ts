import { ErasureKeyError, erasureHmac, hmacOfReference, loadErasureKeyring, newErasureReference, parseErasureReference } from '../../src/survey/erasureKeys';

const K1 = 'erasure-key-version-one-0123456789abcdef';
const K2 = 'erasure-key-version-two-0123456789abcdef';
const env = (o: Record<string, string>) => ({ SURVEY_JWT_SECRET: 'jwt-secret-0123456789abcdef-0123456789', ...o }) as NodeJS.ProcessEnv;

describe('trousseau de clés d\'effacement', () => {
  it('absent : null ; trop court ou égal au secret des jetons : refusé', () => {
    expect(loadErasureKeyring(env({}))).toBeNull();
    expect(() => loadErasureKeyring(env({ SURVEY_ERASURE_HMAC_KEY: 'short' }))).toThrow(ErasureKeyError);
    expect(() => loadErasureKeyring(env({ SURVEY_ERASURE_HMAC_KEY: 'jwt-secret-0123456789abcdef-0123456789' }))).toThrow(/independent/);
  });

  it('version : entier 1 à 9999 (1 par défaut) ; clés retirées : versions inférieures, toutes différentes', () => {
    expect(loadErasureKeyring(env({ SURVEY_ERASURE_HMAC_KEY: K1 }))!.currentVersion).toBe(1);
    for (const bad of ['0', '10000', 'x', '1.5', '-1']) expect(() => loadErasureKeyring(env({ SURVEY_ERASURE_HMAC_KEY: K1, SURVEY_ERASURE_HMAC_KEY_VERSION: bad }))).toThrow();
    const ring = loadErasureKeyring(env({ SURVEY_ERASURE_HMAC_KEY: K2, SURVEY_ERASURE_HMAC_KEY_VERSION: '2', SURVEY_ERASURE_HMAC_KEYS_RETIRED: JSON.stringify({ 1: K1 }) }))!;
    expect([...ring.keys.keys()].sort()).toEqual([1, 2]);
    const base = { SURVEY_ERASURE_HMAC_KEY: K2, SURVEY_ERASURE_HMAC_KEY_VERSION: '2' };
    expect(() => loadErasureKeyring(env({ ...base, SURVEY_ERASURE_HMAC_KEYS_RETIRED: JSON.stringify({ 2: K1 }) }))).toThrow(/lower/);
    expect(() => loadErasureKeyring(env({ ...base, SURVEY_ERASURE_HMAC_KEYS_RETIRED: JSON.stringify({ 1: K2 }) }))).toThrow(/different/);
    expect(() => loadErasureKeyring(env({ ...base, SURVEY_ERASURE_HMAC_KEYS_RETIRED: '{bad' }))).toThrow(/JSON/);
    expect(() => loadErasureKeyring(env({ ...base, SURVEY_ERASURE_HMAC_KEYS_RETIRED: JSON.stringify({ 1: 'short' }) }))).toThrow();
  });
});

describe('référence d\'effacement versionnée', () => {
  it('128 bits aléatoires, préfixe de version, saisie tolérante', () => {
    const r = newErasureReference(3);
    expect(r).toMatch(/^v3-([0-9a-f]{4}-){7}[0-9a-f]{4}$/);
    expect(newErasureReference(3)).not.toBe(r);
    const p = parseErasureReference(r)!;
    expect(p.version).toBe(3);
    expect(p.body).toMatch(/^[0-9a-f]{32}$/);
    expect(parseErasureReference(`  ${r.toUpperCase().replace(/-/g, ' ')} `)).toEqual(p);
    expect(parseErasureReference(r.replace(/-/g, ''))).toEqual(p);
    for (const bad of ['', 'abcd', r.slice(3), 'v0-' + r.slice(3), r + '0', 'v1-zzzz-' + r.slice(8)]) expect(parseErasureReference(bad)).toBeNull();
  });

  it('le HMAC dépend de la version et de la clé, et PAS du secret des jetons', () => {
    const ring = loadErasureKeyring(env({ SURVEY_ERASURE_HMAC_KEY: K2, SURVEY_ERASURE_HMAC_KEY_VERSION: '2', SURVEY_ERASURE_HMAC_KEYS_RETIRED: JSON.stringify({ 1: K1 }) }))!;
    const body = 'a'.repeat(32);
    const h1 = erasureHmac(ring, 1, body);
    const h2 = erasureHmac(ring, 2, body);
    expect(h1).toHaveLength(32);
    expect(h1.equals(h2)).toBe(false);
    // Rotation du secret des jetons : aucun effet (il n'est pas une entrée du calcul).
    const rotated = loadErasureKeyring({ ...env({}), SURVEY_JWT_SECRET: 'another-jwt-secret-0123456789abcdef-xyz', SURVEY_ERASURE_HMAC_KEY: K2, SURVEY_ERASURE_HMAC_KEY_VERSION: '2', SURVEY_ERASURE_HMAC_KEYS_RETIRED: JSON.stringify({ 1: K1 }) })!;
    expect(erasureHmac(rotated, 1, body).equals(h1)).toBe(true);
    expect(erasureHmac(rotated, 2, body).equals(h2)).toBe(true);
  });

  it('rotation de la clé d\'effacement : une référence émise en version 1 reste résoluble tant que la clé 1 est conservée ; sans elle, échec explicite', () => {
    const v1 = loadErasureKeyring(env({ SURVEY_ERASURE_HMAC_KEY: K1 }))!;
    const ref = newErasureReference(1);
    const issued = hmacOfReference(v1, ref);
    const v2 = loadErasureKeyring(env({ SURVEY_ERASURE_HMAC_KEY: K2, SURVEY_ERASURE_HMAC_KEY_VERSION: '2', SURVEY_ERASURE_HMAC_KEYS_RETIRED: JSON.stringify({ 1: K1 }) }))!;
    expect(hmacOfReference(v2, ref).hmac.equals(issued.hmac)).toBe(true);
    expect(hmacOfReference(v2, ref).version).toBe(1);
    const lost = loadErasureKeyring(env({ SURVEY_ERASURE_HMAC_KEY: K2, SURVEY_ERASURE_HMAC_KEY_VERSION: '2' }))!;
    expect(() => hmacOfReference(lost, ref)).toThrow(/no erasure key for version 1/);
    expect(() => hmacOfReference(v2, 'not-a-reference')).toThrow(/format/);
  });
});
