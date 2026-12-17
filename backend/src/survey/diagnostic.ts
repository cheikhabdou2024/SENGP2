/**
 * DIAGNOSTIC TEMPORAIRE du nombre de sauts de proxy (image A uniquement). Ce fichier est SUPPRIMÉ de l'image finale (image B) par le
 * Dockerfile, et la CI vérifie son absence. Il n'écrit aucune adresse IP ni valeur brute d'en-tête X-Forwarded-For : seulement des
 * booléens et un nombre d'entrées.
 *
 * Protocole : l'opérateur calcule HORS DU SERVICE, avec le jeton temporaire T, HMAC-SHA-256(T, <son adresse publique>) et l'envoie dans
 * `X-Diag-Expect` (et, pour le test falsifié, HMAC(T, <adresse falsifiée>) dans `X-Diag-Spoof`). Le service compare à ses candidats
 * (adresse de la socket, entrées de X-Forwarded-For) pour 0, 1 et 2 sauts. Réponse : 204 vide. Jeton à usage unique.
 */
import crypto from 'crypto';
import express, { Application } from 'express';

const unmapped = (a: string) => a.replace(/^::ffff:/i, '').trim();
const mac = (token: string, ip: string) => crypto.createHmac('sha256', token).update(unmapped(ip), 'utf8').digest();

function sameMac(expectHex: string | undefined, actual: Buffer): boolean {
  if (!expectHex || !/^[0-9a-f]{64}$/i.test(expectHex)) return false;
  return crypto.timingSafeEqual(Buffer.from(expectHex, 'hex'), actual);
}

function tokenOk(given: string | undefined, token: string): boolean {
  if (!given) return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(token).digest();
  return crypto.timingSafeEqual(a, b);
}

export function createDiagnosticApp(token: string): Application {
  const app = express();
  app.disable('x-powered-by');
  // Jamais de confiance de proxy ici : on lit la socket et l'en-tête bruts, et on ne publie que des comparaisons.
  let used = false;
  app.get('/api/v1/survey/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });
  app.get('/api/v1/survey/_proxy-diagnostic', (req, res) => {
    if (used || !tokenOk(req.header('x-diag-token'), token)) return void res.status(404).json({ success: false, error: 'Not found' });
    used = true;
    const socket = unmapped(req.socket.remoteAddress || '');
    const xff = (req.header('x-forwarded-for') || '').split(',').map((s) => s.trim()).filter(Boolean);
    const candidate = (hops: number): string | null => (hops === 0 ? socket : xff.length >= hops ? xff[xff.length - hops] : null);
    const result: Record<string, boolean | number> = { xff_entries: xff.length };
    for (const hops of [0, 1, 2]) {
      const c = candidate(hops);
      result[`match_${hops}`] = c !== null && sameMac(req.header('x-diag-expect'), mac(token, c));
      result[`spoof_match_${hops}`] = c !== null && sameMac(req.header('x-diag-spoof'), mac(token, c));
    }
    result.socket_private = /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|f[cd])/i.test(socket);
    process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), service: 'sengp-survey', event: 'proxy_diagnostic', ...result }) + '\n');
    res.status(204).end();
  });
  app.use((_req, res) => {
    res.status(404).json({ success: false, error: 'Not found', message: 'Not found' });
  });
  return app;
}

/** Nom d'export neutre : le fichier serveur de l'image finale ne doit contenir AUCUN nom propre au diagnostic. */
export const create = createDiagnosticApp;
