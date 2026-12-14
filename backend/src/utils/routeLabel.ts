import { Request } from 'express';

/**
 * Libellé de route sans valeur sensible : le modèle de la route (`/api/v1/missions/:id`) quand Express l'a trouvé,
 * sinon le chemin dans lequel SEUL un segment qui ressemble à un mot de route (minuscules, éventuellement séparées par
 * `-` ou `_`, 24 caractères au plus) ou à une version (`v1`) est conservé ; tout autre segment (chiffres, majuscules,
 * mélange lettres/chiffres, identifiant, jeton, trop long) devient `:param`. Au plus 8 segments. Jamais de query string.
 */
// Limite connue : un segment tout en minuscules (éventuellement avec - ou _), comme `reset-token` ou `secret_code`, est
// indistinguable d'un nom de route statique et reste visible dans un chemin non résolu. Seule une liste blanche stricte des
// segments statiques connus lèverait cette ambiguïté.
const WORD_SEGMENT_RE = /^(?:v\d{1,2}|[a-z]+(?:[-_][a-z]+)*)$/;
const MAX_SEGMENTS = 8;

export function sanitizePath(path: string): string {
  const segments = path.split('?')[0].split('#')[0].split('/').filter(s => s !== '');
  const kept = segments.slice(0, MAX_SEGMENTS).map(seg => (seg.length <= 24 && WORD_SEGMENT_RE.test(seg) ? seg : ':param'));
  if (segments.length > MAX_SEGMENTS) kept.push('...');
  return '/' + kept.join('/');
}

export function routeLabel(req: Request): string {
  const route = (req as any).route?.path;
  if (typeof route === 'string') {
    // `route` est un modèle (`/:id`) : sûr. `baseUrl`, lui, est le chemin CONCRET du montage : si un routeur est monté
    // sous un chemin dynamique (`app.use('/users/:id', router)`), il contient la valeur réelle, donc il est assaini.
    const base = req.baseUrl ? sanitizePath(req.baseUrl) : '';
    return `${base === '/' ? '' : base}${route}`;
  }
  // originalUrl (chemin complet, monté compris) : req.path est relatif au routeur courant.
  return sanitizePath(String(req.originalUrl || req.url || req.path || '/'));
}
