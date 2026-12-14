import fs from 'fs';
import path from 'path';

/**
 * Isolation des imports : le code de src/survey ne charge rien du backend principal (app, pool, routes, limiteur partagé, logger,
 * i18n, Redis, paiements, téléversements, services tiers). Analyse statique des `import`/`require` de chaque fichier.
 */
const SRC = path.resolve(__dirname, '..', '..', 'src');
const SURVEY = path.join(SRC, 'survey');

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : []));
}

const FORBIDDEN_PACKAGES = ['redis', 'ioredis', 'winston', 'morgan', 'multer', 'twilio', 'nodemailer', 'socket.io', 'aws-sdk', 'stripe', 'express-rate-limit', 'qrcode', 'axios'];

describe('isolation du code Survey', () => {
  const all = files(SURVEY);

  it('contient des fichiers', () => expect(all.length).toBeGreaterThan(15));

  it.each(all.map((f) => [path.relative(SRC, f).replace(/\\/g, '/'), f]))('%s : aucun import hors de src/survey ni paquet interdit', (_name, f) => {
    const text = fs.readFileSync(f as string, 'utf8');
    const specs = [...text.matchAll(/(?:from\s+|require\(\s*|import\(\s*)['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const spec of specs) {
      if (spec.startsWith('.')) {
        const target = path.resolve(path.dirname(f as string), spec);
        expect(target.startsWith(SURVEY + path.sep) || target === SURVEY).toBe(true);
      } else {
        const pkg = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
        expect(FORBIDDEN_PACKAGES).not.toContain(pkg);
      }
    }
  });

  it('ne référence ni le limiteur partagé ni le logger principal', () => {
    for (const f of all) {
      const text = fs.readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
      expect(text).not.toMatch(/RateLimitMiddleware|config\/database|config\/redis|utils\/logger|\.\.\/app['"]/);
    }
  });

  it('n\'utilise pas console.* hors des commandes CLI', () => {
    for (const f of all.filter((x) => !x.includes(`${path.sep}cli${path.sep}`))) {
      expect(fs.readFileSync(f, 'utf8')).not.toMatch(/console\.(log|error|warn|info)/);
    }
  });
});
