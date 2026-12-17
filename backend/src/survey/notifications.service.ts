import { getSurveyPool } from './db';
import { SurveyUser } from './auth';
import { notRejectedSql } from './quality';

/**
 * Notifications internes (phase 5). Une notification par événement et par destinataire (`dedupe_key`). Aucune donnée de répondant.
 *  - assignment : un enquêteur est affecté à une campagne (écrite à l'affectation) ;
 *  - target_reached : l'objectif d'une campagne est atteint (écrite à la soumission qui l'atteint ; administrateurs) ;
 *  - inactive_investigator / to_review : calculées à la consultation (une fois par semaine ou par jour et par sujet), pour l'administrateur et chaque superviseur (son équipe).
 */
export const inactivityDays = (env: NodeJS.ProcessEnv = process.env): number => {
  const n = parseInt(env.SURVEY_INACTIVITY_DAYS || '', 10);
  return Number.isFinite(n) && n >= 1 && n <= 60 ? n : 3;
};

type Db = Pick<ReturnType<typeof getSurveyPool>, 'query'>;

export async function notify(db: Db, accountId: string, kind: string, title: string, body: string | null, link: string | null, dedupeKey: string): Promise<void> {
  await db.query(
    `INSERT INTO survey.notifications (account_id, kind, title, body, link, dedupe_key) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (account_id, dedupe_key) DO NOTHING`,
    [accountId, kind, title.slice(0, 160), body ? body.slice(0, 400) : null, link, dedupeKey.slice(0, 160)]);
}

export async function notifyAdmins(db: Db, kind: string, title: string, body: string | null, link: string | null, dedupeKey: string): Promise<void> {
  const admins = (await db.query(`SELECT id FROM survey.accounts WHERE role = 'survey_admin' AND status = 'active'`)).rows;
  for (const a of admins) await notify(db, a.id, kind, title, body, link, dedupeKey);
}

const COUNTED = `r.campaign_id IS NOT NULL AND r.deleted_at IS NULL AND r.status IN ('submitted', 'valid', 'flagged') AND r.questionnaire_version IS NOT NULL`;
const HUMAN = `(SELECT rv.decision FROM survey.response_reviews rv WHERE rv.response_id = r.id AND rv.reviewer_id IS NOT NULL ORDER BY rv.id DESC LIMIT 1)`;
const FLAGGED = `EXISTS (SELECT 1 FROM survey.response_reviews rv WHERE rv.response_id = r.id AND rv.reviewer_id IS NULL)`;

/** Après une soumission : objectif atteint ? (administrateurs, une seule fois par campagne). */
export async function checkTargetReached(db: Db, campaignId: string): Promise<void> {
  const c = (await db.query(`SELECT name, target_interviews FROM survey.campaigns WHERE id = $1`, [campaignId])).rows[0];
  if (!c?.target_interviews) return;
  const n = (await db.query(`SELECT COUNT(*)::int AS n FROM survey.responses r WHERE r.campaign_id = $1 AND ${COUNTED} AND ${notRejectedSql('r')}`, [campaignId])).rows[0].n;
  if (n >= c.target_interviews) {
    await notifyAdmins(db, 'target_reached', `Objectif atteint : ${c.name}`, `${n} entretiens retenus pour un objectif de ${c.target_interviews}.`, `detail-campagne.html?id=${campaignId}`, `target:${campaignId}`);
  }
}

/** Numéro de semaine UTC (année-semaine), pour ne notifier qu'une fois par semaine un même enquêteur inactif. */
export function weekKey(d: Date = new Date()): string {
  const start = Date.UTC(d.getUTCFullYear(), 0, 1);
  return `${d.getUTCFullYear()}-W${Math.floor((d.getTime() - start) / 86400000 / 7)}`;
}

/** Notifications calculées pour le lecteur (administrateur : tout ; superviseur : son équipe). Idempotent grâce à `dedupe_key`. */
export async function refreshDerived(user: SurveyUser): Promise<void> {
  if (user.role === 'investigator') return;
  const pool = getSurveyPool();
  if (user.role === 'survey_admin') await notifyRetention(user.id).catch(() => undefined);
  const params: unknown[] = [];
  let scope = '';
  if (user.role === 'supervisor') { params.push(user.id); scope = `AND i.supervisor_id = $1`; }
  const days = inactivityDays();
  const dayParam = `$${params.length + 1}`;
  const inactive = (await pool.query(
    `SELECT i.id, i.full_name, c.id AS campaign_id, c.name AS campaign_name
       FROM survey.campaign_assignments a
       JOIN survey.accounts i ON i.id = a.investigator_id AND i.status = 'active'
       JOIN survey.campaigns c ON c.id = a.campaign_id AND c.status = 'active'
      WHERE a.status = 'active' AND a.created_at < NOW() - (${dayParam} || ' days')::interval ${scope}
        AND NOT EXISTS (SELECT 1 FROM survey.responses r WHERE r.investigator_id = i.id AND r.campaign_id = c.id AND ${COUNTED}
                         AND r.submitted_at > NOW() - (${dayParam} || ' days')::interval)
      LIMIT 50`, [...params, String(days)])).rows;
  for (const r of inactive) {
    await notify(pool, user.id, 'inactive_investigator', `Enquêteur inactif : ${r.full_name}`, `Aucun entretien depuis ${days} jours sur « ${r.campaign_name} ».`,
      `supervision.html`, `inactive:${r.id}:${r.campaign_id}:${weekKey()}`);
  }
  const rev = (await pool.query(
    `SELECT COUNT(*)::int AS n FROM survey.responses r JOIN survey.accounts i ON i.id = r.investigator_id
      WHERE ${COUNTED} AND ${FLAGGED} AND ${HUMAN} IS NULL ${scope}`, params)).rows[0].n;
  if (rev > 0) await notify(pool, user.id, 'to_review', `${rev} entretien(s) signalé(s) à contrôler`, null, 'controle.html', `to_review:${new Date().toISOString().slice(0, 10)}`);
}

/** Conservation proche (administrateur) : campagne dont les entretiens seront supprimés sous 30 jours (une notification par campagne). */
async function notifyRetention(adminId: string): Promise<void> {
  const rows = (await getSurveyPool().query(
    `SELECT campaign_id, name, due_at FROM survey.retention_overview() WHERE responses > 0 AND due_at > NOW() AND due_at <= NOW() + INTERVAL '30 days'`)).rows;
  for (const r of rows) {
    await notify(getSurveyPool(), adminId, 'retention_due', `Suppression prévue : ${r.name}`,
      `Les entretiens seront supprimés le ${new Date(r.due_at).toISOString().slice(0, 10)}. Exportez-les avant cette date si nécessaire.`, 'conformite.html', `retention:${r.campaign_id}`);
  }
}

export async function list(user: SurveyUser, limit: number, unreadOnly: boolean) {
  await refreshDerived(user).catch(() => undefined);
  const pool = getSurveyPool();
  const items = (await pool.query(
    `SELECT id, kind, title, body, link, created_at, read_at FROM survey.notifications WHERE account_id = $1 ${unreadOnly ? 'AND read_at IS NULL' : ''} ORDER BY id DESC LIMIT $2`,
    [user.id, limit])).rows;
  const unread = (await pool.query(`SELECT COUNT(*)::int AS n FROM survey.notifications WHERE account_id = $1 AND read_at IS NULL`, [user.id])).rows[0].n;
  return { items, unread };
}

export async function markRead(user: SurveyUser, id: number | 'all'): Promise<number> {
  const r = id === 'all'
    ? await getSurveyPool().query(`UPDATE survey.notifications SET read_at = NOW() WHERE account_id = $1 AND read_at IS NULL`, [user.id])
    : await getSurveyPool().query(`UPDATE survey.notifications SET read_at = NOW() WHERE account_id = $1 AND id = $2 AND read_at IS NULL`, [user.id, id]);
  return r.rowCount || 0;
}
