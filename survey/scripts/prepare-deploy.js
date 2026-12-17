#!/usr/bin/env node
/**
 * Préparation du déploiement de SEN GP Survey (frontend statique) : UNE seule valeur d'entrée, SURVEY_API_ORIGIN, d'où sont générés,
 * dans un dossier AUTONOME, `js/config.js` (adresse de l'API) ET `vercel.json` (directive CSP `connect-src`). Les deux ne peuvent donc pas diverger.
 *
 * Usage : SURVEY_API_ORIGIN=https://<id>.us-east-1.awsapprunner.com node scripts/prepare-deploy.js --out <dossier>
 *
 * Le build de production est IMPOSSIBLE tant que l'origine réelle n'est pas fournie et valide : HTTPS, domaine App Runner attendu, sans chemin,
 * ni paramètre, ni joker, ni valeur de fixture, ni ancienne adresse du backend principal. Aucune adresse d'API de production n'est écrite dans le dépôt.
 * Le dossier produit est déployé tel quel (aucune étape de build côté hébergeur), sans lier le dépôt Git.
 */
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const TEMPLATE = path.join(ROOT, 'vercel.template.json');
const PLACEHOLDER = '__SURVEY_API_ORIGIN__';

/** Domaine App Runner par défaut : <identifiant de 10 caractères>.us-east-1.awsapprunner.com. */
const ORIGIN_RE = /^https:\/\/[a-z0-9]{10}\.us-east-1\.awsapprunner\.com$/;
const FIXTURE_ORIGIN = 'https://cifixture0.us-east-1.awsapprunner.com';
/** Ancienne adresse du backend PRINCIPAL de SEN GP : ne doit plus jamais apparaître dans le frontend Survey. */
const FORBIDDEN_FRAGMENTS = ['2txjgdd3cj'];

class DeployError extends Error {}

function validateOrigin(raw, { fixture = false } = {}) {
  if (fixture) return FIXTURE_ORIGIN;
  if (typeof raw !== 'string' || !raw) throw new DeployError('SURVEY_API_ORIGIN is required (the real API origin, known after the App Runner service exists)');
  if (raw !== raw.trim()) throw new DeployError('SURVEY_API_ORIGIN must not contain spaces');
  if (!raw.startsWith('https://')) throw new DeployError('SURVEY_API_ORIGIN must use https://');
  if (/[*?#@\s]/.test(raw) || /\/.*\//.test(raw.slice(8)) || raw.slice(8).includes('/')) {
    throw new DeployError('SURVEY_API_ORIGIN must be an origin only: no path, query, fragment, credentials or wildcard');
  }
  if (!ORIGIN_RE.test(raw)) throw new DeployError('SURVEY_API_ORIGIN must be an App Runner default domain: https://<id>.us-east-1.awsapprunner.com');
  if (raw === FIXTURE_ORIGIN) throw new DeployError('the CI fixture origin cannot be used for a real deployment');
  for (const f of FORBIDDEN_FRAGMENTS) if (raw.includes(f)) throw new DeployError('SURVEY_API_ORIGIN points to the main SEN GP backend');
  return raw;
}

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

function treeHash(dir) {
  const h = crypto.createHash('sha256');
  for (const f of walk(dir).sort()) {
    h.update(path.relative(dir, f).replace(/\\/g, '/')).update('\0').update(fs.readFileSync(f)).update('\0');
  }
  return h.digest('hex');
}

/** Bandeau permanent de l'environnement de FORMATION (données synthétiques). Aucun bandeau en production. */
const BANNER_JS = [
  "  window.SURVEY_ENV = 'formation';",
  "  document.addEventListener('DOMContentLoaded', function () {",
  "    var b = document.createElement('div');",
  "    b.setAttribute('role', 'note');",
  "    b.textContent = 'ENVIRONNEMENT DE FORMATION — DONNÉES FICTIVES. Ne saisissez aucune information réelle.';",
  "    var s = b.style;",
  "    s.position = 'sticky'; s.top = '0'; s.zIndex = '2147483647'; s.background = '#b00020'; s.color = '#fff';",
  "    s.padding = '8px 12px'; s.textAlign = 'center'; s.fontWeight = '700'; s.fontSize = '14px';",
  "    document.body.insertBefore(b, document.body.firstChild);",
  "  });",
].join('\n');

function configJs(origin, fixture, label) {
  return [
    "/* SEN GP Survey : adresse de l'API. Fichier GÉNÉRÉ par scripts/prepare-deploy.js (ne pas modifier à la main). Aucune valeur secrète ici. */",
    fixture ? '/* FIXTURE de CI : jamais déployable. */' : '',
    '(function () {',
    `  window.SURVEY_API_BASE = ${JSON.stringify(origin + '/api/v1/survey')};`,
    label === 'formation' ? BANNER_JS : '',
    '})();',
    '',
  ].filter((l, i, a) => l !== '' || i === a.length - 1).join('\n');
}

/** Prépare `out` et renvoie le résumé (origine, nombre de fichiers, empreinte de l'arbre). Lève DeployError si une vérification échoue. */
function prepare({ out, origin: rawOrigin, fixture = false, envLabel = '' }) {
  if (envLabel !== '' && envLabel !== 'formation') throw new DeployError('SURVEY_ENV_LABEL must be empty or "formation"');
  const origin = validateOrigin(rawOrigin, { fixture });
  if (!out) throw new DeployError('--out <dossier> is required');
  const outDir = path.resolve(out);
  if (outDir === ROOT || outDir === SRC || ROOT.startsWith(outDir + path.sep) || SRC.startsWith(outDir + path.sep) || outDir.startsWith(SRC + path.sep)) {
    throw new DeployError('--out must be a separate folder (not survey/, survey/src or a parent of them)');
  }
  fs.mkdirSync(outDir, { recursive: true });
  for (const e of fs.readdirSync(outDir)) fs.rmSync(path.join(outDir, e), { recursive: true, force: true });
  fs.cpSync(SRC, outDir, { recursive: true });

  fs.writeFileSync(path.join(outDir, 'js', 'config.js'), configJs(origin, fixture, envLabel));

  const tpl = fs.readFileSync(TEMPLATE, 'utf8');
  if ((tpl.match(new RegExp(PLACEHOLDER, 'g')) || []).length !== 1) throw new DeployError('vercel.template.json must contain the placeholder exactly once');
  fs.writeFileSync(path.join(outDir, 'vercel.json'), tpl.replace(PLACEHOLDER, origin));
  if (fixture) fs.writeFileSync(path.join(outDir, 'FIXTURE_BUILD.txt'), 'CI fixture build: not deployable.\n');

  // Identifiant de build du service worker : empreinte du contenu (reproductible), jamais l'état de Git.
  const swPath = path.join(outDir, 'sw.js');
  const sw = fs.readFileSync(swPath, 'utf8');
  if (!sw.includes('__BUILD_ID__')) throw new DeployError('sw.js: placeholder __BUILD_ID__ introuvable');
  fs.writeFileSync(swPath, sw.replace(/__BUILD_ID__/g, treeHash(outDir).slice(0, 8)));

  verify(outDir, origin, { allowFixture: fixture });
  const files = walk(outDir);
  return { origin, fixture, env: envLabel || 'production', files: files.length, tree_sha256: treeHash(outDir) };
}

/** Contrôles de concordance sur le dossier PRODUIT : une seule origine API, identique dans config.js et dans la CSP. */
function verify(outDir, origin, { allowFixture = false } = {}) {
  const config = fs.readFileSync(path.join(outDir, 'js', 'config.js'), 'utf8');
  const m = config.match(/window\.SURVEY_API_BASE = "([^"]+)"/);
  if (!m || m[1] !== `${origin}/api/v1/survey`) throw new DeployError('config.js does not match the origin');
  const vercel = JSON.parse(fs.readFileSync(path.join(outDir, 'vercel.json'), 'utf8'));
  const csp = vercel.headers.flatMap((h) => h.headers).find((h) => h.key === 'Content-Security-Policy');
  if (!csp) throw new DeployError('no CSP header');
  const directives = Object.fromEntries(csp.value.split(';').map((d) => d.trim().split(/\s+/)).filter((d) => d[0]).map((d) => [d[0], d.slice(1)]));
  const connect = directives['connect-src'] || [];
  if (JSON.stringify(connect) !== JSON.stringify(["'self'", origin])) throw new DeployError(`connect-src must be exactly 'self' and the API origin (got: ${connect.join(' ')})`);
  for (const [name, values] of Object.entries(directives)) {
    if (values.includes("'unsafe-inline'") || values.includes("'unsafe-eval'") || values.includes('*')) throw new DeployError(`CSP ${name} is too permissive`);
    if (name !== 'connect-src') for (const v of values) if (/^https?:/.test(v)) throw new DeployError(`CSP ${name} allows an external origin: ${v}`);
  }
  if (!allowFixture && fs.existsSync(path.join(outDir, 'FIXTURE_BUILD.txt'))) throw new DeployError('fixture build marker present: this directory is not deployable');
  for (const f of walk(outDir)) {
    if (!/\.(html|js|json|css|txt|webmanifest|svg)$/.test(f)) continue;
    const text = fs.readFileSync(f, 'utf8');
    for (const frag of FORBIDDEN_FRAGMENTS) if (text.includes(frag)) throw new DeployError(`forbidden old backend address in ${path.relative(outDir, f)}`);
  }
}

module.exports = { prepare, validateOrigin, verify, ORIGIN_RE, FIXTURE_ORIGIN, FORBIDDEN_FRAGMENTS, DeployError };

if (require.main === module) {
  const arg = (n) => {
    const i = process.argv.indexOf(`--${n}`);
    return i >= 0 ? process.argv[i + 1] : undefined;
  };
  try {
    if (process.argv.includes('--fixture')) throw new DeployError('--fixture is test-only and cannot be used from the deployment CLI');
    const summary = prepare({ out: arg('out'), origin: process.env.SURVEY_API_ORIGIN, envLabel: process.env.SURVEY_ENV_LABEL || '' });
    console.log(JSON.stringify(summary, null, 2));
  } catch (e) {
    if (!(e instanceof DeployError)) throw e;
    console.error(`prepare-deploy refused: ${e.message}`);
    process.exit(1);
  }
}
