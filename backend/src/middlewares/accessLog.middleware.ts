import morgan from 'morgan';
import type { Logger } from 'winston';
import defaultLogger from '../utils/logger';
import { routeLabel } from '../utils/routeLabel';

/**
 * Journal d'accès HTTP (morgan) : méthode, route sans valeur sensible, statut, durée, requestId, userId.
 * Ni adresse IP, ni user-agent, ni référent, ni en-têtes, ni query string.
 * Les sondes /health réussies ne sont pas journalisées ; les échecs le sont.
 */
export function accessLog(log: Logger = defaultLogger) {
  return morgan(
    (tokens, req, res) =>
      JSON.stringify({
        method: req.method,
        route: routeLabel(req as any),
        status: Number(tokens.status(req, res)) || 0,
        durationMs: Math.round(Number(tokens['response-time'](req, res)) || 0),
        requestId: (req as any).id,
        userId: (req as any).user?.id,
      }),
    {
      skip: (req, res) => req.url === '/health' && res.statusCode < 400,
      stream: {
        write: (line: string) => {
          try {
            const entry = JSON.parse(line);
            const level = entry.status >= 500 ? 'error' : entry.status >= 400 ? 'warn' : 'info';
            log.log(level, 'http_request', { action: 'http_request', ...entry });
          } catch {
            /* ligne illisible : ignorée plutôt que journalisée brute */
          }
        },
      },
    }
  );
}
