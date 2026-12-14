import { Client } from 'pg';
import { ROLE_ERASURE } from './config';
import { erasureRefHmac } from './responses.service';

/**
 * Suppression contrôlée des données d'UN répondant, à partir de sa référence d'effacement. Jamais appelée par le processus HTTP :
 * exécutée par la CLI d'administration, avec un compte de connexion membre de `survey_erasure` (SET ROLE), en UNE transaction.
 *
 *  - supprime la réponse, ses réponses aux questions, l'identité et le contact du répondant (cascade) ;
 *  - AUCUN tombstone : la ligne disparaît, rien ne permet de ré-identifier le répondant ;
 *  - écrit une trace d'audit SANS donnée personnelle (identifiant du registre, jamais d'identifiant de répondant ni d'entretien) ;
 *  - enregistre dans `erasure_log` le HMAC de la référence (rejeu après restauration d'une sauvegarde) ;
 *  - idempotente : une seconde demande identique ne supprime rien et ne duplique pas le registre.
 */
export interface ErasureResult {
  outcome: 'erased' | 'not_found';
  rowsRemoved: number;
  /** HMAC (hex) de la référence : à conserver dans le registre externe de rejeu. */
  requestHmacHex: string;
}

export async function eraseByReference(client: Client, reference: string, secret: string): Promise<ErasureResult> {
  return eraseByHmac(client, erasureRefHmac(reference, secret));
}

/**
 * Rejeu du registre après la restauration d'une sauvegarde : pour chaque HMAC enregistré (jamais la référence elle-même), supprime les données
 * qui auraient reparu. À exécuter AVANT de rouvrir les accès.
 */
export async function replayErasures(client: Client, requestHmacsHex: string[]): Promise<ErasureResult[]> {
  const out: ErasureResult[] = [];
  for (const hex of requestHmacsHex) {
    if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error('invalid registry entry');
    out.push(await eraseByHmac(client, Buffer.from(hex, 'hex')));
  }
  return out;
}

export async function eraseByHmac(client: Client, hmac: Buffer): Promise<ErasureResult> {
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${ROLE_ERASURE}`);
    const found = await client.query('SELECT id FROM survey.responses WHERE erasure_ref_hmac = $1', [hmac]);
    let rowsRemoved = 0;
    let outcome: ErasureResult['outcome'] = 'not_found';
    if (found.rowCount) {
      const id = found.rows[0].id;
      const n = await client.query(
        `SELECT (SELECT COUNT(*) FROM survey.answers WHERE response_id = $1)::int
              + (SELECT COUNT(*) FROM survey.respondent_identity WHERE response_id = $1)::int
              + (SELECT COUNT(*) FROM survey.respondent_contacts WHERE response_id = $1)::int AS n`,
        [id]
      );
      const del = await client.query('DELETE FROM survey.responses WHERE id = $1', [id]);
      rowsRemoved = (del.rowCount || 0) + n.rows[0].n;
      outcome = 'erased';
    }
    const ins = await client.query(
      `INSERT INTO survey.erasure_log (request_hmac, outcome, rows_removed) VALUES ($1, $2, $3)
       ON CONFLICT (request_hmac) DO NOTHING RETURNING id`,
      [hmac, outcome, rowsRemoved]
    );
    const logId = ins.rowCount ? ins.rows[0].id : (await client.query('SELECT id FROM survey.erasure_log WHERE request_hmac = $1', [hmac])).rows[0].id;
    await client.query(
      `INSERT INTO survey.audit_log (actor_id, actor_role, action, target_type, target_id, metadata)
       VALUES (NULL, 'erasure', 'respondent.erased', 'erasure_log', $1, $2)`,
      [String(logId), JSON.stringify({ outcome, rows_removed: rowsRemoved })]
    );
    await client.query('COMMIT');
    return { outcome, rowsRemoved, requestHmacHex: hmac.toString('hex') };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  }
}
