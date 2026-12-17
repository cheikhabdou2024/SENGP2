/**
 * Journalisation JSON de SEN GP Survey, vers stdout (info) et stderr (erreurs).
 *
 * Indépendante du logger principal (aucun import de `utils/logger`) : le service Survey ne charge rien de SEN GP.
 * Seuls les champs de la liste blanche ci-dessous sont écrits ; toute autre clé est ignorée, quelle que soit la valeur.
 * Jamais d'e-mail, de nom, de téléphone, d'adresse IP, de jeton, de mot de passe, de corps de requête, de réponse au
 * questionnaire ni de message d'erreur brut.
 */
export const LOG_FIELDS = ['event', 'request_id', 'actor', 'role', 'route', 'status', 'duration_ms', 'error_category', 'bucket', 'level_hint', 'count'] as const;
type Field = (typeof LOG_FIELDS)[number];
export type LogEntry = Partial<Record<Field, string | number | boolean | null>>;

/** Catégories d'erreur contrôlées : jamais le message d'une exception. */
export const ERROR_CATEGORIES = ['db_unavailable', 'limiter_unavailable', 'config', 'internal', 'timeout'] as const;
export type ErrorCategory = (typeof ERROR_CATEGORIES)[number];

const ALLOWED = new Set<string>(LOG_FIELDS);

export function sanitizeEntry(entry: Record<string, unknown>): LogEntry {
  const out: LogEntry = {};
  for (const [k, v] of Object.entries(entry)) {
    if (!ALLOWED.has(k)) continue;
    if (v === null || typeof v === 'number' || typeof v === 'boolean') out[k as Field] = v as never;
    else if (typeof v === 'string') out[k as Field] = v.slice(0, 120);
  }
  return out;
}

type Sink = (line: string, stream: 'out' | 'err') => void;
let sink: Sink = (line, stream) => {
  (stream === 'err' ? process.stderr : process.stdout).write(line + '\n');
};

/** Pour les tests : remplace la sortie. Renvoie une fonction qui la rétablit. */
export function setLogSink(next: Sink): () => void {
  const prev = sink;
  sink = next;
  return () => {
    sink = prev;
  };
}

function write(level: 'info' | 'warn' | 'error', entry: Record<string, unknown>): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, service: 'sengp-survey', ...sanitizeEntry(entry) });
  sink(line, level === 'info' ? 'out' : 'err');
}

export const log = {
  info: (entry: Record<string, unknown>) => write('info', entry),
  warn: (entry: Record<string, unknown>) => write('warn', entry),
  error: (entry: Record<string, unknown>) => write('error', entry),
};

/** Référence pseudonymisée d'un compte : 12 premiers caractères hexadécimaux d'un hachage, jamais l'identifiant lui-même. */
export function actorRef(hmacHex: string): string {
  return hmacHex.slice(0, 12);
}
