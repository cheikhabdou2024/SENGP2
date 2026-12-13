import { resolveAllowedOrigins, isOriginAllowed } from '../src/config/cors';

describe('resolveAllowedOrigins', () => {
  it('en production sans FRONTEND_URL, n\'autorise jamais "tout le monde"', () => {
    const allowed = resolveAllowedOrigins(undefined, 'production');
    expect(allowed).not.toContain('*');
    expect(isOriginAllowed('https://sengp.vercel.app', allowed)).toBe(true);
    expect(isOriginAllowed('https://www.sengp.co', allowed)).toBe(true);
    expect(isOriginAllowed('https://enquete.sengp.co', allowed)).toBe(true);
    expect(isOriginAllowed('https://campagne.sengp.co', allowed)).toBe(true);
    expect(isOriginAllowed('https://evil.example', allowed)).toBe(false);
  });

  it('la liste par défaut de production est exactement celle attendue : aucune origine existante supprimée, une seule ajoutée (campagne.sengp.co)', () => {
    expect(resolveAllowedOrigins(undefined, 'production')).toEqual([
      'https://sengp.vercel.app',
      'https://www.sengp.co',
      'https://sengp.co',
      'https://enquete.sengp.co',
      'https://campagne.sengp.co',
      'https://localhost',
      'http://localhost',
      'capacitor://localhost',
      'ionic://localhost',
    ]);
  });

  it('campagne.sengp.co : correspondance exacte seulement (pas de http, de suffixe, de sous-domaine ni de port)', () => {
    const allowed = resolveAllowedOrigins(undefined, 'production');
    for (const bad of [
      'http://campagne.sengp.co',
      'https://campagne.sengp.co.evil.example',
      'https://evil.campagne.sengp.co',
      'https://campagne.sengp.co:8443',
      'https://xcampagne.sengp.co',
      'https://campagne.sengp.com',
    ]) {
      expect(isOriginAllowed(bad, allowed)).toBe(false);
    }
  });

  it('un autre sous-domaine de sengp.co n\'est pas autorisé implicitement (le joker DNS ne vaut pas autorisation CORS)', () => {
    const allowed = resolveAllowedOrigins(undefined, 'production');
    expect(isOriginAllowed('https://admin.sengp.co', allowed)).toBe(false);
    expect(isOriginAllowed('https://autre.sengp.co', allowed)).toBe(false);
  });

  it('autorise toujours les webviews des applications natives', () => {
    const allowed = resolveAllowedOrigins('https://app.example', 'production');
    expect(isOriginAllowed('https://localhost', allowed)).toBe(true);
    expect(isOriginAllowed('capacitor://localhost', allowed)).toBe(true);
  });

  it('FRONTEND_URL remplace la liste par défaut, espaces et "/" final ignorés', () => {
    const allowed = resolveAllowedOrigins(' https://a.example/ , https://b.example ', 'production');
    expect(isOriginAllowed('https://a.example', allowed)).toBe(true);
    expect(isOriginAllowed('https://b.example', allowed)).toBe(true);
    expect(isOriginAllowed('https://sengp.vercel.app', allowed)).toBe(false);
  });

  it('hors production sans FRONTEND_URL, tout est permis (développement local)', () => {
    expect(isOriginAllowed('http://localhost:3000', resolveAllowedOrigins(undefined, 'development'))).toBe(true);
  });

  it('"*" explicite reste possible mais seul', () => {
    expect(resolveAllowedOrigins('*', 'production')).toEqual(['*']);
  });
});
