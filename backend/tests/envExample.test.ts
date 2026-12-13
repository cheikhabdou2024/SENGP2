import fs from 'fs';
import path from 'path';
import { surveyConfig } from '../src/survey/config';

/**
 * Garde-fou contre la récidive : `.env.example` est public (le dépôt l'est). Il ne doit contenir
 * que des exemples, jamais un vrai identifiant. Le test échoue si une ligne sensible a l'air réelle.
 */
const file = path.join(__dirname, '..', '..', '.env.example');
const SENSITIVE_KEY = /(SECRET|PASSWORD|TOKEN|ACCESS_KEY|DATABASE_URL|_SID)/;
const PLACEHOLDER = /(your|change|example|xxx|placeholder|replace|<|\.\.\.|^USER:|DBNAME|^$)/i;

function entries(): Array<[string, string]> {
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((l) => /^[A-Z][A-Z0-9_]*=/.test(l))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]);
}

describe('.env.example', () => {
  it('ne contient que des valeurs d\'exemple pour les clés sensibles', () => {
    const suspicious = entries()
      .filter(([k]) => SENSITIVE_KEY.test(k))
      .filter(([, v]) => !PLACEHOLDER.test(v))
      .map(([k]) => k); // on n'affiche que le nom de la clé, jamais la valeur
    expect(suspicious).toEqual([]);
  });

  it('une URL de base de données n\'y porte pas de mot de passe réel', () => {
    for (const [k, v] of entries().filter(([k]) => /DATABASE_URL$/.test(k))) {
      const m = /^[a-z]+:\/\/[^:]+:([^@]*)@/i.exec(v);
      if (m) expect({ key: k, placeholder: /^(PASSWORD|CHANGE_ME)$/.test(m[1]) }).toEqual({ key: k, placeholder: true });
    }
  });

  it('copié tel quel, l\'exemple du module Enquête le laisse désactivé', () => {
    const env: Record<string, string> = {};
    for (const [k, v] of entries()) env[k] = v;
    expect(surveyConfig(env as NodeJS.ProcessEnv).enabled).toBe(false);
  });
});
