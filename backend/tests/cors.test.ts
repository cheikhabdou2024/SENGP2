import { resolveAllowedOrigins, isOriginAllowed } from '../src/config/cors';

describe('resolveAllowedOrigins', () => {
  it('en production sans FRONTEND_URL, n\'autorise jamais "tout le monde"', () => {
    const allowed = resolveAllowedOrigins(undefined, 'production');
    expect(allowed).not.toContain('*');
    expect(isOriginAllowed('https://sengp.vercel.app', allowed)).toBe(true);
    expect(isOriginAllowed('https://www.sengp.co', allowed)).toBe(true);
    expect(isOriginAllowed('https://sengp.co', allowed)).toBe(true);
    expect(isOriginAllowed('https://evil.example', allowed)).toBe(false);
  });

  it('la liste par défaut de production est exactement celle attendue (origines SEN GP et applications natives)', () => {
    expect(resolveAllowedOrigins(undefined, 'production')).toEqual([
      'https://sengp.vercel.app',
      'https://www.sengp.co',
      'https://sengp.co',
      'https://localhost',
      'http://localhost',
      'capacitor://localhost',
      'ionic://localhost',
    ]);
  });

  it('aucun sous-domaine de sengp.co n\'est autorisé implicitement (le joker DNS ne vaut pas autorisation CORS)', () => {
    const allowed = resolveAllowedOrigins(undefined, 'production');
    for (const other of [
      'https://campagne.sengp.co',
      'https://enquete.sengp.co',
      'https://admin.sengp.co',
      'http://sengp.co',
      'https://sengp.co.evil.example',
      'https://sengp.co:8443',
    ]) {
      expect(isOriginAllowed(other, allowed)).toBe(false);
    }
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
