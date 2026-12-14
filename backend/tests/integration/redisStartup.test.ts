import { ChildProcess, spawn } from 'child_process';
import net from 'net';
import path from 'path';
import http from 'http';

/**
 * Démarrage RÉEL de src/server.ts (processus fils, vraie base de test) selon l'état de Redis.
 * Dans tous les cas, le serveur doit écouter et répondre sur /health ; l'état de Redis est journalisé.
 * (Les journaux sont lus sur la sortie standard du fils : avant la PR de journalisation JSON, `main`
 * les écrit aussi sur la console hors production ; la recherche porte sur le nom de l'événement.)
 */
const BACKEND_DIR = path.resolve(__dirname, '..', '..');
const TS_NODE = path.join(BACKEND_DIR, 'node_modules', 'ts-node', 'dist', 'bin.js');
const START_BUDGET_MS = 10_000; // /health doit répondre moins de 10 s après la fin de l'initialisation de la base

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

function fakeRedis() {
  const sockets = new Set<net.Socket>();
  let total = 0;
  const server = net.createServer((s) => {
    total += 1;
    sockets.add(s);
    s.on('data', (d) => s.write('+OK\r\n'.repeat((d.toString().match(/^\*\d+\r$/gm) || []).length || 1)));
    s.on('error', () => undefined);
    s.on('close', () => sockets.delete(s));
  });
  return new Promise<{ port: number; connections: () => number; dropAll: () => void; close: () => void }>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      port: (server.address() as net.AddressInfo).port,
      connections: () => total,
      dropAll: () => sockets.forEach((s) => s.destroy()),
      close: () => { sockets.forEach((s) => s.destroy()); server.close(); },
    }));
  });
}

function getHealth(port: number): Promise<number> {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 1000 }, (res) => {
      res.resume();
      resolve(res.statusCode || 0);
    });
    req.on('error', () => resolve(0));
    req.on('timeout', () => { req.destroy(); resolve(0); });
  });
}

interface Running { child: ChildProcess; output: () => string; port: number; startedAt: number }

let running: Running | undefined;

function startServer(extraEnv: Record<string, string | undefined>): Running {
  const port = (global as { __port?: number }).__port as number;
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port), TS_NODE_TRANSPILE_ONLY: 'true' };
  delete env.REDIS_HOST; delete env.REDIS_PORT; delete env.REDIS_PASSWORD; delete env.REDIS_CONNECT_TIMEOUT_MS;
  for (const [k, v] of Object.entries(extraEnv)) { if (v !== undefined) env[k] = v; }
  const child = spawn(process.execPath, [TS_NODE, 'src/server.ts'], { cwd: BACKEND_DIR, env });
  let out = '';
  child.stdout.on('data', (d) => { out += d.toString(); });
  child.stderr.on('data', (d) => { out += d.toString(); });
  return { child, output: () => out, port, startedAt: Date.now() };
}

/** Attend /health = 200 ; renvoie la durée écoulée depuis l'événement Redis (ou le démarrage si absent). */
async function waitHealthy(r: Running, redisEvent: string): Promise<number> {
  let eventAt: number | undefined;
  const deadline = Date.now() + 60_000; // compilation ts-node + base : marge large, le budget strict porte sur Redis
  while (Date.now() < deadline) {
    if (r.child.exitCode !== null) throw new Error(`le serveur s'est arrêté (code ${r.child.exitCode}) :\n${r.output()}`);
    if (eventAt === undefined && r.output().includes(redisEvent)) eventAt = Date.now();
    if ((await getHealth(r.port)) === 200) {
      if (eventAt === undefined) eventAt = Date.now();
      return Date.now() - eventAt;
    }
    await new Promise((res) => setTimeout(res, 150));
  }
  throw new Error(`/health n'a pas répondu :\n${r.output()}`);
}

async function stop(r: Running | undefined) {
  if (!r || r.child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    r.child.once('exit', () => resolve());
    r.child.kill();
    setTimeout(() => { r.child.kill('SIGKILL'); resolve(); }, 3000);
  });
}

beforeEach(async () => { (global as { __port?: number }).__port = await freePort(); });
afterEach(async () => { await stop(running); running = undefined; });

jest.setTimeout(90_000);

describe('démarrage réel du serveur selon Redis', () => {
  it('REDIS_HOST absent : aucune connexion, redis_disabled, /health répond', async () => {
    const fake = await fakeRedis();
    try {
      running = startServer({ REDIS_PORT: String(fake.port) });
      const sinceEvent = await waitHealthy(running, 'redis_disabled');
      expect(sinceEvent).toBeLessThan(START_BUDGET_MS);
      expect(running.output()).toContain('redis_disabled');
      expect(fake.connections()).toBe(0);
    } finally { fake.close(); }
  });

  it('Redis disponible : redis_connected, /health répond', async () => {
    const fake = await fakeRedis();
    try {
      running = startServer({ REDIS_HOST: '127.0.0.1', REDIS_PORT: String(fake.port) });
      const sinceEvent = await waitHealthy(running, 'redis_connected');
      expect(sinceEvent).toBeLessThan(START_BUDGET_MS);
      expect(running.output()).toContain('redis_connected');
      expect(fake.connections()).toBe(1);
    } finally { fake.close(); }
  });

  it('Redis refusé : redis_unavailable, /health répond, aucun mot de passe journalisé', async () => {
    const closed = await freePort();
    running = startServer({ REDIS_HOST: '127.0.0.1', REDIS_PORT: String(closed), REDIS_PASSWORD: 'motdepasse-secret-xyz' });
    const sinceEvent = await waitHealthy(running, 'redis_unavailable');
    expect(sinceEvent).toBeLessThan(START_BUDGET_MS);
    expect(running.output()).toContain('redis_unavailable');
    expect(running.output()).toContain('ECONNREFUSED');
    expect(running.output()).not.toContain('motdepasse-secret-xyz');
  });

  it('hôte qui ne répond pas : délai borné (REDIS_CONNECT_TIMEOUT_MS), /health répond', async () => {
    running = startServer({ REDIS_HOST: '10.255.255.1', REDIS_CONNECT_TIMEOUT_MS: '500' });
    const sinceEvent = await waitHealthy(running, 'redis_unavailable');
    expect(sinceEvent).toBeLessThan(START_BUDGET_MS);
    expect(running.output()).toContain('redis_unavailable');
  });

  it('coupure de Redis après le démarrage : le serveur reste en vie et ne se reconnecte pas', async () => {
    const fake = await fakeRedis();
    try {
      running = startServer({ REDIS_HOST: '127.0.0.1', REDIS_PORT: String(fake.port) });
      await waitHealthy(running, 'redis_connected');
      fake.dropAll();
      await new Promise((res) => setTimeout(res, 1500));
      expect(running.child.exitCode).toBeNull();
      expect(await getHealth(running.port)).toBe(200);
      expect(fake.connections()).toBe(1);
    } finally { fake.close(); }
  });
});
