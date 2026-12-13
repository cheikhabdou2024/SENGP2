import crypto from 'crypto';
import { PoolClient } from 'pg';
import { getSurveyPool } from './db';
import { SurveyError } from './errors';
import { AuditActor, surveyAuditTx } from './audit';

/**
 * Campagnes de l'enquête. Règles :
 *  - statuts : draft (brouillon), active (en cours), closed (terminée) ;
 *  - transitions autorisées : draft -> active, active -> closed. Aucune autre (pas de retour en brouillon, pas de réouverture) ;
 *  - UNE SEULE campagne peut être « en cours » (index unique partiel en base + vérification ici) : l'application enquêteur
 *    ne choisit pas de campagne, elle sert le questionnaire de la campagne en cours ;
 *  - activer exige un questionnaire publié EXPLICITEMENT associé à la campagne (id + version) ; cette association ne change
 *    plus une fois la campagne commencée (verrou en base). Publier une version ultérieure ne modifie aucune campagne existante ;
 *  - une campagne terminée n'est plus modifiable ;
 *  - une campagne ayant des entretiens n'est jamais supprimée (la base le refuse aussi : ON DELETE RESTRICT).
 *
 * Effectifs de la liste (OBSERVÉS, jamais « affectés » : il n'existe pas de relation d'affectation campagne <-> comptes) :
 *  - enquêteurs = comptes de rôle `investigator` DISTINCTS ayant soumis au moins un entretien dans la campagne ;
 *  - superviseurs = comptes de rôle `supervisor` DISTINCTS rattachés (accounts.supervisor_id) à CES enquêteurs.
 *    Un superviseur qui n'a pas de lien avec ces enquêteurs n'est jamais compté, et un collecteur n'est jamais compté comme superviseur.
 *    Le rattachement n'a pas d'historique : le calcul est déclaré indisponible (null) si le journal d'audit montre qu'un de ces
 *    enquêteurs a changé de rattachement ou de rôle après le premier entretien de la campagne, ou si son superviseur actuel
 *    n'est plus un superviseur. Une modification faite hors de l'API (SQL direct) n'est pas détectable.
 */
export const CAMPAIGN_STATUSES = ['draft', 'active', 'closed'] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export const TRANSITIONS: Record<CampaignStatus, readonly CampaignStatus[]> = {
  draft: ['active'],
  active: ['closed'],
  closed: [],
};

/** Entretien soumis : même définition que le tableau de bord (envoyé, validé, à vérifier ; ni brouillon ni rejeté). */
const SUBMITTED = `r.deleted_at IS NULL AND r.status IN ('submitted', 'valid', 'flagged') AND r.questionnaire_version IS NOT NULL`;

const SELECT = `
  SELECT c.id, c.name, c.description, c.status,
         c.starts_on::text AS starts_on, c.ends_on::text AS ends_on, c.created_at,
         c.questionnaire_id, c.questionnaire_version, c.target_interviews,
         COALESCE(s.interviews, 0)::int AS interviews,
         COALESCE(s.investigators, 0)::int AS investigators,
         CASE WHEN COALESCE(s.interviews, 0) = 0 THEN 0
              WHEN s.supervisors_reliable THEN s.supervisors
              ELSE NULL END AS supervisors
    FROM survey.campaigns c
    LEFT JOIN LATERAL (
      WITH collectors AS (
        SELECT r.investigator_id, a.role, a.supervisor_id, MIN(r.submitted_at) AS first_at, COUNT(*) AS n
          FROM survey.responses r
          JOIN survey.accounts a ON a.id = r.investigator_id
         WHERE r.campaign_id = c.id AND ${SUBMITTED}
         GROUP BY r.investigator_id, a.role, a.supervisor_id
      )
      SELECT COALESCE(SUM(n), 0)::int AS interviews,
             (COUNT(*) FILTER (WHERE role = 'investigator'))::int AS investigators,
             (SELECT COUNT(DISTINCT sp.id)::int
                FROM collectors k JOIN survey.accounts sp ON sp.id = k.supervisor_id AND sp.role = 'supervisor'
               WHERE k.role = 'investigator') AS supervisors,
             NOT EXISTS (
               SELECT 1 FROM collectors k
                WHERE k.role = 'investigator' AND (
                      (k.supervisor_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM survey.accounts sp WHERE sp.id = k.supervisor_id AND sp.role = 'supervisor'))
                   OR EXISTS (
                        SELECT 1 FROM survey.audit_log al
                         WHERE al.action = 'account.updated' AND al.target_id = k.investigator_id::text
                           AND (al.metadata -> 'fields') ?| ARRAY['supervisor_id', 'role']
                           AND al.at > (SELECT MIN(first_at) FROM collectors)))
             ) AS supervisors_reliable
        FROM collectors
    ) s ON TRUE`;

export interface ListOptions {
  q?: string;
  status?: CampaignStatus;
  from?: string; // YYYY-MM-DD : début de la fenêtre
  to?: string; // YYYY-MM-DD : fin de la fenêtre
  sort?: 'created' | 'name' | 'period';
  dir?: 'asc' | 'desc';
  limit: number;
  offset: number;
}

const ORDER: Record<string, string> = {
  created: 'c.created_at',
  name: 'lower(c.name)',
  period: 'c.starts_on',
};

export async function listCampaigns(o: ListOptions) {
  const where: string[] = [];
  const params: unknown[] = [];
  const add = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };

  // Recherche littérale (aucun caractère générique), insensible à la casse et aux accents (fonction survey.fold_text, sans extension).
  if (o.q) where.push(`strpos(survey.fold_text(c.name), survey.fold_text(${add(o.q)})) > 0`);
  if (o.status) where.push(`c.status = ${add(o.status)}`);
  // Période : la campagne chevauche la fenêtre. Fin absente = campagne ouverte ; sans aucune date = période inconnue, exclue.
  if (o.from || o.to) {
    where.push('(c.starts_on IS NOT NULL OR c.ends_on IS NOT NULL)');
    if (o.from) where.push(`(c.ends_on IS NULL OR c.ends_on >= ${add(o.from)}::date)`);
    if (o.to) where.push(`(c.starts_on IS NULL OR c.starts_on <= ${add(o.to)}::date)`);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const col = ORDER[o.sort || 'created'] || ORDER.created;
  const dir = o.dir === 'asc' ? 'ASC' : 'DESC';
  const pool = getSurveyPool();

  const total = (await pool.query(`SELECT COUNT(*)::int AS n FROM survey.campaigns c ${w}`, params)).rows[0].n;
  const items = (
    await pool.query(
      `${SELECT} ${w} ORDER BY ${col} ${dir} NULLS LAST, c.created_at DESC, c.id LIMIT ${add(o.limit)} OFFSET ${add(o.offset)}`,
      params
    )
  ).rows;
  // Les quatre cartes comptent TOUTES les campagnes, quels que soient la recherche et les filtres.
  const summary = (
    await pool.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status = 'active')::int AS active,
              COUNT(*) FILTER (WHERE status = 'draft')::int AS draft,
              COUNT(*) FILTER (WHERE status = 'closed')::int AS closed
         FROM survey.campaigns`
    )
  ).rows[0];
  return { items, total, limit: o.limit, offset: o.offset, summary };
}

async function getCampaign(id: string, client?: PoolClient) {
  const r = await (client || getSurveyPool()).query(`${SELECT} WHERE c.id = $1`, [id]);
  if (!r.rowCount) throw new SurveyError(404, 'Campaign not found');
  return r.rows[0];
}

export interface CampaignDetail {
  id: string;
  name: string;
  description: string | null;
  status: CampaignStatus;
  starts_on: string | null;
  ends_on: string | null;
  created_at: string;
  /** Questionnaire et version EXACTS associés à la campagne (null tant qu'aucun n'est associé). */
  questionnaire: { id: string; version: number; title: string | null; status: string } | null;
  /** Objectif de collecte : null = non défini. Modifiable uniquement tant que la campagne est un brouillon. */
  target_interviews: number | null;
  target_editable: boolean;
  /** Entretiens soumis (agrégat PostgreSQL, même définition que le tableau de bord). Jamais issu d'une liste paginée. */
  interviews: number;
  /** interviews / objectif en % entier, NON plafonné (125 = objectif dépassé) ; null si aucun objectif. */
  progress_percent: number | null;
}

/** Progression en % entier ; null sans objectif (aucun pourcentage trompeur). */
export function progressPercent(interviews: number, target: number | null): number | null {
  if (target === null || target === undefined || target < 1) return null;
  return Math.round((interviews * 100) / target);
}

/**
 * Vue détaillée d'une campagne pour l'écran « Détail d'une campagne » : uniquement des agrégats, jamais d'identité,
 * de coordonnée ou de réponse individuelle. Le questionnaire affiché est celui que la campagne référence (id + version
 * imposés par la clé étrangère), jamais « la dernière version ».
 */
export async function getCampaignDetail(id: string): Promise<CampaignDetail> {
  const pool = getSurveyPool();
  const r = await pool.query(
    `SELECT c.id, c.name, c.description, c.status, c.starts_on::text AS starts_on, c.ends_on::text AS ends_on, c.created_at,
            c.target_interviews, c.questionnaire_id, c.questionnaire_version,
            q.definition ->> 'title' AS q_title, q.status AS q_status,
            (SELECT COUNT(*)::int FROM survey.responses r WHERE r.campaign_id = c.id AND ${SUBMITTED}) AS interviews
       FROM survey.campaigns c
       LEFT JOIN survey.questionnaires q ON q.id = c.questionnaire_id AND q.version = c.questionnaire_version
      WHERE c.id = $1`,
    [id]
  );
  if (!r.rowCount) throw new SurveyError(404, 'Campaign not found');
  const c = r.rows[0];
  return {
    id: c.id,
    name: c.name,
    description: c.description,
    status: c.status,
    starts_on: c.starts_on,
    ends_on: c.ends_on,
    created_at: c.created_at,
    questionnaire: c.questionnaire_id
      ? { id: c.questionnaire_id, version: c.questionnaire_version, title: c.q_title, status: c.q_status }
      : null,
    target_interviews: c.target_interviews,
    target_editable: c.status === 'draft',
    interviews: c.interviews,
    progress_percent: progressPercent(c.interviews, c.target_interviews),
  };
}

/**
 * Modification de l'objectif de collecte : BROUILLON uniquement (aucune exception après activation).
 * Une transaction verrouille la ligne (FOR UPDATE) : le statut vérifié est celui sous lequel l'écriture a lieu, même si
 * une activation arrive en même temps. La trace d'audit `campaign.target_changed` (auteur, campagne, ancienne et nouvelle
 * valeur) est écrite DANS LA MÊME transaction : si elle échoue, tout est annulé et l'objectif garde son ancienne valeur.
 */
export async function updateTargetInterviews(id: string, target: number | null, actor: AuditActor, ip?: string) {
  if (target !== null && (!Number.isInteger(target) || target < 1 || target > 2147483647)) {
    throw new SurveyError(400, 'target_interviews must be a positive integer or null', 'INVALID_TARGET');
  }
  const client = await getSurveyPool().connect();
  try {
    await client.query('BEGIN');
    const cur = await client.query(`SELECT status, target_interviews FROM survey.campaigns WHERE id = $1 FOR UPDATE`, [id]);
    if (!cur.rowCount) throw new SurveyError(404, 'Campaign not found');
    if (cur.rows[0].status !== 'draft') {
      throw new SurveyError(409, 'The collection target is locked once the campaign has started', 'TARGET_LOCKED');
    }
    const from: number | null = cur.rows[0].target_interviews;
    await client.query(`UPDATE survey.campaigns SET target_interviews = $2 WHERE id = $1`, [id, target]);
    await surveyAuditTx(client, actor, 'campaign.target_changed', { type: 'campaign', id }, ip, { from, to: target });
    await client.query('COMMIT');
    return { from, to: target };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

export interface CampaignInput {
  name?: string;
  description?: string | null;
  starts_on?: string | null;
  ends_on?: string | null;
  /** Questionnaire publié de la campagne (brouillon seulement). null retire l'association. */
  questionnaire_id?: string | null;
}

function checkDates(starts?: string | null, ends?: string | null) {
  if (starts && ends && ends < starts) throw new SurveyError(400, 'ends_on must not be before starts_on', 'INVALID_DATES');
}

const NAME_TAKEN = () => new SurveyError(409, 'A campaign with this name already exists', 'NAME_TAKEN');

/** Deux demandes simultanées peuvent passer la vérification : l'index unique en base tranche, on le traduit en 409. */
function asNameConflict(e: unknown): unknown {
  const err = e as { code?: string; constraint?: string };
  return err.code === '23505' && err.constraint === 'campaigns_name_folded_key' ? NAME_TAKEN() : e;
}

async function nameTaken(name: string, exceptId?: string, client?: PoolClient) {
  const r = await (client || getSurveyPool()).query(
    `SELECT 1 FROM survey.campaigns WHERE survey.fold_text(name) = survey.fold_text($1) AND ($2::uuid IS NULL OR id <> $2) LIMIT 1`,
    [name, exceptId ?? null]
  );
  return !!r.rowCount;
}

export interface CreateInput extends CampaignInput {
  /** Version publiée à associer (identifiant exact). */
  questionnaire_id: string;
  /** Nombre d'entretiens souhaité (facultatif, entier positif). */
  target_interviews?: number | null;
}

// ---------------------------------------------------------------------------------------------
// Idempotence de la création (phase 4.1). Une clé `Idempotency-Key` (UUID v4 du navigateur) identifie UNE intention de création :
// si la réponse est perdue après une création réussie, le même envoi restitue le résultat initial (même statut, même corps, même
// identifiant), sans seconde campagne ni seconde trace d'audit. Tout se joue dans UNE transaction PostgreSQL (clé, campagne, audit,
// réponse à rejouer) ; les garanties viennent de la clé primaire et des verrous de ligne, jamais d'un verrou JavaScript.
// ---------------------------------------------------------------------------------------------
export const CAMPAIGN_CREATE_SCOPE = 'campaign.create';
export const IDEMPOTENCY_TTL_HOURS = 72;
/** Entrées expirées supprimées au plus à chaque création (purge opportuniste et bornée, sans tâche planifiée). */
export const IDEMPOTENCY_PURGE_BATCH = 20;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isIdempotencyKey(v: unknown): v is string {
  return typeof v === 'string' && UUID_V4.test(v);
}

export interface CampaignFingerprintFields {
  name: string;
  description: string | null;
  starts_on: string;
  ends_on: string;
  questionnaire_id: string;
  target_interviews: number | null;
}

/**
 * Empreinte SHA-256 du contenu NORMALISÉ de la demande (calculée par le serveur, jamais fournie par le client) : JSON déterministe
 * (clés triées, `null` explicite pour l'objectif et la description absents). La version du questionnaire n'y figure pas
 * séparément : elle est entièrement déterminée par l'identifiant (version publiée immuable, clé unique id + version), ce qui
 * permet de restituer un résultat même si le questionnaire a été retiré depuis.
 */
export function campaignRequestHash(f: CampaignFingerprintFields): Buffer {
  const canonical = JSON.stringify({
    v: 1,
    description: f.description,
    ends_on: f.ends_on,
    name: f.name,
    questionnaire_id: f.questionnaire_id.toLowerCase(),
    starts_on: f.starts_on,
    target_interviews: f.target_interviews,
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest();
}

const KEY_REUSED = () =>
  new SurveyError(409, 'This Idempotency-Key was already used with a different request', 'IDEMPOTENCY_KEY_REUSED');

type Claim = { owned: true } | { owned: false; status: number; body: unknown };

/** Supprime au plus `IDEMPOTENCY_PURGE_BATCH` entrées expirées. Ignore celles qu'une autre transaction tient déjà (SKIP LOCKED). Ne touche jamais une campagne. */
async function purgeExpiredKeys(client: PoolClient): Promise<void> {
  await client.query(
    `DELETE FROM survey.idempotency_keys k
      USING (SELECT account_id, scope, idem_key FROM survey.idempotency_keys
              WHERE expires_at < NOW() ORDER BY expires_at LIMIT $1 FOR UPDATE SKIP LOCKED) d
      WHERE k.account_id = d.account_id AND k.scope = d.scope AND k.idem_key = d.idem_key`,
    [IDEMPOTENCY_PURGE_BATCH]
  );
}

/**
 * Réserve la clé pour cette transaction, ou restitue le résultat d'une création déjà validée.
 *  - clé absente : réservée (ligne verrouillée jusqu'au commit) ; une requête simultanée avec la même clé ATTEND ici ;
 *  - clé présente, expirée : renouvelée sous verrou de ligne (une seule requête la réclame ; l'autre relit la ligne renouvelée) ;
 *  - clé présente, valide, même empreinte : résultat initial ; empreinte différente : 409 IDEMPOTENCY_KEY_REUSED.
 */
async function claimIdempotencyKey(client: PoolClient, accountId: string, key: string, hash: Buffer): Promise<Claim> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const ins = await client.query(
      `INSERT INTO survey.idempotency_keys (account_id, scope, idem_key, request_hash, expires_at)
       VALUES ($1, $2, $3, $4, NOW() + make_interval(hours => $5))
       ON CONFLICT (account_id, scope, idem_key) DO NOTHING
       RETURNING idem_key`,
      [accountId, CAMPAIGN_CREATE_SCOPE, key, hash, IDEMPOTENCY_TTL_HOURS]
    );
    if (ins.rowCount) return { owned: true };
    // En conflit : l'autre transaction est terminée (l'insertion attend son issue). On relit la ligne en la verrouillant.
    const cur = await client.query(
      `SELECT request_hash, response_status, response_body, (expires_at <= NOW()) AS expired
         FROM survey.idempotency_keys WHERE account_id = $1 AND scope = $2 AND idem_key = $3 FOR UPDATE`,
      [accountId, CAMPAIGN_CREATE_SCOPE, key]
    );
    if (!cur.rowCount) continue; // supprimée entre-temps (purge, suppression de la campagne) : on réessaie la réservation
    const row = cur.rows[0];
    if (row.expired) {
      await client.query(
        `UPDATE survey.idempotency_keys
            SET request_hash = $4, response_status = NULL, response_body = NULL, resource_id = NULL,
                created_at = NOW(), expires_at = NOW() + make_interval(hours => $5)
          WHERE account_id = $1 AND scope = $2 AND idem_key = $3`,
        [accountId, CAMPAIGN_CREATE_SCOPE, key, hash, IDEMPOTENCY_TTL_HOURS]
      );
      return { owned: true };
    }
    if (!Buffer.from(row.request_hash).equals(hash)) throw KEY_REUSED();
    if (row.response_status === null || row.response_body === null) {
      // Ne peut pas arriver : la réservation et le résultat sont validés ensemble. Jamais de création « au hasard ».
      throw new Error('Idempotency key without a stored result');
    }
    return { owned: false, status: row.response_status, body: row.response_body };
  }
  throw new Error('Could not claim the idempotency key');
}

export interface CreateCampaignOptions {
  /** Auteur (jeton Enquête) : sert à la fois à `created_by` et à la trace d'audit. */
  actor: AuditActor & { id: string };
  ip?: string;
  /** Clé d'idempotence (UUID v4 déjà validé par la route). Absente : création sans protection contre le rejeu. */
  idempotencyKey?: string | null;
}

export interface CreateCampaignResult {
  /** Corps de la campagne (celui de la réponse initiale en cas de rejeu). */
  campaign: unknown;
  /** Statut HTTP initial (201), restitué à l'identique en cas de rejeu. */
  status: number;
  replayed: boolean;
}

/**
 * Création d'une campagne : toujours en BROUILLON (jamais d'activation, jamais de changement de statut), avec son
 * questionnaire et sa version exacts, en UNE transaction : validation, réservation de la clé, contrôle de l'empreinte, unicité du nom,
 * insertion, trace d'audit `campaign.created` et réponse à rejouer sont validées ensemble — ou rien du tout (aucune campagne
 * partielle, aucune trace orpheline, aucune clé consommée par un échec). Le verrou FOR SHARE empêche de retirer la version entre
 * le contrôle et l'insertion. Les contraintes PostgreSQL (dates, noms, clé du questionnaire, objectif) restent la garantie finale.
 *
 * Un VRAI conflit de nom (autre intention, autre clé) reste un 409 NAME_TAKEN : il n'est jamais converti en succès.
 */
export async function createCampaign(input: CreateInput, opts: CreateCampaignOptions): Promise<CreateCampaignResult> {
  const name = (input.name || '').trim();
  if (!input.starts_on || !input.ends_on) throw new SurveyError(400, 'starts_on and ends_on are required', 'DATES_REQUIRED');
  checkDates(input.starts_on, input.ends_on);
  const target = input.target_interviews ?? null;
  if (target !== null && (!Number.isInteger(target) || target < 1 || target > 2147483647)) {
    throw new SurveyError(400, 'target_interviews must be a positive integer', 'INVALID_TARGET');
  }
  const description = input.description?.trim() || null;
  const key = opts.idempotencyKey ? opts.idempotencyKey.toLowerCase() : null;
  const hash = campaignRequestHash({
    name, description, starts_on: input.starts_on, ends_on: input.ends_on, questionnaire_id: input.questionnaire_id, target_interviews: target,
  });

  const client = await getSurveyPool().connect();
  try {
    await client.query('BEGIN');
    if (key) {
      await purgeExpiredKeys(client);
      const claim = await claimIdempotencyKey(client, opts.actor.id, key, hash);
      if (!claim.owned) {
        await client.query('COMMIT'); // rien n'a été modifié : on libère simplement le verrou de ligne
        return { campaign: claim.body, status: claim.status, replayed: true };
      }
    }
    if (await nameTaken(name, undefined, client)) throw NAME_TAKEN();
    const q = await client.query(`SELECT version FROM survey.questionnaires WHERE id = $1 AND status = 'published' FOR SHARE`, [input.questionnaire_id]);
    if (!q.rowCount) throw new SurveyError(400, 'questionnaire_id must be an existing published questionnaire version', 'INVALID_QUESTIONNAIRE');
    const r = await client.query(
      `INSERT INTO survey.campaigns
         (name, description, status, starts_on, ends_on, questionnaire_id, questionnaire_version, target_interviews, created_by)
       VALUES ($1, $2, 'draft', $3, $4, $5, $6, $7, $8) RETURNING id`,
      [name, description, input.starts_on, input.ends_on, input.questionnaire_id, q.rows[0].version, target, opts.actor.id]
    );
    const campaign = await getCampaign(r.rows[0].id, client);
    await surveyAuditTx(client, opts.actor, 'campaign.created', { type: 'campaign', id: campaign.id }, opts.ip, {
      status: campaign.status,
      questionnaire_id: campaign.questionnaire_id,
      questionnaire_version: campaign.questionnaire_version,
      target_interviews: campaign.target_interviews,
    });
    if (key) {
      await client.query(
        `UPDATE survey.idempotency_keys SET response_status = 201, response_body = $4::json, resource_id = $5
          WHERE account_id = $1 AND scope = $2 AND idem_key = $3`,
        [opts.actor.id, CAMPAIGN_CREATE_SCOPE, key, JSON.stringify(campaign), campaign.id]
      );
    }
    await client.query('COMMIT');
    return { campaign, status: 201, replayed: false };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw asNameConflict(e);
  } finally {
    client.release();
  }
}

/** Versions de questionnaire publiées, sélectionnables à la création d'une campagne (sans leur contenu). */
export async function listPublishedQuestionnaires() {
  const r = await getSurveyPool().query(
    `SELECT q.id, q.version, q.definition ->> 'title' AS title, q.definition ->> 'key' AS key,
            q.created_at AS published_at, c.name AS origin_campaign
       FROM survey.questionnaires q JOIN survey.campaigns c ON c.id = q.campaign_id
      WHERE q.status = 'published'
      ORDER BY lower(q.definition ->> 'title'), q.version DESC, q.created_at DESC`
  );
  return r.rows;
}

export async function updateCampaign(id: string, input: CampaignInput) {
  const current = (
    await getSurveyPool().query(
      `SELECT name, status, starts_on::text AS starts_on, ends_on::text AS ends_on, questionnaire_id FROM survey.campaigns WHERE id = $1`,
      [id]
    )
  ).rows[0];
  if (!current) throw new SurveyError(404, 'Campaign not found');
  if (current.status === 'closed') throw new SurveyError(409, 'A closed campaign can no longer be modified', 'CAMPAIGN_CLOSED');
  const starts = input.starts_on === undefined ? current.starts_on : input.starts_on;
  const ends = input.ends_on === undefined ? current.ends_on : input.ends_on;
  checkDates(starts, ends);
  const name = input.name === undefined ? current.name : input.name.trim();
  if (input.name !== undefined && (await nameTaken(name, id))) throw NAME_TAKEN();
  // Association au questionnaire : seulement pendant le brouillon, et seulement une version PUBLIÉE de CETTE campagne.
  let qid: string | null = current.questionnaire_id;
  let qver: number | null | undefined;
  if (input.questionnaire_id !== undefined && input.questionnaire_id !== current.questionnaire_id) {
    if (current.status !== 'draft') {
      throw new SurveyError(409, 'The questionnaire of a started campaign cannot be changed', 'QUESTIONNAIRE_LOCKED');
    }
    qid = input.questionnaire_id;
    if (qid) {
      const q = await getSurveyPool().query(
        `SELECT version FROM survey.questionnaires WHERE id = $1 AND status = 'published'`,
        [qid]
      );
      if (!q.rowCount) throw new SurveyError(400, 'questionnaire_id must be an existing published questionnaire version', 'INVALID_QUESTIONNAIRE');
      qver = q.rows[0].version;
    } else {
      qver = null;
    }
  }
  const changeQ = qver !== undefined;
  try {
    await getSurveyPool().query(
    `UPDATE survey.campaigns SET name = $2, starts_on = $3, ends_on = $4,
            description = CASE WHEN $5::boolean THEN $6 ELSE description END,
            questionnaire_id = CASE WHEN $7::boolean THEN $8::uuid ELSE questionnaire_id END,
            questionnaire_version = CASE WHEN $7::boolean THEN $9::int ELSE questionnaire_version END
      WHERE id = $1`,
    [id, name, starts || null, ends || null, input.description !== undefined, input.description?.trim() || null, changeQ, changeQ ? qid : null, changeQ ? qver : null]
    );
  } catch (e) {
    throw asNameConflict(e);
  }
  return getCampaign(id);
}

export async function changeStatus(id: string, to: CampaignStatus) {
  const pool = getSurveyPool();
  const current = (await pool.query(`SELECT status FROM survey.campaigns WHERE id = $1`, [id])).rows[0];
  if (!current) throw new SurveyError(404, 'Campaign not found');
  const from = current.status as CampaignStatus;
  if (!TRANSITIONS[from]?.includes(to)) {
    throw new SurveyError(409, `Transition ${from} -> ${to} is not allowed`, 'INVALID_TRANSITION');
  }
  if (to === 'active') {
    const link = await pool.query(
      `SELECT q.status FROM survey.campaigns c LEFT JOIN survey.questionnaires q ON q.id = c.questionnaire_id WHERE c.id = $1`,
      [id]
    );
    if (!link.rows[0] || link.rows[0].status !== 'published') {
      throw new SurveyError(409, 'A published questionnaire must be linked to the campaign before it starts', 'NO_QUESTIONNAIRE');
    }
    const other = await pool.query(`SELECT name FROM survey.campaigns WHERE status = 'active' AND id <> $1 LIMIT 1`, [id]);
    if (other.rowCount) {
      throw new SurveyError(409, 'Another campaign is already in progress; close it before starting this one', 'ACTIVE_CAMPAIGN_EXISTS');
    }
  }
  // Atomique : si un autre administrateur a changé le statut entre-temps, rien n'est modifié.
  let r;
  try {
    r = await pool.query(`UPDATE survey.campaigns SET status = $2 WHERE id = $1 AND status = $3 RETURNING id`, [id, to, from]);
  } catch (e) {
    // Deux activations simultanées : la vérification ci-dessus a pu passer pour les deux, l'index unique n'en laisse passer qu'une.
    if ((e as { code?: string }).code === '23505') {
      throw new SurveyError(409, 'Another campaign is already in progress; close it before starting this one', 'ACTIVE_CAMPAIGN_EXISTS');
    }
    throw e;
  }
  if (!r.rowCount) throw new SurveyError(409, 'The campaign status has just changed; reload and retry', 'STATUS_CONFLICT');
  return { campaign: await getCampaign(id), from };
}

/** Suppression physique : uniquement un brouillon sans aucun entretien (même supprimé ou rejeté) ni questionnaire publié. */
export async function deleteCampaign(id: string) {
  const pool = getSurveyPool();
  const c = (await pool.query(`SELECT status FROM survey.campaigns WHERE id = $1`, [id])).rows[0];
  if (!c) throw new SurveyError(404, 'Campaign not found');
  if (c.status !== 'draft') throw new SurveyError(409, 'Only a draft campaign can be deleted; close it instead', 'CAMPAIGN_NOT_DELETABLE');
  const used = (
    await pool.query(
      `SELECT (SELECT COUNT(*) FROM survey.responses WHERE campaign_id = $1)::int AS responses,
              (SELECT COUNT(*) FROM survey.questionnaires WHERE campaign_id = $1 AND status <> 'draft')::int AS published`,
      [id]
    )
  ).rows[0];
  if (used.responses > 0 || used.published > 0) {
    throw new SurveyError(409, 'A campaign with interviews or a published questionnaire cannot be deleted', 'CAMPAIGN_NOT_DELETABLE');
  }
  try {
    await pool.query(`DELETE FROM survey.campaigns WHERE id = $1`, [id]);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === '23503' || code === '23001') {
      throw new SurveyError(409, 'The campaign is still referenced and cannot be deleted', 'CAMPAIGN_NOT_DELETABLE');
    }
    throw e;
  }
}
