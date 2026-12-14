import winston from 'winston';
import { getRequestContext } from './requestContext';
import { sanitizeValue, scrubString, stackFrames, isSensitiveKey } from './logSanitizer';

/**
 * Journalisation :
 *  - la console (stdout, erreurs sur stderr) est TOUJOURS active : App Runner la transmet à CloudWatch ;
 *  - en production : JSON, une ligne par événement, horodatage ISO 8601 UTC ;
 *  - les fichiers (logs/error.log, logs/combined.log) sont facultatifs : actifs seulement si LOG_TO_FILE=true
 *    (ou, sans LOG_TO_FILE, hors production et hors test), avec rotation (maxsize / maxFiles) ;
 *  - aucune donnée personnelle ni secret : e-mails, jetons, mots de passe, en-têtes sensibles et champs PostgreSQL
 *    qui portent des valeurs sont retirés par le format `sanitize` ci-dessous.
 */

const PG_SENSITIVE_PROPS = ['detail', 'where', 'query', 'parameters', 'internalQuery', 'hint', 'position', 'internalPosition', 'file', 'line', 'routine'];

/** Ajoute requestId / userId du contexte de la requête et assainit chaque entrée. */
const sanitize = winston.format(info => {
  const ctx = getRequestContext();
  if (ctx) {
    if (info.requestId === undefined) info.requestId = ctx.requestId;
    if (ctx.userId && info.userId === undefined) info.userId = ctx.userId;
  }

  // Erreur passée comme métadonnée (logger.error('msg', err)) : winston recopie ses propriétés dans `info`.
  const isPgLike = typeof info.severity === 'string' && typeof info.code === 'string';
  for (const prop of PG_SENSITIVE_PROPS) delete (info as Record<string, unknown>)[prop];
  if (typeof info.stack === 'string') info.stack = stackFrames(info.stack);

  if (typeof info.message === 'string') {
    const message = isPgLike ? info.message.replace(/(:\s*)(["'`]).*$/s, '$1[value]') : info.message;
    info.message = scrubString(message);
  }

  for (const key of Object.keys(info)) {
    if (key === 'level' || key === 'message' || key === 'stack' || key === 'timestamp') continue;
    const value = (info as Record<string, unknown>)[key];
    (info as Record<string, unknown>)[key] = isSensitiveKey(key) ? '[redacted]' : sanitizeValue(value);
  }
  return info;
});

export interface LoggerOptions {
  level?: string;
  production?: boolean;
  logToFile?: boolean;
  /** Pour les tests : remplace la console par des transports fournis (le format reste identique). */
  consoleTransports?: winston.transport[];
}

export function defaultLogToFile(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.LOG_TO_FILE !== undefined && env.LOG_TO_FILE !== '') return env.LOG_TO_FILE === 'true';
  return env.NODE_ENV !== 'production' && env.NODE_ENV !== 'test';
}

export function buildLogger(options: LoggerOptions = {}): winston.Logger {
  const production = options.production ?? process.env.NODE_ENV === 'production';
  const logToFile = options.logToFile ?? defaultLogToFile();

  const base = winston.format.combine(
    winston.format.timestamp(), // ISO 8601, UTC (ex. 2026-12-14T05:30:00.000Z)
    winston.format.errors({ stack: true }),
    winston.format.splat(),
    sanitize()
  );

  const transports: winston.transport[] = options.consoleTransports ?? [
    new winston.transports.Console({
      stderrLevels: ['error'],
      format: production
        ? winston.format.json()
        : winston.format.combine(
            winston.format.colorize(),
            winston.format.printf(({ timestamp, level, message, ...rest }) => {
              return `${timestamp} [${level}]: ${message} ${Object.keys(rest).length ? JSON.stringify(rest) : ''}`;
            })
          ),
    }),
  ];

  if (logToFile) {
    const rotation = { maxsize: 10 * 1024 * 1024, maxFiles: 5, tailable: true };
    transports.push(
      new winston.transports.File({ filename: 'logs/error.log', level: 'error', format: winston.format.json(), ...rotation }),
      new winston.transports.File({ filename: 'logs/combined.log', format: winston.format.json(), ...rotation })
    );
  }

  return winston.createLogger({
    level: options.level ?? process.env.LOG_LEVEL ?? 'info',
    format: base,
    defaultMeta: { service: 'sengp-api' },
    transports,
  });
}

const logger = buildLogger();

/**
 * Vide les transports avant de quitter le processus (erreur fatale) : attend la fin du logger puis le vidage de
 * stdout et stderr, avec un délai maximal. À appeler juste avant process.exit ; le logger n'est plus utilisable ensuite.
 */
export function flushLogger(target: winston.Logger = logger, timeoutMs = 2000): Promise<void> {
  return new Promise<void>(resolve => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      let pending = 2;
      const one = () => {
        if (--pending === 0) resolve();
      };
      process.stdout.write('', one);
      process.stderr.write('', one);
    };
    const timer = setTimeout(finish, timeoutMs);
    target.once('finish', finish);
    target.end();
  });
}

export default logger;
