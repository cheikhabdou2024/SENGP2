import crypto from 'crypto';
import { PoolClient } from 'pg';
import { getSurveyPool } from './db';
import { SurveyError } from './errors';
import { surveyConfig } from './config';
import { base32Encode, generateSecret, otpauthUri, verifyTotp } from './totp';

/**
 * Second facteur (phase 5). Le secret TOTP est chiffré (AES-256-GCM) avec une clé dérivée (HKDF) de SURVEY_JWT_SECRET et d'un contexte propre.
 * Anti-force brute : 5 codes faux de suite verrouillent la vérification 15 minutes (compteur en base, indépendant du limiteur de connexion).
 * Un code déjà utilisé (même pas de 30 s) est refusé (rejeu). Codes de secours : 10, à usage unique, seule l'empreinte est conservée.
 */
const MAX_FAILURES = 5;
const LOCK_MINUTES = 15;
const RECOVERY_COUNT = 10;
export const ISSUER = 'SEN GP Enquête';

export const mfaRequiredForAdmins = (env: NodeJS.ProcessEnv = process.env): boolean => (env.SURVEY_REQUIRE_ADMIN_2FA || '').trim().toLowerCase() !== 'off';

function key(): Buffer {
  const secret = surveyConfig().secret;
  if (!secret) throw new Error('Survey is not configured');
  return Buffer.from(crypto.hkdfSync('sha256', secret, Buffer.from('sengp-survey/totp/v1'), 'secret-encryption', 32));
}
export function encryptSecret(secret: Buffer): Buffer {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([c.update(secret), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]);
}
export function decryptSecret(blob: Buffer): Buffer {
  const d = crypto.createDecipheriv('aes-256-gcm', key(), blob.subarray(0, 12));
  d.setAuthTag(blob.subarray(12, 28));
  return Buffer.concat([d.update(blob.subarray(28)), d.final()]);
}

const sha = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest();
const normalizeCode = (c: string) => String(c).replace(/[\s-]/g, '').toLowerCase();

export async function hasConfirmedTotp(accountId: string): Promise<boolean> {
  return !!(await getSurveyPool().query(`SELECT 1 FROM survey.account_totp WHERE account_id = $1 AND confirmed_at IS NOT NULL`, [accountId])).rowCount;
}

export async function status(accountId: string) {
  const r = (await getSurveyPool().query(
    `SELECT confirmed_at, (SELECT count(*)::int FROM survey.account_recovery_codes c WHERE c.account_id = $1 AND c.used_at IS NULL) AS recovery_left
       FROM survey.account_totp WHERE account_id = $1`, [accountId])).rows[0];
  return { enabled: !!r?.confirmed_at, recovery_codes_left: r?.confirmed_at ? r.recovery_left : 0 };
}

/** Début d'activation : (re)crée un secret NON confirmé. Refusé si le second facteur est déjà actif (il faut d'abord le désactiver). */
export async function beginEnrollment(accountId: string, email: string) {
  if (await hasConfirmedTotp(accountId)) throw new SurveyError(409, 'Two-factor authentication is already enabled', 'MFA_ALREADY_ENABLED');
  const secret = generateSecret();
  await getSurveyPool().query(
    `INSERT INTO survey.account_totp (account_id, secret_enc) VALUES ($1, $2)
     ON CONFLICT (account_id) DO UPDATE SET secret_enc = EXCLUDED.secret_enc, confirmed_at = NULL, last_step = NULL, failed_attempts = 0, locked_until = NULL`,
    [accountId, encryptSecret(secret)]);
  return { secret: base32Encode(secret), otpauth_uri: otpauthUri(ISSUER, email, secret) };
}

async function verifyForUpdate(client: PoolClient, accountId: string, code: string, requireConfirmed: boolean): Promise<boolean> {
  const row = (await client.query(
    `SELECT secret_enc, confirmed_at, last_step, locked_until FROM survey.account_totp WHERE account_id = $1 FOR UPDATE`, [accountId])).rows[0];
  if (!row || (requireConfirmed && !row.confirmed_at)) return false;
  if (row.locked_until && new Date(row.locked_until) > new Date()) throw new SurveyError(429, 'Too many wrong codes, try again later', 'MFA_LOCKED');
  const step = verifyTotp(decryptSecret(row.secret_enc), normalizeCode(code), Date.now(), row.last_step === null ? null : Number(row.last_step));
  if (step === null) {
    await client.query(
      `UPDATE survey.account_totp SET
              locked_until = CASE WHEN failed_attempts + 1 >= $2 THEN NOW() + ($3 || ' minutes')::interval ELSE locked_until END,
              failed_attempts = CASE WHEN failed_attempts + 1 >= $2 THEN 0 ELSE failed_attempts + 1 END
        WHERE account_id = $1`, [accountId, MAX_FAILURES, String(LOCK_MINUTES)]);
    return false;
  }
  await client.query(`UPDATE survey.account_totp SET last_step = $2, failed_attempts = 0, locked_until = NULL WHERE account_id = $1`, [accountId, step]);
  return true;
}

async function inTx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await getSurveyPool().connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally { client.release(); }
}

export function newRecoveryCodes(): string[] {
  return Array.from({ length: RECOVERY_COUNT }, () => { const h = crypto.randomBytes(5).toString('hex'); return `${h.slice(0, 5)}-${h.slice(5)}`; });
}

/** Confirme l'activation avec un premier code valide ; renvoie les codes de secours (affichés UNE seule fois). */
export async function confirmEnrollment(accountId: string, code: string): Promise<string[]> {
  const codes = newRecoveryCodes();
  const ok = await inTx(async (c) => {
    // Un échec doit être comptabilisé même si la transaction se termine : verifyForUpdate écrit le compteur, on valide donc la transaction dans tous les cas.
    const row = (await c.query(`SELECT confirmed_at FROM survey.account_totp WHERE account_id = $1`, [accountId])).rows[0];
    if (!row) throw new SurveyError(409, 'Start the activation first', 'MFA_NOT_STARTED');
    if (row.confirmed_at) throw new SurveyError(409, 'Two-factor authentication is already enabled', 'MFA_ALREADY_ENABLED');
    if (!(await verifyForUpdate(c, accountId, code, false))) return false;
    await c.query(`UPDATE survey.account_totp SET confirmed_at = NOW() WHERE account_id = $1`, [accountId]);
    await c.query(`UPDATE survey.account_recovery_codes SET used_at = NOW() WHERE account_id = $1 AND used_at IS NULL`, [accountId]);
    for (const rc of codes) await c.query(`INSERT INTO survey.account_recovery_codes (account_id, code_hash) VALUES ($1, $2)`, [accountId, sha(normalizeCode(rc))]);
    return true;
  });
  if (!ok) throw new SurveyError(400, 'Invalid code', 'MFA_INVALID_CODE');
  return codes;
}

/** Vérifie un code TOTP, ou à défaut un code de secours (usage unique). */
export async function verifyLoginCode(accountId: string, code: string): Promise<boolean> {
  return inTx(async (c) => {
    if (await verifyForUpdate(c, accountId, code, true)) return true;
    const norm = normalizeCode(code);
    if (/^[0-9a-f]{10}$/.test(norm)) {
      const u = await c.query(`UPDATE survey.account_recovery_codes SET used_at = NOW() WHERE account_id = $1 AND code_hash = $2 AND used_at IS NULL`, [accountId, sha(norm)]);
      if (u.rowCount) return true;
    }
    return false;
  });
}

/** Désactivation (par le titulaire, après vérification du code ET du mot de passe, ou par un administrateur pour un autre compte). */
export async function disable(accountId: string): Promise<void> {
  await inTx(async (c) => {
    await c.query(`UPDATE survey.account_totp SET confirmed_at = NULL, secret_enc = $2, last_step = NULL, failed_attempts = 0, locked_until = NULL WHERE account_id = $1`, [accountId, encryptSecret(crypto.randomBytes(20))]);
    await c.query(`UPDATE survey.account_recovery_codes SET used_at = NOW() WHERE account_id = $1 AND used_at IS NULL`, [accountId]);
    await c.query(`UPDATE survey.accounts SET token_version = token_version + 1, updated_at = NOW() WHERE id = $1`, [accountId]);
  });
}
