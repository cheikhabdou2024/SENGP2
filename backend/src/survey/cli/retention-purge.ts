/**
 * Commande : npm run survey:retention-purge [-- --apply]
 * Sans --apply : AFFICHE seulement les campagnes dont la conservation (24 mois après la clôture) est échue ou proche, sans rien supprimer.
 * Avec --apply : exécute la même purge que la tâche automatique du service (utile après une restauration de sauvegarde, AVANT de rouvrir les accès).
 * Utilise SURVEY_ERASURE_DATABASE_URL (rôle d'effacement). N'affiche aucune donnée de répondant.
 */
import { Client } from 'pg';
import dotenv from 'dotenv';
import { buildClientConfig, tlsOptionsFromEnv } from '../db';
import { ROLE_ERASURE } from '../config';
import { retentionState } from '../retention.service';

dotenv.config();

(async () => {
  const url = process.env.SURVEY_ERASURE_DATABASE_URL;
  if (!url) {
    console.error('Usage: npm run survey:retention-purge [-- --apply]   (SURVEY_ERASURE_DATABASE_URL required)');
    process.exit(1);
  }
  const apply = process.argv.includes('--apply');
  const client = new Client(buildClientConfig(url, tlsOptionsFromEnv()));
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${ROLE_ERASURE}`);
    const rows = (await client.query(`SELECT campaign_id, name, closed_at, due_at, responses::int AS responses FROM survey.retention_overview()`)).rows;
    for (const r of rows) {
      const s = retentionState(new Date(r.due_at), r.responses);
      console.log(JSON.stringify({ campaign_id: r.campaign_id, name: r.name, due_at: new Date(r.due_at).toISOString().slice(0, 10), responses: r.responses, state: s.state }));
    }
    await client.query('ROLLBACK');
    if (!apply) {
      console.log(JSON.stringify({ mode: 'dry-run', purged: 0 }));
      return;
    }
    let total = 0;
    for (let i = 0; i < 100; i++) {
      await client.query('BEGIN');
      await client.query(`SET LOCAL ROLE ${ROLE_ERASURE}`);
      const n = (await client.query(`SELECT survey.retention_purge(1000) AS n`)).rows[0].n as number;
      await client.query('COMMIT');
      total += n;
      if (n === 0) break;
    }
    console.log(JSON.stringify({ mode: 'apply', responses_removed: total }));
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    await client.end();
  }
})().catch((e) => {
  console.error(`Retention purge failed: ${(e as Error).message}`);
  process.exitCode = 1;
});
