'use strict';
// Controles statiques sur les pages : pas de navigateur necessaire.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const pages = fs.readdirSync(root).filter(f => f.endsWith('.html'));
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const scriptTags = html => [...html.matchAll(/<script\b[^>]*>/g)].map(m => m[0]);
const srcOf = tag => (/\bsrc="([^"]+)"/.exec(tag) || [])[1];
const linkTags = html => [...html.matchAll(/<link\b[^>]*>/g)].map(m => m[0]);
const hrefOf = tag => (/\bhref="([^"]+)"/.exec(tag) || [])[1];

test('chaque script local reference par une page existe', () => {
  for (const page of pages) {
    for (const tag of scriptTags(read(page))) {
      const src = srcOf(tag);
      if (!src || /^https?:/.test(src)) continue;
      assert.ok(fs.existsSync(path.join(root, src)), `${page} : ${src} introuvable`);
    }
  }
});

test('api.js est charge avant ui.js, geo.js et tout script de page', () => {
  for (const page of pages) {
    const srcs = scriptTags(read(page)).map(srcOf).filter(Boolean);
    const needsApi = srcs.includes('ui.js') || srcs.includes('geo.js') || /sengpEsc/.test(read(page));
    if (!needsApi) continue;
    const apiAt = srcs.indexOf('api.js');
    assert.ok(apiAt >= 0, `${page} : api.js manquant`);
    for (const dependent of ['ui.js', 'geo.js', 'config.js']) {
      const at = srcs.indexOf(dependent);
      if (at >= 0) assert.ok(apiAt < at, `${page} : api.js doit preceder ${dependent}`);
    }
  }
});

test('plus aucune copie locale de esc() : une seule definition, dans api.js', () => {
  const files = [...pages, ...fs.readdirSync(root).filter(f => f.endsWith('.js'))];
  for (const f of files) {
    if (f === 'api.js') continue;
    const src = read(f);
    const own = src.match(/(function\s+esc\s*\([^)]*\)\s*\{[^\n]*\}|const\s+esc\s*=\s*[^\n]+)/g) || [];
    for (const line of own) {
      assert.ok(/sengpEsc/.test(line), `${f} : definition locale de esc() : ${line.slice(0, 80)}`);
    }
  }
});

test('tout script charge depuis un CDN porte une empreinte SRI', () => {
  for (const page of pages) {
    for (const tag of scriptTags(read(page))) {
      const src = srcOf(tag);
      if (src && /^https?:/.test(src)) assert.match(tag, /integrity="sha384-/, `${page} : ${src} sans SRI`);
    }
  }
  // Chargement dynamique (jsQR) : integrity obligatoire a cote de l'URL.
  const dyn = read('alivrer.html');
  assert.match(dyn, /jsQR\.js';\s*s\.integrity = 'sha384-/);
});

test('toute feuille de style chargee depuis un CDN porte une empreinte SRI valide et crossorigin', () => {
  let seen = 0;
  for (const page of pages) {
    for (const tag of linkTags(read(page))) {
      const href = hrefOf(tag);
      if (!href || !/^https?:/.test(href) || !/\brel="stylesheet"/.test(tag)) continue;
      seen++;
      assert.match(tag, /\bintegrity="sha384-[A-Za-z0-9+\/]{64}"/, `${page} : ${href} sans SRI sha384 valide (64 caracteres base64)`);
      assert.match(tag, /\bcrossorigin="anonymous"/, `${page} : ${href} sans crossorigin="anonymous" (obligatoire pour le SRI)`);
    }
  }
  assert.ok(seen >= 1, 'aucune feuille de style CDN trouvee : le controle ne verifie plus rien');
});

test('la CSP autorise l\'origine de chaque feuille de style et de chaque script CDN des pages', () => {
  const cfg = JSON.parse(read('vercel.json'));
  const csp = cfg.headers.find(h => h.source === '/(.*)').headers.find(h => h.key === 'Content-Security-Policy-Report-Only').value;
  const dir = name => (csp.split(';').map(s => s.trim()).find(s => s.startsWith(name + ' ')) || '').split(/\s+/).slice(1);
  for (const page of pages) {
    const html = read(page);
    for (const tag of linkTags(html)) {
      const href = hrefOf(tag);
      if (href && /^https?:/.test(href) && /\brel="stylesheet"/.test(tag)) assert.ok(dir('style-src').includes(new URL(href).origin), `${page} : ${href} non autorise par style-src`);
    }
    for (const tag of scriptTags(html)) {
      const src = srcOf(tag);
      if (src && /^https?:/.test(src)) assert.ok(dir('script-src').includes(new URL(src).origin), `${page} : ${src} non autorise par script-src`);
    }
  }
});

test('vercel.json : en-tetes de securite presents et CSP en rapport seulement', () => {
  const cfg = JSON.parse(read('vercel.json'));
  const all = cfg.headers.find(h => h.source === '/(.*)');
  assert.ok(all, 'regle globale manquante');
  const keys = all.headers.map(h => h.key);
  for (const k of ['X-Content-Type-Options', 'Referrer-Policy', 'X-Frame-Options', 'Permissions-Policy', 'Content-Security-Policy-Report-Only']) {
    assert.ok(keys.includes(k), `${k} manquant`);
  }
  assert.ok(!keys.includes('Content-Security-Policy'), 'la CSP ne doit pas etre appliquee tant que les scripts inline existent');
});

test('le service worker est versionne au build', () => {
  const sw = read('sw.js');
  assert.match(sw, /const CACHE_NAME = 'sengp-__BUILD_ID__';/);
  assert.ok(!/sengp-v\d+/.test(sw), 'ancien nom de cache fixe');
  assert.match(sw, /'api\.js'/);
  assert.match(sw, /'i18n\.js'/);
});

test('creenvoi : un compte GP ou admin est renvoye avec un message clair, un expediteur reste', async () => {
  const vm = require('node:vm');
  const src = read('page-creenvoi.js');
  const start = src.indexOf('(function guardAccountType');
  const end = src.indexOf('})();', start) + 5;
  assert.ok(start >= 0 && end > start, 'garde introuvable');
  const guard = src.slice(start, end);

  function run(user, token = 'tok') {
    const calls = { alert: null, replaced: null };
    const store = { authToken: token, userData: user ? JSON.stringify(user) : null };
    const win = {
      localStorage: { getItem: k => store[k] ?? null },
      sengpAlert: (m, t) => { calls.alert = { m, t }; return Promise.resolve(); },
      location: { replace: u => { calls.replaced = u; } },
    };
    // le garde attend les traductions (SengpI18n.ready) et lit les textes via sengpT : doublure fidele au francais
    const fr = require('../locales/fr.json');
    const sengpT = (k, p) => String(fr[k] || k).replace(/\{(\w+)\}/g, (m, n) => (p && n in p ? p[n] : m));
    vm.runInNewContext(guard, { window: win, localStorage: win.localStorage, alert: () => {}, SengpI18n: { ready: Promise.resolve() }, sengpT });
    return new Promise(r => setTimeout(() => r(calls), 0));
  }

  const exp = await run({ user_type: 'expediteur' });
  assert.equal(exp.alert, null); assert.equal(exp.replaced, null);
  const gp = await run({ user_type: 'gp' });
  assert.match(gp.alert.m, /réservé aux comptes Expéditeur/); assert.equal(gp.replaced, 'dashgp.html');
  const admin = await run({ user_type: 'admin' });
  assert.equal(admin.replaced, 'admin.html');
  const anon = await run(null);
  assert.equal(anon.alert, null);

  assert.match(src, /missionRes\.status === 403/);
});

test('le build copie les langues et i18n.js', () => {
  const build = read('scripts/build.js');
  assert.match(build, /'locales'/);
  assert.ok(fs.existsSync(path.join(root, 'i18n.js')));
  for (const l of require('../i18n.js').SUPPORTED) assert.ok(fs.existsSync(path.join(root, 'locales', l + '.json')), l);
});
