import { spawnSync } from 'child_process';
import path from 'path';
import { Writable } from 'stream';
import winston from 'winston';
import { buildLogger, defaultLogToFile } from '../src/utils/logger';
import { requestContextStorage } from '../src/utils/requestContext';

const backendRoot = path.resolve(__dirname, '..');
const loggerModule = path.join(backendRoot, 'src', 'utils', 'logger').replace(/\\/g, '/');

class PgError extends Error {
  severity = 'ERROR';
  code = '23505';
  detail = 'Key (email)=(awa.diop@example.com) already exists.';
  constraint = 'users_email_key';
  table = 'users';
}

function capture() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString());
      cb();
    },
  });
  const transport = new winston.transports.Stream({ stream, format: winston.format.json() });
  const logger = buildLogger({ production: true, logToFile: false, consoleTransports: [transport] });
  const out = async () => {
    await new Promise(r => setTimeout(r, 30));
    return lines.map(l => JSON.parse(l));
  };
  return { logger, out, raw: () => lines.join('') };
}

describe('format des journaux', () => {
  it('une ligne JSON par événement, horodatage ISO 8601 UTC, service, niveau', async () => {
    const { logger, out } = capture();
    logger.info('démarrage', { action: 'boot' });
    const [entry] = await out();
    expect(entry).toMatchObject({ level: 'info', message: 'démarrage', action: 'boot', service: 'sengp-api' });
    expect(entry.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('ajoute requestId et userId du contexte de la requête, sans e-mail', async () => {
    const { logger, out } = capture();
    requestContextStorage.run({ requestId: 'req-12345678', userId: 'user-uuid-1' }, () => logger.info('auth_event', { action: 'login' }));
    const [entry] = await out();
    expect(entry).toMatchObject({ requestId: 'req-12345678', userId: 'user-uuid-1', action: 'login' });
  });
});

describe('aucune donnée sensible dans les journaux', () => {
  it('erreur PostgreSQL passée en métadonnée : ni detail, ni e-mail, ni valeur', async () => {
    const { logger, out, raw } = capture();
    logger.error('Registration error:', new PgError('duplicate key value violates unique constraint "users_email_key"'));
    const [entry] = await out();
    expect(entry).toMatchObject({ level: 'error', code: '23505', constraint: 'users_email_key', table: 'users' });
    expect(entry).not.toHaveProperty('detail');
    expect(raw()).not.toMatch(/awa\.diop|example\.com/);
  });

  it('e-mail, jeton, en-tête Authorization et cookie sont retirés des messages et des métadonnées', async () => {
    const { logger, raw } = capture();
    logger.info('User logged in: awa.diop@example.com', {
      email: 'awa.diop@example.com',
      authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln',
      headers: { cookie: 'sid=abc', 'user-agent': 'x' },
      password: 'Passw0rd!x',
      token: 'abc123',
    });
    const text = raw();
    expect(text).not.toMatch(/awa\.diop|example\.com|eyJ|sid=abc|Passw0rd|abc123/);
    expect(text).toContain('[redacted]');
  });
});

describe('fichiers de journal facultatifs', () => {
  it('actifs seulement avec LOG_TO_FILE=true ; rotation maxsize / maxFiles ; jamais par défaut en production ni en test', () => {
    expect(defaultLogToFile({ NODE_ENV: 'production' } as any)).toBe(false);
    expect(defaultLogToFile({ NODE_ENV: 'test' } as any)).toBe(false);
    expect(defaultLogToFile({ NODE_ENV: 'development' } as any)).toBe(true);
    expect(defaultLogToFile({ NODE_ENV: 'production', LOG_TO_FILE: 'true' } as any)).toBe(true);
    expect(defaultLogToFile({ NODE_ENV: 'development', LOG_TO_FILE: 'false' } as any)).toBe(false);

    const off = buildLogger({ production: true, logToFile: false });
    expect(off.transports.map(t => t.constructor.name)).toEqual(['Console']);
    off.close();

    const on = buildLogger({ production: true, logToFile: true });
    expect(on.transports.map(t => t.constructor.name)).toEqual(['Console', 'File', 'File']);
    for (const t of on.transports.filter(t => t.constructor.name === 'File') as any[]) {
      expect(t.maxsize).toBe(10 * 1024 * 1024);
      expect(t.maxFiles).toBe(5);
    }
    on.close();
  });
});

describe('console réelle en production (processus enfant)', () => {
  const run = (code: string, env: Record<string, string> = {}) =>
    spawnSync(process.execPath, ['-r', 'ts-node/register/transpile-only', '-e', code], {
      cwd: backendRoot,
      env: { ...process.env, NODE_ENV: 'production', LOG_TO_FILE: '', ...env },
      encoding: 'utf8',
      timeout: 60000,
    });

  it('écrit du JSON sur stdout (info) et sur stderr (erreurs), sans créer de fichier', () => {
    const r = run(`const l=require(${JSON.stringify(loggerModule)}).default; l.info('hello',{action:'t'}); l.error('boom awa.diop@example.com');`);
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout.trim().split('\n')[0]);
    expect(out).toMatchObject({ level: 'info', message: 'hello', action: 't' });
    const err = JSON.parse(r.stderr.trim().split('\n').filter(l => l.startsWith('{'))[0]);
    expect(err.level).toBe('error');
    expect(r.stderr).not.toContain('awa.diop');
  });

  it('erreur fatale : le message est écrit AVANT la sortie du processus (flush), même avec des tubes', () => {
    const r = run(
      `const m=require(${JSON.stringify(loggerModule)}); (async()=>{ m.default.error('fatal_event',{action:'fatal_event'}); await m.flushLogger(); process.exit(1); })();`
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('fatal_event');
  });
});
