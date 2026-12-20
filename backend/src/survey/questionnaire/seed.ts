import { isDeepStrictEqual } from 'util';
import { Pool } from 'pg';
import v1 from './v1.json';
import { checkDefinition, QuestionnaireDefinition } from './engine';
import { publicationPrerequisitesMissing } from '../collection';

export const QUESTIONNAIRE_V1 = v1 as unknown as QuestionnaireDefinition;

export interface SeedResult {
  campaignId: string;
  questionnaireId: string;
  version: number;
  created: boolean;
}

/** Publication refusée : un prérequis de collecte manque. Rien n'a été écrit. */
export class PublicationBlockedError extends Error {
  constructor(public missing: string[]) {
    super(`Publication refused, missing prerequisites: ${missing.join('; ')}`);
  }
}

export interface PublicationContext {
  env: NodeJS.ProcessEnv;
  /** Un registre d'effacement a été désigné (--ledger-table ou --ledger-file). */
  ledgerConfigured: boolean;
}

/**
 * Publication GARDÉE (seule entrée utilisée par la CLI) : refuse, avant toute écriture, de publier ou d'activer un questionnaire tant que les
 * prérequis de collecte ne sont pas réunis (clé d'effacement valide, confirmation juridique, registre désigné).
 */
export async function seedQuestionnaire(pool: Pool, def: QuestionnaireDefinition, ctx: PublicationContext): Promise<SeedResult> {
  const missing = publicationPrerequisitesMissing(ctx.env, ctx.ledgerConfigured);
  if (missing.length) throw new PublicationBlockedError(missing);
  return seedQuestionnaireUnchecked(pool, def);
}

/**
 * Enregistre la version 1 du questionnaire (et sa campagne) dans le schéma survey.
 * Idempotent. Une version publiée est IMMUABLE : si la base contient déjà une version 1 différente
 * du fichier, la commande échoue (il faut créer une version 2, pas modifier la 1).
 */
export async function seedQuestionnaireUnchecked(pool: Pool, def: QuestionnaireDefinition = QUESTIONNAIRE_V1): Promise<SeedResult> {
  const problems = checkDefinition(def);
  if (problems.length) throw new Error(`Invalid questionnaire definition: ${problems.join('; ')}`);
  try {
    return await seedOnce(pool, def);
  } catch (e) {
    // Deux exécutions simultanées : la seconde heurte l'unicité (nom de campagne ou version). Elle recommence une fois et
    // trouve alors ce que la première a validé (aucun doublon, jamais deux campagnes de même nom).
    if ((e as { code?: string }).code === '23505') return seedOnce(pool, def);
    throw e;
  }
}

async function seedOnce(pool: Pool, def: QuestionnaireDefinition): Promise<SeedResult> {

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Même règle de nom que partout ailleurs : casse et accents ignorés.
    let campaign = (await client.query(`SELECT id FROM survey.campaigns WHERE survey.fold_text(name) = survey.fold_text($1)`, [def.campaign_name])).rows[0];
    const createdCampaign = !campaign;
    if (!campaign) {
      // Créée en brouillon : elle devient « en cours » plus bas, une fois son questionnaire associé (et seulement si aucune autre ne l'est).
      campaign = (
        await client.query(`INSERT INTO survey.campaigns (name, status) VALUES ($1, 'draft') RETURNING id`, [def.campaign_name])
      ).rows[0];
    }
    const existing = (
      await client.query(`SELECT id, definition FROM survey.questionnaires WHERE campaign_id = $1 AND version = $2`, [campaign.id, def.version])
    ).rows[0];
    if (existing) {
      if (!isDeepStrictEqual(existing.definition, JSON.parse(JSON.stringify(def)))) {
        throw new Error(`Questionnaire version ${def.version} already exists with a different content: published versions are immutable, create version ${def.version + 1}`);
      }
      await client.query('COMMIT');
      return { campaignId: campaign.id, questionnaireId: existing.id, version: def.version, created: false };
    }
    const q = (
      await client.query(
        `INSERT INTO survey.questionnaires (campaign_id, version, status, definition, family_key) VALUES ($1, $2, 'published', $3,
           CASE WHEN EXISTS (SELECT 1 FROM survey.questionnaires WHERE family_key = left($4, 60) AND version = $2) THEN NULL ELSE left($4, 60) END) RETURNING id`,
        [campaign.id, def.version, JSON.stringify(def), def.key]
      )
    ).rows[0];
    // Première version publiée de cette campagne : elle y est associée (les versions suivantes ne remplacent jamais
    // l'association d'une campagne existante). On ne démarre la campagne que si aucune autre n'est en cours.
    const linked = await client.query(
      `UPDATE survey.campaigns SET questionnaire_id = $2, questionnaire_version = $3 WHERE id = $1 AND questionnaire_id IS NULL AND status = 'draft' RETURNING id`,
      [campaign.id, q.id, def.version]
    );
    // On ne démarre que la campagne CRÉÉE par cette exécution : une campagne préexistante (créée par un administrateur)
    // reçoit son questionnaire mais garde son statut.
    if (linked.rowCount && createdCampaign) {
      const busy = await client.query(`SELECT 1 FROM survey.campaigns WHERE status = 'active' AND id <> $1 LIMIT 1`, [campaign.id]);
      if (!busy.rowCount) await client.query(`UPDATE survey.campaigns SET status = 'active' WHERE id = $1`, [campaign.id]);
    }
    await client.query('COMMIT');
    return { campaignId: campaign.id, questionnaireId: q.id, version: def.version, created: true };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}
