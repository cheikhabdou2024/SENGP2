import crypto from 'crypto';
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

export function pendingLedgerEntry(requestHmacHex: string, keyVersion: number): LedgerEntry {
  return {
    v: 1, operation_id: crypto.randomUUID(), request_hmac: requestHmacHex, key_version: keyVersion,
    status: 'pending', outcome: 'pending', rows_removed: 0, erased_at: new Date().toISOString(),
  };
}

export function ledgerEntryOf(r: ErasureResult): LedgerEntry {
  return {
    v: 1, operation_id: r.operationId, request_hmac: r.requestHmacHex, key_version: r.keyVersion,
    status: 'applied', outcome: r.outcome, rows_removed: r.rowsRemoved, erased_at: r.erasedAt, applied_at: new Date().toISOString(),
  };
}

export interface ErasureTarget { requestHmacHex: string; keyVersion: number; }

export function erasureTargetFromReference(reference: string, keyring: ErasureKeyring): ErasureTarget {
  const { hmac, version } = hmacOfReference(keyring, reference);
  return { requestHmacHex: hmac.toString('hex'), keyVersion: version };
}

/** Lecture préalable à la préparation du registre. Cette fonction ne modifie aucune donnée RDS. */
export async function resolveErasureTargetByResponseId(client: Client, responseId: string): Promise<ErasureTarget | null> {
  await client.query('BEGIN');
  try {
    await client.query(`SET LOCAL ROLE ${ROLE_ERASURE}`);
    const row = (await client.query(
      'SELECT erasure_ref_hmac, erasure_key_version FROM survey.responses WHERE id = $1', [responseId]
    )).rows[0] as { erasure_ref_hmac: Buffer | null; erasure_key_version: number | null } | undefined;
    if (!row) return null;
    if (!row.erasure_ref_hmac || !row.erasure_key_version) {
      throw new Error('this interview has no erasure reference: it cannot be erased through the registry');
    }
    return { requestHmacHex: row.erasure_ref_hmac.toString('hex'), keyVersion: row.erasure_key_version };
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
  }
}

export async function eraseByReference(client: Client, reference: string, keyring: ErasureKeyring): Promise<ErasureResult> {
  const target = erasureTargetFromReference(reference, keyring);
  return eraseByHmac(client, Buffer.from(target.requestHmacHex, 'hex'), target.keyVersion);
}

/** Compatibilité CLI : résout la cible par identifiant, puis applique l'effacement. */
export async function eraseByResponseId(client: Client, responseId: string): Promise<ErasureResult> {
  const target = await resolveErasureTargetByResponseId(client, responseId);
  if (!target) return { outcome: 'not_found', rowsRemoved: 0, requestHmacHex: '', keyVersion: 0, operationId: '', erasedAt: new Date().toISOString() };
  return eraseByHmac(client, Buffer.from(target.requestHmacHex, 'hex'), target.keyVersion);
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
export async function replayErasures(
  client: Client,
  entries: Array<Pick<LedgerEntry, 'request_hmac' | 'key_version'> & Partial<Pick<LedgerEntry, 'operation_id'>>>
): Promise<ErasureResult[]> {
  const out: ErasureResult[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    if (!/^[0-9a-f]{64}$/i.test(e.request_hmac)) throw new Error('invalid registry entry');
    if (seen.has(e.request_hmac.toLowerCase())) continue;
    seen.add(e.request_hmac.toLowerCase());
    out.push(await eraseByHmac(
      client, Buffer.from(e.request_hmac, 'hex'), e.key_version, e.operation_id || crypto.randomUUID(), true
    ));
  }
  return out;
}

export async function eraseByHmac(
  client: Client, hmac: Buffer, keyVersion: number, requestedOperationId: string = crypto.randomUUID(), replay = false
): Promise<ErasureResult> {
  if (hmac.length !== 32 || !Number.isInteger(keyVersion) || keyVersion < 1 || keyVersion > 9999 ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestedOperationId)) {
    throw new Error('invalid erasure operation');
  }
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${ROLE_ERASURE}`);
    // Sérialise toute opération visant le même HMAC avant de lire, supprimer ou journaliser.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [hmac.toString('hex')]);

    const prior = (await client.query(
      `SELECT operation_id, key_version, outcome, rows_removed, erased_at
         FROM survey.erasure_log WHERE request_hmac = $1 FOR UPDATE`, [hmac]
    )).rows[0] as { operation_id: string; key_version: number; outcome: ErasureResult['outcome']; rows_removed: number; erased_at: Date | string } | undefined;

    // Une répétition opérateur normale retourne le résultat canonique sans nouvel audit.
    // Le rejeu après restauration balaie aussi les lignes réapparues même si le log existe encore
    // (cas de PITR/restore incohérent ou restauration partielle), sans créer une seconde entrée.
    if (prior && !replay) {
      if (Number(prior.key_version) !== keyVersion) throw new Error('erasure key version mismatch');
      await client.query('COMMIT');
      return {
        outcome: prior.outcome, rowsRemoved: Number(prior.rows_removed), requestHmacHex: hmac.toString('hex'),
        keyVersion, operationId: prior.operation_id, erasedAt: new Date(prior.erased_at).toISOString(),
      };
    }
    if (prior && Number(prior.key_version) !== keyVersion) throw new Error('erasure key version mismatch');

    const found = await client.query('SELECT id, erasure_key_version FROM survey.responses WHERE erasure_ref_hmac = $1', [hmac]);
    let rowsRemoved = 0;
    let outcome: ErasureResult['outcome'] = prior?.outcome ?? 'not_found';
    if (found.rowCount) {
      const row = found.rows[0] as { id: string; erasure_key_version: number };
      if (Number(row.erasure_key_version) !== keyVersion) throw new Error('erasure key version mismatch');
      const n = await client.query(
        `SELECT (SELECT COUNT(*) FROM survey.answers WHERE response_id = $1)::int
              + (SELECT COUNT(*) FROM survey.respondent_identity WHERE response_id = $1)::int
              + (SELECT COUNT(*) FROM survey.respondent_contacts WHERE response_id = $1)::int AS n`,
        [row.id]
      );
      const del = await client.query('DELETE FROM survey.responses WHERE id = $1', [row.id]);
      rowsRemoved = (del.rowCount || 0) + Number(n.rows[0].n);
      outcome = 'erased';
    }

    if (prior) {
      const totalRowsRemoved = Number(prior.rows_removed) + rowsRemoved;
      const finalOutcome: ErasureResult['outcome'] = rowsRemoved > 0 ? 'erased' : prior.outcome;
      await client.query(
        `UPDATE survey.erasure_log SET outcome = $2, rows_removed = $3 WHERE request_hmac = $1`,
        [hmac, finalOutcome, totalRowsRemoved]
      );
      // Le journal d'audit reste en ajout seul (le rôle d'effacement n'a pas UPDATE dessus) : un rejeu qui supprime des lignes
      // réapparues ajoute sa propre ligne, sans modifier la ligne d'origine.
      if (rowsRemoved > 0) {
        await client.query(
          `INSERT INTO survey.audit_log (actor_id, actor_role, action, target_type, target_id, metadata)
           VALUES (NULL, 'erasure', 'respondent.erase_replayed', 'erasure_log', $1, $2)`,
          [String(prior.operation_id), JSON.stringify({ outcome: finalOutcome, rows_removed: rowsRemoved, total_rows_removed: totalRowsRemoved, key_version: keyVersion })]
        );
      }
      await client.query('COMMIT');
      return {
        outcome: finalOutcome, rowsRemoved: totalRowsRemoved, requestHmacHex: hmac.toString('hex'),
        keyVersion, operationId: prior.operation_id, erasedAt: new Date(prior.erased_at).toISOString(),
      };
    }

    const inserted = await client.query(
      `INSERT INTO survey.erasure_log (request_hmac, key_version, operation_id, outcome, rows_removed)
       VALUES ($1, $2, $3, $4, $5) RETURNING operation_id, erased_at`,
      [hmac, keyVersion, requestedOperationId, outcome, rowsRemoved]
    );
    const log = inserted.rows[0] as { operation_id: string; erased_at: Date | string };
    await client.query(
      `INSERT INTO survey.audit_log (actor_id, actor_role, action, target_type, target_id, metadata)
       VALUES (NULL, 'erasure', 'respondent.erased', 'erasure_log', $1, $2)`,
      [String(log.operation_id), JSON.stringify({ outcome, rows_removed: rowsRemoved, key_version: keyVersion })]
    );
    await client.query('COMMIT');
    return {
      outcome, rowsRemoved, requestHmacHex: hmac.toString('hex'), keyVersion,
      operationId: log.operation_id, erasedAt: new Date(log.erased_at).toISOString(),
    };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  }
}
