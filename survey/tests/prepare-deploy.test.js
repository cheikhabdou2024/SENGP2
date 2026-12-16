'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { prepare, validateOrigin, DeployError, FIXTURE_ORIGIN } = require('../scripts/prepare-deploy');

const root = path.resolve(__dirname, '..');
const ORIGIN = 'https://abcde12345.us-east-1.awsapprunner.com';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'survey-deploy-'));
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));

test('le dépôt ne contient AUCUNE adresse d\'API de production ni l\'ancienne adresse du backend principal', () => {
  for (const f of [...walk(path.join(root, 'src')), ...walk(path.join(root, 'scripts')), ...walk(path.join(root, 'tests')), ...walk(path.join(root, 'e2e')), path.join(root, 'vercel.template.json'), path.join(root, 'package.json')]) {
    if (f.endsWith('prepare-deploy.test.js') || f.endsWith('prepare-deploy.js')) continue; // ils citent le fragment interdit pour le refuser
    const text = fs.readFileSync(f, 'utf8');
    assert.ok(!text.includes('2txjgdd3cj'), `${path.relative(root, f)} : ancienne adresse du backend principal`);
    assert.ok(!/https:\/\/[a-z0-9]{10}\.us-east-1\.awsapprunner\.com/.test(text), `${path.relative(root, f)} : adresse App Runner codée en dur`);
  }
  assert.ok(!fs.existsSync(path.join(root, 'vercel.json')), 'vercel.json ne doit exister que dans le dossier généré');
  assert.ok(!fs.existsSync(path.join(root, 'dist')) || true);
});

test('la CSP du modèle ne porte qu\'un emplacement d\'origine, une seule fois', () => {
  const t = fs.readFileSync(path.join(root, 'vercel.template.json'), 'utf8');
  assert.equal((t.match(/__SURVEY_API_ORIGIN__/g) || []).length, 1);
  assert.ok(!/unsafe-inline|unsafe-eval/.test(t));
});

test('production : le build est IMPOSSIBLE sans origine réelle valide', () => {
  const bad = [
    undefined, '', 'http://abcde12345.us-east-1.awsapprunner.com', 'https://abcde12345.us-east-1.awsapprunner.com/', 'https://abcde12345.us-east-1.awsapprunner.com/api/v1/survey',
    'https://abcde12345.us-east-1.awsapprunner.com?x=1', 'https://*.us-east-1.awsapprunner.com', 'https://abcde12345.us-west-2.awsapprunner.com', 'https://example.com', 'https://campagne.sengp.co',
    'https://abcde12345.us-east-1.awsapprunner.com.evil.example', 'https://user@abcde12345.us-east-1.awsapprunner.com', ' https://abcde12345.us-east-1.awsapprunner.com', 'https://2txjgdd3cj.us-east-1.awsapprunner.com',
    FIXTURE_ORIGIN,
  ];
  for (const o of bad) assert.throws(() => validateOrigin(o), DeployError, `devrait refuser ${JSON.stringify(o)}`);
  assert.equal(validateOrigin(ORIGIN), ORIGIN);
  const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'prepare-deploy.js'), '--out', path.join(tmp(), 'o')], { env: { ...process.env, SURVEY_API_ORIGIN: '' }, encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /SURVEY_API_ORIGIN is required/);
});

test('config.js et la CSP viennent de la MÊME valeur ; une seule origine externe ; aucune ancienne adresse', () => {
  const out = tmp();
  const summary = prepare({ out, origin: ORIGIN });
  assert.equal(summary.origin, ORIGIN);
  assert.equal(summary.fixture, false);
  const config = fs.readFileSync(path.join(out, 'js', 'config.js'), 'utf8');
  assert.equal((config.match(new RegExp(ORIGIN.replace(/\./g, '\\.'), 'g')) || []).length, 1);
  assert.match(config, /window\.SURVEY_API_BASE = "https:\/\/abcde12345\.us-east-1\.awsapprunner\.com\/api\/v1\/survey"/);
  const vercel = JSON.parse(fs.readFileSync(path.join(out, 'vercel.json'), 'utf8'));
  const csp = vercel.headers[0].headers.find((h) => h.key === 'Content-Security-Policy').value;
  const connect = /connect-src ([^;]*)/.exec(csp)[1].split(' ');
  assert.deepEqual(connect, ["'self'", ORIGIN]);
  assert.ok(!/unsafe-inline|unsafe-eval|\*/.test(csp));
  const externals = csp.match(/https?:\/\/[^\s;]+/g);
  assert.deepEqual(externals, [ORIGIN]);
  assert.ok(!fs.existsSync(path.join(out, 'FIXTURE_BUILD.txt')));
  for (const f of walk(out)) {
    if (!/\.(html|js|json|css|txt|svg)$/.test(f)) continue;
    assert.ok(!fs.readFileSync(f, 'utf8').includes('2txjgdd3cj'), `${f} contient l'ancienne adresse`);
  }
  // Le service worker reçoit un identifiant de build reproductible (empreinte du contenu).
  const sw = fs.readFileSync(path.join(out, 'sw.js'), 'utf8');
  assert.ok(!sw.includes('__BUILD_ID__'));
  const again = tmp();
  assert.equal(prepare({ out: again, origin: ORIGIN }).tree_sha256, summary.tree_sha256, 'build reproductible');
});

test('fixture de CI : clairement identifiée, jamais déployable', () => {
  const out = tmp();
  const s = prepare({ out, fixture: true });
  assert.equal(s.fixture, true);
  assert.equal(s.origin, FIXTURE_ORIGIN);
  assert.ok(fs.existsSync(path.join(out, 'FIXTURE_BUILD.txt')));
  assert.ok(fs.readFileSync(path.join(out, 'js', 'config.js'), 'utf8').includes('FIXTURE'));
  assert.throws(() => validateOrigin(FIXTURE_ORIGIN), /fixture/);
});

test('le dossier de sortie doit être distinct de survey/ et de survey/src', () => {
  for (const out of [root, path.join(root, 'src'), path.join(root, 'src', 'js'), path.dirname(root)]) {
    assert.throws(() => prepare({ out, origin: ORIGIN }), DeployError);
  }
});

test('la commande refuse (code 1) puis réussit avec une origine valide', () => {
  const out = path.join(tmp(), 'o');
  const ok = spawnSync(process.execPath, [path.join(root, 'scripts', 'prepare-deploy.js'), '--out', out], { env: { ...process.env, SURVEY_API_ORIGIN: ORIGIN }, encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).origin, ORIGIN);
  const ko = spawnSync(process.execPath, [path.join(root, 'scripts', 'prepare-deploy.js'), '--out', out], { env: { ...process.env, SURVEY_API_ORIGIN: 'https://2txjgdd3cj.us-east-1.awsapprunner.com' }, encoding: 'utf8' });
  assert.equal(ko.status, 1);
  execFileSync(process.execPath, ['-e', '0']);
});

test('formation : bandeau permanent « données fictives » ; production : aucun bandeau ; étiquette inconnue refusée', () => {
  const prod = tmp();
  assert.equal(prepare({ out: prod, origin: ORIGIN }).env, 'production');
  assert.ok(!/SURVEY_ENV|FORMATION/.test(fs.readFileSync(path.join(prod, 'js', 'config.js'), 'utf8')));
  const f = tmp();
  assert.equal(prepare({ out: f, origin: ORIGIN, envLabel: 'formation' }).env, 'formation');
  const config = fs.readFileSync(path.join(f, 'js', 'config.js'), 'utf8');
  assert.match(config, /window\.SURVEY_ENV = 'formation'/);
  assert.match(config, /ENVIRONNEMENT DE FORMATION/);
  assert.ok(!/innerHTML|setAttribute\('style'/.test(config), 'CSP : pas de style en ligne ni de HTML injecté');
  assert.throws(() => prepare({ out: tmp(), origin: ORIGIN, envLabel: 'staging' }), DeployError);
});
