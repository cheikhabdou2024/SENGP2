/**
 * Commande : npm run survey:create-admin -- --email prenom@exemple.com --name "Prénom Nom"
 *
 * Crée le PREMIER compte survey_admin (il n'existe volontairement aucune route publique pour cela).
 * Le mot de passe provisoire est lu dans SURVEY_ADMIN_PASSWORD ; s'il est absent, un mot de passe
 * aléatoire est généré et affiché une seule fois dans ce terminal. Le compte devra le changer
 * à la première connexion.
 */
import crypto from 'crypto';
import dotenv from 'dotenv';
import { createAccount } from '../accounts.service';
import { closeSurveyPool } from '../db';

dotenv.config();

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

(async () => {
  const email = arg('email');
  const fullName = arg('name');
  if (!email || !fullName) {
    console.error('Usage: npm run survey:create-admin -- --email <email> --name "<full name>"');
    process.exit(1);
  }
  if (!process.env.SURVEY_DATABASE_URL) {
    console.error('SURVEY_DATABASE_URL is required.');
    process.exit(1);
  }
  const provided = process.env.SURVEY_ADMIN_PASSWORD;
  const password = provided || crypto.randomBytes(15).toString('base64url');
  const account = await createAccount({ email, full_name: fullName, role: 'survey_admin', password }, null);
  console.log(`survey_admin created: ${account.email}`);
  if (!provided) console.log(`Temporary password (shown once): ${password}`);
  await closeSurveyPool();
})().catch((e) => {
  console.error(`Could not create the account: ${e.message}`);
  process.exit(1);
});
