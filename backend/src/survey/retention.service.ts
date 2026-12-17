import { Pool } from 'pg';
import { getSurveyPool } from './db';
import { log } from './log';

/**
 * Conservation limitée (phase 7). Décision : les entretiens d'une campagne sont supprimés 24 mois après sa CLÔTURE (jamais moins : contrainte en base).
 * La purge est faite par la fonction SQL `survey.retention_purge`, qui ne peut supprimer que les entretiens des campagnes dont l'échéance est passée :
 * déterministe, donc rejouable sans risque après une restauration de sauvegarde. Elle laisse une trace SANS donnée personnelle (retention_runs + audit).
 */
export const RETENTION_MONTHS_DEFAULT = 24;
const WARN_DAYS = 30;
const BATCH = 1000;
const MAX_BATCHES = 50;
const DAY_MS = 86_400_000;

export interface RetentionRow {
  campaign_id: string; name: string; closed_at: string; retention_months: number; due_at: string; responses: number;
  days_left: number; state: 'retained' | 'due_soon' | 'purge_pending' | 'empty';
}

/** Calcule l'état d'une ligne : à conserver, échéance sous 30 jours, échue (purge attendue) ou déjà vide. Pure : testée sans base. */
export function retentionState(dueAt: Date, responses: number, now: Date = new Date()): { days_left: number; state: RetentionRow['state'] } {
  const days = Math.ceil((dueAt.getTime() - now.getTime()) / DAY_MS);
  if (dueAt.getTime() <= now.getTime()) return { days_left: days, state: responses > 0 ? 'purge_pending' : 'empty' };
  return { days_left: days, state: days <= WARN_DAYS && responses > 0 ? 'due_soon' : 'retained' };
}

export async function overview(db: Pool = getSurveyPool(), now: Date = new Date()) {
  const rows = (await db.query(`SELECT campaign_id, name, closed_at, retention_months, due_at, responses::int AS responses FROM survey.retention_overview()`)).rows;
  const campaigns: RetentionRow[] = rows.map((r) => ({
    campaign_id: r.campaign_id, name: r.name, closed_at: new Date(r.closed_at).toISOString(), retention_months: r.retention_months,
    due_at: new Date(r.due_at).toISOString(), responses: r.responses, ...retentionState(new Date(r.due_at), r.responses, now),
  }));
  const runs = (await db.query(
    `SELECT rr.id, rr.run_at, rr.responses_removed, c.name AS campaign_name FROM survey.retention_runs rr JOIN survey.campaigns c ON c.id = rr.campaign_id ORDER BY rr.id DESC LIMIT 20`)).rows;
  return { retention_months: RETENTION_MONTHS_DEFAULT, warn_days: WARN_DAYS, campaigns, recent_runs: runs };
}

/** Exécute la purge par lots jusqu'à épuisement (borné). Retourne le nombre d'entretiens supprimés. Ne lève pas d'erreur vers l'appelant HTTP : voir `startRetentionJob`. */
export async function runPurge(db: Pool = getSurveyPool()): Promise<{ responses: number; housekeeping: number }> {
  let responses = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const n = (await db.query(`SELECT survey.retention_purge($1) AS n`, [BATCH])).rows[0].n as number;
    responses += n;
    if (n === 0) break;
  }
  let housekeeping = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const n = (await db.query(`SELECT survey.housekeeping_purge($1) AS n`, [BATCH])).rows[0].n as number;
    housekeeping += n;
    if (n === 0) break;
  }
  return { responses, housekeeping };
}

const LOCK_KEY = 'survey:retention-job';

/** Une seule instance exécute la purge à la fois (verrou consultatif de session) ; les autres passent leur tour. */
export async function runPurgeExclusive(db: Pool = getSurveyPool()): Promise<{ ran: boolean; responses: number; housekeeping: number }> {
  const client = await db.connect();
  try {
    const got = (await client.query(`SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok`, [LOCK_KEY])).rows[0].ok as boolean;
    if (!got) return { ran: false, responses: 0, housekeeping: 0 };
    try {
      return { ran: true, ...(await runPurge(client as unknown as Pool)) };
    } finally {
      await client.query(`SELECT pg_advisory_unlock(hashtextextended($1, 0))`, [LOCK_KEY]).catch(() => undefined);
    }
  } finally {
    client.release();
  }
}

/** Tâche quotidienne dans le service (désactivable : SURVEY_RETENTION_JOB=off). Premier passage 2 minutes après le démarrage, puis toutes les 6 heures. */
export function startRetentionJob(): void {
  if ((process.env.SURVEY_RETENTION_JOB || 'on').toLowerCase() === 'off') return;
  const tick = async () => {
    try {
      const r = await runPurgeExclusive();
      if (r.ran && (r.responses > 0 || r.housekeeping > 0)) log.info({ event: 'retention_job', responses_removed: r.responses, housekeeping_removed: r.housekeeping });
    } catch {
      log.error({ event: 'retention_job_failed', error_category: 'db_unavailable' });
    }
  };
  setTimeout(() => void tick(), 120_000).unref();
  setInterval(() => void tick(), 6 * 3600_000).unref();
}
