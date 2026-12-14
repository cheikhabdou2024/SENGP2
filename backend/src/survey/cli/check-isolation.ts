/**
 * Commande : npm run survey:check-isolation
 * Se connecte avec SURVEY_DATABASE_URL (rôle restreint) et vérifie qu'il n'atteint pas les tables
 * de l'application. Ne lit ni n'écrit aucune donnée. Code de sortie 1 si une vérification échoue.
 */
import dotenv from 'dotenv';
import { checkIsolation } from '../migrate';

dotenv.config();

(async () => {
  const url = process.env.SURVEY_DATABASE_URL;
  if (!url) {
    console.error('SURVEY_DATABASE_URL is required.');
    process.exit(1);
  }
  const results = await checkIsolation(url);
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.check}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(failed ? `${failed} check(s) FAILED` : 'All isolation checks passed.');
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(`Isolation check failed: ${e.message}`);
  process.exit(1);
});
