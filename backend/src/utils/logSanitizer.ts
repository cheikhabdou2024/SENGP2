/**
 * Assainissement des journaux : ni données personnelles, ni secrets, ni valeurs SQL.
 * Principe : liste blanche pour les erreurs (safeError), liste noire de clés + masquage des motifs sensibles ailleurs.
 */

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;

/** Clés dont la valeur n'est jamais journalisée, à n'importe quelle profondeur. */
const SENSITIVE_KEY_RE =
  /^(pass(word)?(_hash)?|passwd|.*secret.*|.*token.*|authorization|(set-)?cookie|.*api[-_]?key.*|e-?mail|phone|msisdn|card.*|iban|cvv|otp|referer|referrer)$/i;

/** Champs des erreurs PostgreSQL qui peuvent contenir des valeurs (données personnelles, requêtes SQL). */
const PG_SENSITIVE_KEYS = new Set([
  'detail', 'where', 'query', 'parameters', 'internalQuery', 'hint', 'position', 'internalPosition', 'file', 'line', 'routine',
]);

const MAX_STRING = 2000;
const MAX_DEPTH = 4;
const MAX_ARRAY = 20;
const MAX_FRAMES = 12;

export function scrubString(value: string): string {
  return value
    .replace(JWT_RE, '[jwt]')
    .replace(BEARER_RE, 'Bearer [redacted]')
    .replace(EMAIL_RE, '[email]')
    .slice(0, MAX_STRING);
}

/** Pour une erreur PostgreSQL, le texte qui suit « : » entre guillemets reprend souvent la valeur saisie. */
function stripQuotedValues(message: string): string {
  return message.replace(/(:\s*)(["'`]).*$/s, '$1[value]');
}

function looksLikePgError(err: any): boolean {
  return !!err && typeof err === 'object' && typeof err.severity === 'string' && typeof err.code === 'string';
}

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key);
}

/** Valeur arbitraire -> valeur journalisable (profondeur et taille bornées, clés sensibles masquées). */
export function sanitizeValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return scrubString(value);
  if (value === null || typeof value !== 'object') return typeof value === 'function' ? '[function]' : value;
  if (seen.has(value as object)) return '[circular]';
  seen.add(value as object);
  if (depth >= MAX_DEPTH) return '[truncated]';
  if (value instanceof Error) return safeError(value);
  if (Array.isArray(value)) return value.slice(0, MAX_ARRAY).map(v => sanitizeValue(v, depth + 1, seen));
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (PG_SENSITIVE_KEYS.has(key)) continue;
    out[key] = isSensitiveKey(key) ? '[redacted]' : sanitizeValue(v, depth + 1, seen);
  }
  return out;
}

/**
 * Sérialiseur d'erreur à liste blanche : nom, message assaini, code (SQLSTATE ou code système), gravité,
 * contrainte et table (noms de schéma, sans valeur), frames de la pile. Jamais `detail`, `where`, `query`, paramètres.
 */
export function safeError(err: unknown): Record<string, unknown> {
  if (!err || typeof err !== 'object') {
    return { errorName: 'NonError', errorMessage: scrubString(String(err)) };
  }
  const e = err as any;
  const rawMessage = typeof e.message === 'string' ? e.message : '';
  const message = scrubString(looksLikePgError(e) ? stripQuotedValues(rawMessage) : rawMessage);
  const out: Record<string, unknown> = {
    errorName: typeof e.name === 'string' ? e.name : 'Error',
    errorMessage: message,
  };
  if (typeof e.code === 'string' && e.code.length <= 32) out.code = e.code;
  if (typeof e.severity === 'string') out.severity = e.severity;
  if (typeof e.constraint === 'string') out.constraint = e.constraint;
  if (typeof e.table === 'string') out.table = e.table;
  if (typeof e.stack === 'string') out.stack = stackFrames(e.stack);
  return out;
}

/** Garde seulement les lignes « at ... » de la pile : l'en-tête reprend le message, déjà journalisé assaini. */
export function stackFrames(stack: string): string {
  return stack
    .split('\n')
    .filter(line => /^\s+at\s/.test(line))
    .slice(0, MAX_FRAMES)
    .map(line => scrubString(line.trim()))
    .join('\n');
}
