import crypto from 'crypto';

/**
 * Clés d'effacement : INDÉPENDANTES de SURVEY_JWT_SECRET (la rotation du secret des jetons n'invalide aucune référence déjà émise).
 *
 *  - SURVEY_ERASURE_HMAC_KEY          clé COURANTE (≥ 32 caractères), conservée dans son propre secret AWS Secrets Manager ;
 *  - SURVEY_ERASURE_HMAC_KEY_VERSION  version de la clé courante (entier 1 à 9999, 1 par défaut ; non secret) ;
 *  - SURVEY_ERASURE_HMAC_KEYS_RETIRED JSON {"1":"<clé>", …} des clés des versions ANTÉRIEURES, à conserver aussi longtemps que des données
 *    ou des sauvegardes contenant des références de ces versions peuvent exister (durée de conservation + rétention des sauvegardes).
 *
 * Chaque référence porte sa version : `v<version>-xxxx-xxxx-xxxx-xxxx-xxxx-xxxx-xxxx-xxxx` (128 bits aléatoires). Seul son HMAC est stocké.
 * Le processus HTTP n'a besoin que de la clé COURANTE (émission) ; la CLI d'effacement lit aussi les clés retirées.
 */
export class ErasureKeyError extends Error {}

export interface ErasureKeyring {
  currentVersion: number;
  keys: ReadonlyMap<number, string>;
}

const MIN_KEY = 32;
const SALT = Buffer.from('sengp-survey/erasure/v1', 'utf8');
const REF_RE = /^v(\d{1,4})-?([0-9a-f]{4}(?:-?[0-9a-f]{4}){7})$/;

export function loadErasureKeyring(env: NodeJS.ProcessEnv = process.env): ErasureKeyring | null {
  const current = env.SURVEY_ERASURE_HMAC_KEY;
  if (!current) return null;
  if (current.length < MIN_KEY) throw new ErasureKeyError('SURVEY_ERASURE_HMAC_KEY must be at least 32 characters');
  if (current === env.SURVEY_JWT_SECRET || current === env.JWT_SECRET) throw new ErasureKeyError('SURVEY_ERASURE_HMAC_KEY must be independent of the token secrets');
  const rawVersion = env.SURVEY_ERASURE_HMAC_KEY_VERSION ?? '1';
  if (!/^[1-9]\d{0,3}$/.test(rawVersion)) throw new ErasureKeyError('SURVEY_ERASURE_HMAC_KEY_VERSION must be an integer from 1 to 9999');
  const currentVersion = parseInt(rawVersion, 10);
  const keys = new Map<number, string>([[currentVersion, current]]);
  if (env.SURVEY_ERASURE_HMAC_KEYS_RETIRED) {
    let retired: Record<string, unknown>;
    try {
      retired = JSON.parse(env.SURVEY_ERASURE_HMAC_KEYS_RETIRED);
    } catch {
      throw new ErasureKeyError('SURVEY_ERASURE_HMAC_KEYS_RETIRED must be valid JSON');
    }
    if (!retired || typeof retired !== 'object' || Array.isArray(retired)) throw new ErasureKeyError('SURVEY_ERASURE_HMAC_KEYS_RETIRED must be an object');
    for (const [v, k] of Object.entries(retired)) {
      if (!/^[1-9]\d{0,3}$/.test(v) || typeof k !== 'string' || k.length < MIN_KEY) throw new ErasureKeyError('invalid retired erasure key');
      const n = parseInt(v, 10);
      if (n >= currentVersion) throw new ErasureKeyError('a retired erasure key version must be lower than the current one');
      if ([...keys.values()].includes(k)) throw new ErasureKeyError('erasure keys must all be different');
      keys.set(n, k);
    }
  }
  return { currentVersion, keys };
}

export function requireErasureKeyring(env: NodeJS.ProcessEnv = process.env): ErasureKeyring {
  const k = loadErasureKeyring(env);
  if (!k) throw new ErasureKeyError('SURVEY_ERASURE_HMAC_KEY is not set');
  return k;
}

/** Nouvelle référence d'effacement (128 bits aléatoires) portant la version de la clé courante. */
export function newErasureReference(version: number): string {
  return `v${version}-` + crypto.randomBytes(16).toString('hex').replace(/(.{4})(?=.)/g, '$1-');
}

/** Décompose une saisie tolérante (casse, espaces, tirets) ; null si le format n'est pas valide. */
export function parseErasureReference(input: string): { version: number; body: string } | null {
  const m = REF_RE.exec(String(input).trim().toLowerCase().replace(/[\s_]+/g, '-').replace(/-{2,}/g, '-'));
  if (!m || parseInt(m[1], 10) < 1) return null;
  return { version: parseInt(m[1], 10), body: m[2].replace(/-/g, '') };
}

/** HMAC-SHA-256 de la référence normalisée, avec la sous-clé HKDF de la version donnée. */
export function erasureHmac(keyring: ErasureKeyring, version: number, body: string): Buffer {
  const key = keyring.keys.get(version);
  if (!key) throw new ErasureKeyError(`no erasure key for version ${version}`);
  const sub = Buffer.from(crypto.hkdfSync('sha256', key, SALT, `version:${version}`, 32));
  return crypto.createHmac('sha256', sub).update(`${version}:${body}`, 'utf8').digest();
}

export function hmacOfReference(keyring: ErasureKeyring, reference: string): { hmac: Buffer; version: number } {
  const p = parseErasureReference(reference);
  if (!p) throw new ErasureKeyError('invalid erasure reference format');
  return { hmac: erasureHmac(keyring, p.version, p.body), version: p.version };
}
