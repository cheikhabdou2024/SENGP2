/**
 * Commande : npm run survey:reset-2fa -- <e-mail>   (dernier recours : administrateur ayant perdu son téléphone ET ses codes de secours)
 *
 * Désactive le second facteur du compte (il devra le réactiver à la prochaine connexion s'il est administrateur), annule ses codes de secours et coupe ses sessions.
 * Utilise le compte maître (SURVEY_MASTER_DATABASE_URL, jamais affiché) sous le rôle propriétaire ; l'opération est inscrite au journal d'audit.
 * Préférer la route d'un AUTRE administrateur (POST /accounts/:id/reset-2fa) quand elle est possible.
 */
import dotenv from 'dotenv';
import { Client } from 'pg';
import { buildClientConfig, tlsOptionsFromEnv } from '../db';
import { ROLE_OWNER } from '../config';

dotenv.config();

(async () => {
  const url = process.env.SURVEY_MASTER_DATABASE_URL;
  const email = (process.argv[2] || '').trim().toLowerCase();
  if (!url || !email) {
    console.error('Usage: SURVEY_MASTER_DATABASE_URL=… npm run survey:reset-2fa -- <e-mail>');
    process.exit(1);
  }
  const c = new Client(buildClientConfig(url, tlsOptionsFromEnv()));
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL ROLE ${ROLE_OWNER}`);
    const a = (await c.query(`SELECT id, role FROM survey.accounts WHERE lower(email) = $1`, [email])).rows[0];
    if (!a) throw new Error('no such account');
    await c.query(`UPDATE survey.account_totp SET confirmed_at = NULL, last_step = NULL, failed_attempts = 0, locked_until = NULL WHERE account_id = $1`, [a.id]);
    await c.query(`UPDATE survey.account_recovery_codes SET used_at = NOW() WHERE account_id = $1 AND used_at IS NULL`, [a.id]);
    await c.query(`UPDATE survey.accounts SET token_version = token_version + 1, updated_at = NOW() WHERE id = $1`, [a.id]);
    await c.query(
      `INSERT INTO survey.audit_log (actor_id, actor_role, action, target_type, target_id, metadata) VALUES (NULL, 'operator', 'account.2fa_reset_cli', 'account', $1, '{}')`, [a.id]);
    await c.query('COMMIT');
    console.log('Second factor reset. The account must enroll again at the next sign-in.');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    await c.end();
  }
})().catch((e) => {
  console.error(`Reset failed: ${e.message}`);
  process.exit(1);
});
