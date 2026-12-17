'use strict';
/* Tests de SEN GP Survey (phase 1) : build, en-têtes de sécurité, isolation de l'application SEN GP,
 * absence de secrets, service worker. Lancer : npm test (depuis survey/). */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const src = path.join(root, 'src');
const read = (p) => fs.readFileSync(p, 'utf8');
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
const htmlFiles = walk(src).filter((f) => f.endsWith('.html'));
const textFiles = walk(src).filter((f) => /\.(html|js|css|json)$/.test(f));

test('le build produit dist/ complet, avec un identifiant de cache pour le service worker', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'survey-build-'));
  try {
    execFileSync(process.execPath, [path.join(root, 'scripts', 'build.js')], { env: { ...process.env, SURVEY_BUILD_OUT: out, GITHUB_SHA: 'abcdef1234567890' } });
    for (const f of ['index.html', 'connexion.html', 'admin.html', 'enqueteur.html', 'supervision.html', 'sw.js', 'manifest.json', 'css/survey.css', 'icons/icon-192.png']) {
      assert.ok(fs.existsSync(path.join(out, f)), `${f} manquant`);
    }
    const sw = read(path.join(out, 'sw.js'));
    assert.ok(!sw.includes('__BUILD_ID__'));
    assert.match(sw, /survey-abcdef12/);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('chaque page est compatible avec une CSP sans « unsafe-inline » (aucun script ou style en ligne)', () => {
  for (const f of htmlFiles) {
    const h = read(f);
    const name = path.basename(f);
    assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(h), `${name} : script en ligne`);
    assert.ok(!/\sstyle\s*=/i.test(h), `${name} : attribut style en ligne`);
    assert.ok(!/<style[\s>]/i.test(h), `${name} : balise style`);
    assert.ok(!/\son[a-z]+\s*=/i.test(h), `${name} : gestionnaire d'événement en ligne`);
    assert.match(h, /<html lang="fr"/, `${name} : lang manquant`);
    assert.match(h, /name="viewport"/, `${name} : viewport manquant`);
    assert.match(h, /name="robots" content="noindex/, `${name} : la page ne doit pas être indexée`);
  }
});

test('les en-têtes Vercel imposent une CSP stricte (appliquée, pas en simple rapport)', () => {
  const cfg = JSON.parse(read(path.join(root, 'vercel.template.json')));
  const all = cfg.headers.find((h) => h.source === '/(.*)').headers;
  const get = (k) => (all.find((h) => h.key === k) || {}).value;
  assert.equal(get('Content-Security-Policy-Report-Only'), undefined);
  const csp = get('Content-Security-Policy');
  assert.ok(csp, 'Content-Security-Policy manquante');
  assert.match(csp, /script-src 'self'(;|$)/);
  assert.ok(!/unsafe-inline|unsafe-eval/.test(csp), 'pas de unsafe-inline / unsafe-eval');
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /object-src 'none'/);
  const connect = /connect-src ([^;]*)/.exec(csp)[1].split(' ');
  assert.deepEqual(connect.filter((c) => c !== "'self'"), ['__SURVEY_API_ORIGIN__']); // origine injectée par scripts/prepare-deploy.js
  assert.equal(get('X-Frame-Options'), 'DENY');
  assert.equal(get('X-Content-Type-Options'), 'nosniff');
  assert.match(get('Strict-Transport-Security'), /max-age=\d{7,}/);
  assert.match(get('Permissions-Policy'), /geolocation=\(\)/, 'pas de géolocalisation précise par défaut');
  assert.match(get('Permissions-Policy'), /camera=\(\)/);
});

test('l\'application est indépendante : aucune dépendance à frontend/ ni à website/, aucune clé de session SEN GP', () => {
  for (const f of textFiles) {
    const t = read(f);
    const name = path.relative(root, f);
    assert.ok(!/\.\.\/frontend|\.\.\/website|sengp\.vercel\.app/.test(t), `${name} : référence à une autre application`);
    // Seul un usage réel est refusé (un commentaire qui l'explique reste permis).
    assert.ok(!/\blocalStorage\s*(\.|\[)/.test(t), `${name} : localStorage interdit (le jeton reste en sessionStorage)`);
    assert.ok(!/['"]authToken['"]|['"]userData['"]/.test(t), `${name} : clé de session SEN GP`);
  }
  const cfg = JSON.parse(read(path.join(root, 'vercel.template.json')));
  assert.equal(cfg.outputDirectory, undefined, 'aucune étape de build côté hébergeur : le dossier généré est déployé tel quel');
  assert.equal(cfg.buildCommand, undefined);
  assert.ok(!/frontend|website/.test(JSON.stringify(cfg)));
});

test('aucun secret ni identifiant en clair dans les sources', () => {
  const patterns = [/AKIA[0-9A-Z]{12,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\./, /postgres(ql)?:\/\//i, /(secret|password)\s*[:=]\s*['"][^'"\s]{8,}['"]/i];
  for (const f of textFiles) {
    const t = read(f);
    for (const p of patterns) assert.ok(!p.test(t), `${path.relative(root, f)} : motif sensible ${p}`);
  }
});

test('le service worker ne met jamais l\'API, les autres origines ni les requêtes non-GET en cache', () => {
  const sw = read(path.join(src, 'sw.js'));
  assert.match(sw, /req\.method !== 'GET'\) return/);
  assert.match(sw, /url\.origin !== self\.location\.origin\) return/);
  assert.match(sw, /includes\('\/api\/'\)\) return/);
  assert.ok(sw.includes('__BUILD_ID__'));
  // Tout ce qui est précaché existe réellement.
  const shell = /const SHELL = \[([\s\S]*?)\];/.exec(sw)[1].match(/'([^']+)'/g).map((s) => s.slice(1, -1)).filter((s) => s !== './');
  for (const f of shell) assert.ok(fs.existsSync(path.join(src, f)), `précache : ${f} introuvable`);
});

test('chaque script référencé par une page existe', () => {
  for (const f of htmlFiles) {
    for (const m of read(f).matchAll(/<script[^>]*\ssrc="([^"]+)"/g)) {
      assert.ok(fs.existsSync(path.join(src, m[1])), `${path.basename(f)} : ${m[1]} introuvable`);
    }
  }
});

test('les pages réservées à un rôle le déclarent (data-roles) et chargent le garde', () => {
  const expected = { 'admin.html': 'survey_admin', 'supervision.html': 'supervisor', 'enqueteur.html': 'investigator', 'entretien.html': 'investigator' };
  for (const [file, role] of Object.entries(expected)) {
    const h = read(path.join(src, file));
    assert.ok(h.includes(`data-roles="${role}"`), `${file} : rôle attendu ${role}`);
    assert.ok(h.includes('js/guard.js'), `${file} : garde manquant`);
  }
});

test('session : le jeton est enregistré dans sessionStorage et pas ailleurs', () => {
  const mem = new Map();
  global.sessionStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
  const S = require(path.join(src, 'js', 'session.js'));
  assert.equal(S.load(), null);
  S.save({ token: 't', account: { role: 'investigator', full_name: 'A B' }, permissions: ['responses:create'] });
  assert.equal(S.load().token, 't');
  assert.equal(S.homeFor('survey_admin'), 'admin.html');
  assert.equal(S.homeFor('supervisor'), 'supervision.html');
  assert.equal(S.homeFor('investigator'), 'enqueteur.html');
  assert.equal(S.homeFor('hacker'), 'connexion.html');
  S.clear();
  assert.equal(S.load(), null);
  delete global.sessionStorage;
});

test('le code n\'injecte jamais de donnée de l\'API dans du HTML', () => {
  for (const f of walk(path.join(src, 'js'))) {
    const t = read(f);
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/.test(t), `${path.basename(f)} : injection HTML interdite`);
  }
});
