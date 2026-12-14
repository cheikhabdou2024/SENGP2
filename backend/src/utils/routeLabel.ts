import { Request } from 'express';

/**
 * Libellé de route sans valeur sensible : le modèle de la route (`/api/v1/missions/:id`) quand Express l'a trouvé,
 * sinon le chemin dont les segments qui ressemblent à des identifiants ou des jetons sont remplacés par `:param`.
 * Ne contient jamais la query string.
 */
export function sanitizePath(path: string): string {
  return (
    path
      .split('?')[0]
      .split('/')
      .map(seg => (/^\d+$/.test(seg) || /^[0-9a-f-]{8,}$/i.test(seg) || /^[A-Za-z0-9_-]{16,}$/.test(seg) ? ':param' : seg))
      .join('/')
      .slice(0, 200) || '/'
  );
}

export function routeLabel(req: Request): string {
  const route = (req as any).route?.path;
  if (typeof route === 'string') return `${req.baseUrl || ''}${route}`;
  // originalUrl (chemin complet, monté compris) : req.path est relatif au routeur courant.
  return sanitizePath(String(req.originalUrl || req.url || req.path || '/'));
}
