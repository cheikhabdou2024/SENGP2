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

/**
 * Inscrit le SHA complet du commit (40 caracteres) comme COMMENTAIRE du ZIP. `git archive <commit>:backend` n'en ecrit pas (son argument est un
 * arbre, pas un commit) ; le buildspec relit ce commentaire (derniers 40 octets, apres l'enregistrement de fin de 22 octets) et le compare au
 * commit attendu. Refuse un ZIP qui a deja un commentaire ou dont la fin n'est pas un enregistrement de fin standard.
 */
function stampZipComment(zip, commit) {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('commit must be a full 40-character SHA');
  const eocd = zip.length - 22;
  if (eocd < 0 || zip.readUInt32LE(eocd) !== 0x06054b50 || zip.readUInt16LE(eocd + 20) !== 0) throw new Error('unexpected ZIP end record (comment already present?)');
  const out = Buffer.concat([zip, Buffer.from(commit, 'ascii')]);
  out.writeUInt16LE(40, eocd + 20);
  return out;
}
module.exports = { stampZipComment };
if (require.main !== module) return;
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
execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', 'archive', '--format=zip', '--prefix=', '-o', zip, `${commit}:backend`]);
fs.writeFileSync(zip, stampZipComment(fs.readFileSync(zip), commit));
const sha = crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
const manifest = { archive: 'survey-src.zip', sha256: sha, bytes: fs.statSync(zip).size, commit, created_from: 'git archive HEAD:backend + commit SHA as ZIP comment', node_check: 'Dockerfile.survey at archive root' };
fs.writeFileSync(path.join(out, 'survey-src.manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
fs.writeFileSync(path.join(out, 'survey-src.zip.sha256'), `${sha}  survey-src.zip\n`);
console.log(JSON.stringify(manifest, null, 2));
