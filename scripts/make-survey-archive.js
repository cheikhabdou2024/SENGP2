#!/usr/bin/env node
/**
 * Archive de build du service Survey : survey-src.zip (contenu du dossier backend/ au commit HEAD, via `git archive`, donc sans fichier
 * non suivi, sans secret, sans node_modules) + manifeste SHA-256. À téléverser (porte G1b) puis à construire avec CodeBuild.
 * Usage : node scripts/make-survey-archive.js [--out <dossier>]   (par défaut : <TMP>/survey-archive)
 * Refuse de s'exécuter si l'arbre de travail de backend/ contient des modifications non validées (l'archive doit refléter un commit).
 */
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim();
const i = process.argv.indexOf('--out');
const out = path.resolve(i >= 0 ? process.argv[i + 1] : path.join(os.tmpdir(), 'survey-archive'));
const dirty = git('status', '--porcelain', '--', 'backend');
if (dirty) {
  console.error('backend/ has uncommitted changes: commit first, the archive must correspond to a commit.\n' + dirty);
  process.exit(1);
}
const commit = git('rev-parse', 'HEAD');
fs.mkdirSync(out, { recursive: true });
const zip = path.join(out, 'survey-src.zip');
execFileSync('git', ['archive', '--format=zip', '--prefix=', '-o', zip, `${commit}:backend`]);
const sha = crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
const manifest = { archive: 'survey-src.zip', sha256: sha, bytes: fs.statSync(zip).size, commit, created_from: 'git archive HEAD:backend', node_check: 'Dockerfile.survey at archive root' };
fs.writeFileSync(path.join(out, 'survey-src.manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
fs.writeFileSync(path.join(out, 'survey-src.zip.sha256'), `${sha}  survey-src.zip\n`);
console.log(JSON.stringify(manifest, null, 2));
