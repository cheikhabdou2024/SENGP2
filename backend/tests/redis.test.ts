import net from 'net';

// Le logger réel écrit dans des fichiers : on le remplace pour inspecter les événements journalisés.
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../src/utils/logger', () => ({ __esModule: true, default: mockLogger }));

import * as redisModule from '../src/config/redis';
import { connectRedis, resolveConnectTimeoutMs, toLoggableErrorCode, DEFAULT_REDIS_CONNECT_TIMEOUT_MS } from '../src/config/redis';

/** Faux serveur RESP : accepte les connexions et répond +OK à chaque commande. */
function startFakeRedis(): Promise<{ port: number; connections: () => number; dropAll: () => void; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  let total = 0;
  const server = net.createServer((s) => {
    total += 1;
    sockets.add(s);
    s.on('data', (d) => {
      // Une réponse par commande reçue (le client en pipeline deux CLIENT SETINFO à la connexion).
      const commands = (d.toString().match(/^\*\d+\r$/gm) || []).length || 1;
      s.write('+OK\r\n'.repeat(commands));
    });
    s.on('error', () => undefined);
    s.on('close', () => sockets.delete(s));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as net.AddressInfo).port,
        connections: () => total,
        dropAll: () => sockets.forEach((s) => s.destroy()),
        // Laisse le client observer la fermeture (redis_connection_lost légitime) avant la fin du test.
        close: () => new Promise<void>((r) => {
          sockets.forEach((s) => s.destroy());
          server.close(() => setTimeout(r, 100));
        }),
      });
    });
  });
}

/** Port local fermé : on réserve un port libre puis on le libère. */
function closedPort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

const savedEnv = { ...process.env };
const events = (fn: jest.Mock) => fn.mock.calls.map((c) => c[0]);
const allLoggedText = () => JSON.stringify([
  ...mockLogger.info.mock.calls, ...mockLogger.warn.mock.calls, ...mockLogger.error.mock.calls,
]);

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.REDIS_HOST;
  delete process.env.REDIS_PORT;
  delete process.env.REDIS_PASSWORD;
  delete process.env.REDIS_DB;
  delete process.env.REDIS_CONNECT_TIMEOUT_MS;
});
afterAll(() => { process.env = savedEnv; });

describe('interface publique', () => {
  it('n\'exporte aucun client Redis ni export par défaut', () => {
    expect((redisModule as Record<string, unknown>).default).toBeUndefined();
    expect(Object.keys(redisModule)).not.toContain('redisClient');
    expect(typeof redisModule.connectRedis).toBe('function');
  });
});

describe('resolveConnectTimeoutMs', () => {
  it('vaut 2000 ms par défaut', () => {
    expect(DEFAULT_REDIS_CONNECT_TIMEOUT_MS).toBe(2000);
    expect(resolveConnectTimeoutMs(undefined)).toBe(2000);
  });
  it('accepte un entier strictement positif', () => {
    expect(resolveConnectTimeoutMs('250')).toBe(250);
    expect(resolveConnectTimeoutMs(' 1500 ')).toBe(1500);
  });
  it.each(['', 'abc', '0', '-5', '-0', '1.5', '12ms', 'NaN', 'Infinity', '1e3', '99999999999999999999'])(
    'retombe sur 2000 pour la valeur invalide %p', (raw) => {
      expect(resolveConnectTimeoutMs(raw)).toBe(2000);
    });
});

describe('toLoggableErrorCode', () => {
  it('ne laisse passer que les codes autorisés', () => {
    for (const code of ['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNRESET']) {
      expect(toLoggableErrorCode({ code })).toBe(code);
    }
    expect(toLoggableErrorCode({ code: 'EACCES' })).toBe('UNKNOWN');
    expect(toLoggableErrorCode(new Error('redis://:motdepasse@10.0.0.1:6379 refused'))).toBe('UNKNOWN');
    expect(toLoggableErrorCode(null)).toBe('UNKNOWN');
    expect(toLoggableErrorCode(undefined)).toBe('UNKNOWN');
  });
  it('traduit ConnectionTimeoutError en ETIMEDOUT', () => {
    const err = new Error('Connection timeout');
    err.name = 'ConnectionTimeoutError';
    expect(toLoggableErrorCode(err)).toBe('ETIMEDOUT');
  });
});

describe('connectRedis', () => {
  it('REDIS_HOST absent : aucune connexion, redis_disabled, renvoie false', async () => {
    const fake = await startFakeRedis();
    process.env.REDIS_PORT = String(fake.port); // même si un port est défini, sans hôte rien n'est tenté
    try {
      await expect(connectRedis()).resolves.toBe(false);
      await new Promise((r) => setTimeout(r, 150));
      expect(fake.connections()).toBe(0);
      expect(events(mockLogger.info)).toEqual(['redis_disabled']);
      expect(mockLogger.warn).not.toHaveBeenCalled();
    } finally { await fake.close(); }
  });

  it('REDIS_HOST vide ou blanc est traité comme absent', async () => {
    process.env.REDIS_HOST = '   ';
    await expect(connectRedis()).resolves.toBe(false);
    expect(events(mockLogger.info)).toEqual(['redis_disabled']);
  });

  it('Redis disponible : redis_connected, renvoie true', async () => {
    const fake = await startFakeRedis();
    process.env.REDIS_HOST = '127.0.0.1';
    process.env.REDIS_PORT = String(fake.port);
    try {
      await expect(connectRedis()).resolves.toBe(true);
      expect(events(mockLogger.info)).toEqual(['redis_connected']);
      expect(mockLogger.warn).not.toHaveBeenCalled();
    } finally { await fake.close(); }
  });

  it('Redis refusé : redis_unavailable (ECONNREFUSED) une seule fois, rapide, sans lever', async () => {
    process.env.REDIS_HOST = '127.0.0.1';
    process.env.REDIS_PORT = String(await closedPort());
    const t0 = Date.now();
    await expect(connectRedis()).resolves.toBe(false);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
    expect(mockLogger.warn).toHaveBeenCalledWith('redis_unavailable', { event: 'redis_unavailable', code: 'ECONNREFUSED' });
    await new Promise((r) => setTimeout(r, 300)); // aucun journal tardif ni reconnexion
    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
  });

  it('hôte qui ne répond pas : délai borné par REDIS_CONNECT_TIMEOUT_MS, renvoie false', async () => {
    process.env.REDIS_HOST = '10.255.255.1'; // adresse non routable
    process.env.REDIS_PORT = '6379';
    process.env.REDIS_CONNECT_TIMEOUT_MS = '250';
    const t0 = Date.now();
    await expect(connectRedis()).resolves.toBe(false);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
    const [name, meta] = mockLogger.warn.mock.calls[0];
    expect(name).toBe('redis_unavailable');
    expect(['ETIMEDOUT', 'ECONNREFUSED', 'UNKNOWN', 'ENOTFOUND', 'ECONNRESET']).toContain(meta.code);
  });

  it('une valeur invalide de REDIS_CONNECT_TIMEOUT_MS ne casse pas la connexion', async () => {
    const fake = await startFakeRedis();
    process.env.REDIS_HOST = '127.0.0.1';
    process.env.REDIS_PORT = String(fake.port);
    process.env.REDIS_CONNECT_TIMEOUT_MS = '-1';
    try {
      await expect(connectRedis()).resolves.toBe(true);
    } finally { await fake.close(); }
  });

  it('coupure après connexion : le processus survit, un seul événement, aucune reconnexion', async () => {
    const fake = await startFakeRedis();
    process.env.REDIS_HOST = '127.0.0.1';
    process.env.REDIS_PORT = String(fake.port);
    const uncaught = jest.fn();
    process.on('uncaughtException', uncaught);
    try {
      await expect(connectRedis()).resolves.toBe(true);
      expect(fake.connections()).toBe(1);
      fake.dropAll();
      await new Promise((r) => setTimeout(r, 800));
      expect(uncaught).not.toHaveBeenCalled();
      expect(fake.connections()).toBe(1); // pas de reconnexion automatique
        const lost = mockLogger.warn.mock.calls.filter((c) => c[0] === 'redis_connection_lost');
      expect(lost.length).toBeLessThanOrEqual(1);
      expect(mockLogger.warn.mock.calls.filter((c) => c[0] === 'redis_unavailable')).toHaveLength(0);
    } finally {
      process.off('uncaughtException', uncaught);
      await fake.close();
    }
  });

  it('ne journalise ni mot de passe, ni hôte, ni message d\'erreur', async () => {
    process.env.REDIS_HOST = '127.0.0.1';
    process.env.REDIS_PORT = String(await closedPort());
    process.env.REDIS_PASSWORD = 'motdepasse-secret-xyz';
    await connectRedis();
    const text = allLoggedText();
    expect(text).not.toContain('motdepasse-secret-xyz');
    expect(text).not.toContain('127.0.0.1');
    expect(text).not.toMatch(/connect ECONNREFUSED/);
  });
});
