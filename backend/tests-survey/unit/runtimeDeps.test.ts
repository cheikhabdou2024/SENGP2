import fs from 'fs';
import path from 'path';

/** Les dépendances d'exécution de l'image Survey sont un sous-ensemble minimal, aux versions EXACTES du lockfile du backend. */
const root = path.resolve(__dirname, '..', '..');
const runtime = JSON.parse(fs.readFileSync(path.join(root, 'survey-runtime', 'package.json'), 'utf8'));
const backendLock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
const backendPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

describe('survey-runtime', () => {
  it('ne contient que les paquets réellement importés par src/survey', () => {
    const used = new Set<string>();
    const ADMIN_ONLY = new Set(['erasureLedgerDynamo.ts']); // outil d'administration : SDK chargé à la demande, hors dépendances d'exécution
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.ts') && !ADMIN_ONLY.has(e.name)) {
          for (const m of fs.readFileSync(p, 'utf8').matchAll(/(?:from\s+|require\(\s*)['"]([^'".][^'"]*)['"]/g)) {
            const s = m[1];
            used.add(s.startsWith('@') ? s.split('/').slice(0, 2).join('/') : s.split('/')[0]);
          }
        }
      }
    };
    walk(path.join(root, 'src', 'survey'));
    const builtins = new Set(['crypto', 'fs', 'path', 'net', 'http', 'util', 'tls']);
    const external = [...used].filter((x) => !builtins.has(x)).sort();
    expect(external).toEqual(Object.keys(runtime.dependencies).sort());
  });

  it('versions identiques à celles du lockfile du backend, et déclarées dans son package.json', () => {
    for (const [name, version] of Object.entries<string>(runtime.dependencies)) {
      expect(backendLock.packages[`node_modules/${name}`].version).toBe(version);
      expect({ name, declared: !!(backendPkg.dependencies[name]) }).toEqual({ name, declared: true });
    }
  });

  it('aucun service tiers ni accès à la plateforme principale dans les dépendances d\'exécution', () => {
    const lock = JSON.parse(fs.readFileSync(path.join(root, 'survey-runtime', 'package-lock.json'), 'utf8'));
    const names = Object.keys(lock.packages).join(' ');
    for (const banned of ['redis', 'aws-sdk', 'twilio', 'nodemailer', 'socket.io', 'multer', 'winston', 'stripe', 'qrcode', 'axios']) {
      expect(names).not.toContain(`node_modules/${banned}`);
    }
  });
});
