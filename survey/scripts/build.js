#!/usr/bin/env node
/**
 * Build statique de SEN GP Survey : copie survey/src vers survey/dist et donne au service worker
 * un identifiant de build (chaque déploiement purge l'ancien cache).
 * Indépendant de frontend/ et de website/ : ne lit et n'écrit que dans survey/.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const src = path.join(root, 'src');
const out = process.env.SURVEY_BUILD_OUT ? path.resolve(process.env.SURVEY_BUILD_OUT) : path.join(root, 'dist');

function buildId() {
  const fromEnv = process.env.VERCEL_GIT_COMMIT_SHA || process.env.GITHUB_SHA;
  if (fromEnv) return fromEnv.slice(0, 8);
  try {
    return execSync('git rev-parse --short=8 HEAD', { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch (e) {
    return 'dev' + Date.now().toString(36);
  }
}

fs.mkdirSync(out, { recursive: true });
for (const entry of fs.readdirSync(out)) fs.rmSync(path.join(out, entry), { recursive: true, force: true });
fs.cpSync(src, out, { recursive: true });

const swPath = path.join(out, 'sw.js');
const sw = fs.readFileSync(swPath, 'utf8');
if (!sw.includes('__BUILD_ID__')) throw new Error('sw.js: placeholder __BUILD_ID__ introuvable');
fs.writeFileSync(swPath, sw.replace(/__BUILD_ID__/g, buildId()));

const count = (function walk(d) {
  return fs.readdirSync(d, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? walk(path.join(d, e.name)) : 1), 0);
})(out);
console.log(`survey build: ${count} files -> ${path.relative(process.cwd(), out) || '.'}`);
