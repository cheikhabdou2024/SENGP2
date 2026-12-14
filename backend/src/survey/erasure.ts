import { Client } from 'pg';
import { ROLE_ERASURE } from './config';
import { ErasureKeyring, hmacOfReference } from './erasureKeys';
import { LedgerEntry } from './erasureLedger';

/**
 * Suppression contrôlée des données d'UN répondant. Jamais appelée par le processus HTTP : exécutée par la CLI d'administration, avec un
 * compte de connexion membre de `survey_erasure` (SET LOCAL ROLE), en UNE transaction.
 *
 *  - supprime la réponse, ses réponses aux questions, l'identité et le contact du répondant (cascade) ;
 *  - AUCUN tombstone : la ligne disparaît, rien ne permet de ré-identifier le répondant ; les compteurs sont recalculés sur les entretiens conservés ;
 *  - écrit une trace d'audit SANS donnée personnelle (identifiant du registre, jamais d'identifiant de répondant ni d'entretien) ;
 *  - enregistre dans `erasure_log` le HMAC de la référence et la version de la clé (rejeu après restauration d'une sauvegarde) ;
 *  - idempotente : une seconde demande identique ne supprime rien et ne duplique pas le registre.
 */
export interface ErasureResult {
  outcome: 'erased' | 'not_found';
  rowsRemoved: number;
  /** HMAC (hex) de la référence : à inscrire dans le registre externe. */
  requestHmacHex: string;
  keyVersion: number;
  operationId: string;
  erasedAt: string;
}

export function ledgerEntryOf(r: ErasureResult): LedgerEntry {
  return { v: 1, operation_id: r.operationId, request_hmac: r.requestHmacHex, key_version: r.keyVersion, outcome: r.outcome, erased_at: r.erasedAt };
}

export async function eraseByReference(client: Client, reference: string, keyring: ErasureKeyring): Promise<ErasureResult> {
  const { hmac, version } = hmacOfReference(keyring, reference);
  return eraseByHmac(client, hmac, version);
}

/**
 * Effacement ciblé par identifiant interne d'entretien, pour la procédure « référence perdue » (après vérification d'identité et de
 * correspondance par la recherche administrative). Utilise l'empreinte et la version de clé déjà stockées.
 */
export async function eraseByResponseId(client: Client, responseId: string): Promise<ErasureResult> {
  await client.query('BEGIN');
  let row: { erasure_ref_hmac: Buffer | null; erasure_key_version: number | null } | undefined;
  try {
    await client.query(`SET LOCAL ROLE ${ROLE_ERASURE}`);
    row = (await client.query('SELECT erasure_ref_hmac, erasure_key_version FROM survey.responses WHERE id = $1', [responseId])).rows[0];
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
  }
  if (!row) return { outcome: 'not_found', rowsRemoved: 0, requestHmacHex: '', keyVersion: 0, operationId: '', erasedAt: new Date().toISOString() };
  if (!row.erasure_ref_hmac || !row.erasure_key_version) throw new Error('this interview has no erasure reference: it cannot be erased through the registry');
  return eraseByHmac(client, row.erasure_ref_hmac, row.erasure_key_version);
}

export interface CandidateCriteria {
  firstName: string;
  lastName: string;
  /** Période obligatoire (dates YYYY-MM-DD) : la recherche est toujours bornée. */
  from: string;
  to: string;
  investigatorId?: string;
  zone?: string;
}

export interface Candidate {
  response_id: string;
  submitted_on: string;
  investigator_id: string;
  approx_zone: string | null;
  has_erasure_reference: boolean;
}

/**
 * Recherche administrative LIMITÉE (référence perdue). Ne renvoie ni nom, ni contact, ni réponse : seulement de quoi désigner un entretien.
 * Au plus 20 résultats. Le nom est comparé sans casse ni accents. Aucune route HTTP n'expose cette recherche.
 */
export async function findCandidates(client: Client, c: CandidateCriteria): Promise<Candidate[]> {
  if (!c.firstName?.trim() || !c.lastName?.trim()) throw new Error('first and last name are required');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(c.from) || !/^\d{4}-\d{2}-\d{2}$/.test(c.to) || c.to < c.from) throw new Error('a valid date range is required');
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${ROLE_ERASURE}`);
    const r = await client.query(
      `SELECT r.id AS response_id, (r.submitted_at AT TIME ZONE 'UTC')::date::text AS submitted_on, r.investigator_id, r.approx_zone,
              (r.erasure_ref_hmac IS NOT NULL) AS has_erasure_reference
         FROM survey.responses r JOIN survey.respondent_identity i ON i.response_id = r.id
        WHERE survey.fold_text(i.first_name) = survey.fold_text($1) AND survey.fold_text(i.last_name) = survey.fold_text($2)
          AND r.submitted_at >= $3::date AND r.submitted_at < ($4::date + 1)
          AND ($5::uuid IS NULL OR r.investigator_id = $5) AND ($6::text IS NULL OR survey.fold_text(r.approx_zone) = survey.fold_text($6))
        ORDER BY r.submitted_at LIMIT 20`,
      [c.firstName.trim(), c.lastName.trim(), c.from, c.to, c.investigatorId ?? null, c.zone ?? null]
    );
    return r.rows;
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
  }
}

/**
 * Rejeu du registre après la restauration d'une sauvegarde : pour chaque entrée (HMAC et version, jamais la référence elle-même), supprime les
 * données qui auraient reparu. Idempotent. À exécuter AVANT de rouvrir les accès.
 */
export async function replayErasures(client: Client, entries: Array<Pick<LedgerEntry, 'request_hmac' | 'key_version'>>): Promise<ErasureResult[]> {
  const out: ErasureResult[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    if (!/^[0-9a-f]{64}$/i.test(e.request_hmac)) throw new Error('invalid registry entry');
    if (seen.has(e.request_hmac.toLowerCase())) continue;
    seen.add(e.request_hmac.toLowerCase());
    out.push(await eraseByHmac(client, Buffer.from(e.request_hmac, 'hex'), e.key_version));
  }
  return out;
}

export async function eraseByHmac(client: Client, hmac: Buffer, keyVersion: number): Promise<ErasureResult> {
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
      `INSERT INTO survey.erasure_log (request_hmac, key_version, outcome, rows_removed) VALUES ($1, $2, $3, $4)
       ON CONFLICT (request_hmac) DO NOTHING RETURNING id, operation_id`,
      [hmac, keyVersion, outcome, rowsRemoved]
    );
    const log = ins.rowCount ? ins.rows[0] : (await client.query('SELECT id, operation_id FROM survey.erasure_log WHERE request_hmac = $1', [hmac])).rows[0];
    await client.query(
      `INSERT INTO survey.audit_log (actor_id, actor_role, action, target_type, target_id, metadata)
       VALUES (NULL, 'erasure', 'respondent.erased', 'erasure_log', $1, $2)`,
      [String(log.id), JSON.stringify({ outcome, rows_removed: rowsRemoved })]
    );
    await client.query('COMMIT');
    return { outcome, rowsRemoved, requestHmacHex: hmac.toString('hex'), keyVersion, operationId: log.operation_id, erasedAt: new Date().toISOString() };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  }
}
