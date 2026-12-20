import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { PoolClient } from 'pg';
import { getSurveyPool } from './db';
import { SurveyError } from './errors';
import { allowedOrigin } from './cors';
import { sendMail } from './mailer';
import { checkPasswordPolicy } from './accounts.service';

/**
 * Invitations (72 h) et réinitialisation de mot de passe (1 h) par lien à usage unique (phase 5).
 * Le jeton (32 octets aléatoires) n'existe que dans le lien ; la base ne conserve que son empreinte SHA-256. Un nouveau jeton annule les précédents du même type.
 * Le lien place le jeton dans le FRAGMENT (#t=…) : il n'est ni envoyé au serveur web, ni transmis dans l'en-tête Referer, ni journalisé.
 */
export const INVITE_TTL_HOURS = 72;
export const RESET_TTL_MINUTES = 60;
export const RESET_COOLDOWN_SECONDS = 60;
export type TokenPurpose = 'invite' | 'reset';

const hash = (raw: string) => crypto.createHash('sha256').update(raw, 'utf8').digest();
const rounds = () => Number(process.env.BCRYPT_ROUNDS || '12');
export const appUrl = (env: NodeJS.ProcessEnv = process.env) => (env.SURVEY_APP_URL || allowedOrigin(env)).replace(/\/$/, '');

async function issue(client: Pick<PoolClient, 'query'>, accountId: string, purpose: TokenPurpose, ttlMs: number, createdBy: string | null): Promise<string> {
  const raw = crypto.randomBytes(32).toString('base64url');
  await client.query(`UPDATE survey.account_tokens SET used_at = NOW() WHERE account_id = $1 AND purpose = $2 AND used_at IS NULL`, [accountId, purpose]);
  await client.query(
    `INSERT INTO survey.account_tokens (account_id, purpose, token_hash, expires_at, created_by) VALUES ($1, $2, $3, NOW() + ($4 || ' milliseconds')::interval, $5)`,
    [accountId, purpose, hash(raw), String(ttlMs), createdBy]);
  return raw;
}

/** Consomme le jeton (atomique, usage unique) et renvoie le compte ; erreur générique si inconnu, expiré ou déjà utilisé. */
async function consume(client: Pick<PoolClient, 'query'>, raw: string, purpose: TokenPurpose): Promise<string> {
  if (typeof raw !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(raw)) throw new SurveyError(400, 'This link is invalid or has expired', 'LINK_INVALID');
  const r = await client.query(
    `UPDATE survey.account_tokens SET used_at = NOW() WHERE token_hash = $1 AND purpose = $2 AND used_at IS NULL AND expires_at > NOW() RETURNING account_id`, [hash(raw), purpose]);
  if (!r.rowCount) throw new SurveyError(400, 'This link is invalid or has expired', 'LINK_INVALID');
  return r.rows[0].account_id;
}

/** Envoie (ou renvoie) l'invitation d'un compte. Renvoie le résultat d'envoi ; le lien lui-même n'est JAMAIS renvoyé à l'appelant. */
export async function inviteAccount(accountId: string, createdBy: string | null) {
  const pool = getSurveyPool();
  const a = (await pool.query(`SELECT id, email, full_name, status FROM survey.accounts WHERE id = $1`, [accountId])).rows[0];
  if (!a) throw new SurveyError(404, 'Account not found');
  if (a.status !== 'active') throw new SurveyError(409, 'Only an active account can be invited', 'ACCOUNT_NOT_ACTIVE');
  const raw = await issue(pool, a.id, 'invite', INVITE_TTL_HOURS * 3600e3, createdBy);
  const mail = await sendMail({
    to: a.email, subject: 'Votre accès à SEN GP Enquête',
    text: `Bonjour ${a.full_name},\n\nUn compte SEN GP Enquête a été créé pour vous. Pour l'activer et choisir votre mot de passe, ouvrez ce lien (valable ${INVITE_TTL_HOURS} heures, à usage unique) :\n\n${appUrl()}/activer.html#t=${raw}\n\nSi vous n'attendiez pas ce message, ignorez-le : rien ne se passera.\n\nSEN GP`,
  });
  return { sent: mail.sent, expires_in_hours: INVITE_TTL_HOURS };
}

/** Active le compte : l'utilisateur choisit son mot de passe. La politique de mot de passe est contrôlée AVANT de consommer le jeton. */
export async function acceptInvitation(raw: string, password: string) {
  checkPasswordPolicy(password);
  const hashPw = await bcrypt.hash(password, rounds());
  const client = await getSurveyPool().connect();
  try {
    await client.query('BEGIN');
    const id = await consume(client, raw, 'invite');
    const u = await client.query(
      `UPDATE survey.accounts SET password_hash = $2, must_change_password = FALSE, token_version = token_version + 1, updated_at = NOW()
        WHERE id = $1 AND status = 'active' RETURNING id, role, token_version`, [id, hashPw]);
    if (!u.rowCount) throw new SurveyError(400, 'This link is invalid or has expired', 'LINK_INVALID');
    await client.query('COMMIT');
    return u.rows[0] as { id: string; role: 'survey_admin' | 'supervisor' | 'investigator'; token_version: number };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally { client.release(); }
}

/**
 * Mot de passe oublié : la réponse est TOUJOURS la même (compte connu ou non, actif ou non) : aucune énumération.
 * Un seul message par minute et par compte ; l'envoi ne retarde pas la réponse.
 */
export async function requestPasswordReset(emailInput: string): Promise<void> {
  const email = String(emailInput).trim().toLowerCase();
  const pool = getSurveyPool();
  const a = (await pool.query(`SELECT id, full_name, status FROM survey.accounts WHERE lower(email) = $1`, [email])).rows[0];
  if (!a || a.status !== 'active') return;
  const recent = await pool.query(
    `SELECT 1 FROM survey.account_tokens WHERE account_id = $1 AND purpose = 'reset' AND created_at > NOW() - ($2 || ' seconds')::interval`, [a.id, String(RESET_COOLDOWN_SECONDS)]);
  if (recent.rowCount) return;
  const raw = await issue(pool, a.id, 'reset', RESET_TTL_MINUTES * 60e3, null);
  void sendMail({
    to: email, subject: 'Réinitialisation de votre mot de passe SEN GP Enquête',
    text: `Bonjour ${a.full_name},\n\nUne réinitialisation de votre mot de passe a été demandée. Pour choisir un nouveau mot de passe, ouvrez ce lien (valable ${RESET_TTL_MINUTES} minutes, à usage unique) :\n\n${appUrl()}/activer.html?m=reset#t=${raw}\n\nSi vous n'êtes pas à l'origine de cette demande, ignorez ce message : votre mot de passe actuel reste valable.\n\nSEN GP`,
  });
}

/** Choix d'un nouveau mot de passe via le lien reçu. Coupe toutes les sessions existantes. */
export async function resetPasswordWithToken(raw: string, password: string) {
  checkPasswordPolicy(password);
  const hashPw = await bcrypt.hash(password, rounds());
  const client = await getSurveyPool().connect();
  try {
    await client.query('BEGIN');
    const id = await consume(client, raw, 'reset');
    const u = await client.query(
      `UPDATE survey.accounts SET password_hash = $2, must_change_password = FALSE, token_version = token_version + 1, updated_at = NOW()
        WHERE id = $1 AND status = 'active' RETURNING id`, [id, hashPw]);
    if (!u.rowCount) throw new SurveyError(400, 'This link is invalid or has expired', 'LINK_INVALID');
    await client.query('COMMIT');
    return u.rows[0].id as string;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally { client.release(); }
}
