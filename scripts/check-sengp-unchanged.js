#!/usr/bin/env node
/**
 * Garde de non-régression SEN GP : la branche Survey ne modifie QUE ses propres fichiers et quelques points d'intégration explicites.
 * Compare HEAD à la base (BASE_REF, par défaut origin/main) : tout fichier modifié hors de la liste autorisée fait échouer le contrôle.
 *  - interdits en particulier : backend/src (hors backend/src/survey), backend/tests, backend/Dockerfile, backend/package-lock.json,
 *    frontend/, website/, .github/workflows/ci.yml, android-apk.yml ;
 *  - backend/package.json : seules les clés `scripts` peuvent changer (aucune dépendance ajoutée ou modifiée).
 * Usage : node scripts/check-sengp-unchanged.js [baseRef]
 */
'use strict';
const { execFileSync } = require('child_process');

const base = process.argv[2] || process.env.BASE_REF || 'origin/main';
const git = (...a) => execFileSync('git', a, { encoding: 'utf8' });

const ALLOWED = [
  /^backend\/src\/survey\//,
  /^backend\/tests-survey\//,
  /^backend\/survey-runtime\//,
  /^backend\/certs\//,
  /^backend\/Dockerfile\.survey$/,
  /^backend\/survey-image-checks\.sh$/, // contrôles des images A et B (fichier propre à Survey)
  /^backend\/jest\.survey(\.integration)?\.config\.js$/,
  /^backend\/package\.json$/, // contrôlé plus bas : scripts uniquement
  /^survey\//,
  /^docs\/survey\//,
  /^scripts\//,
  /^\.github\/workflows\/survey(-bench)?\.yml$/,
  /^\.gitattributes$/,
];

const mergeBase = git('merge-base', base, 'HEAD').trim();
const changed = git('diff', '--name-only', '--no-renames', mergeBase, 'HEAD').split('\n').filter(Boolean);
const bad = changed.filter((f) => !ALLOWED.some((re) => re.test(f)));

const problems = bad.map((f) => `modification hors du périmètre Survey : ${f}`);

if (changed.includes('backend/package.json')) {
  const strip = (txt) => {
    const o = JSON.parse(txt);
    delete o.scripts;
    return JSON.stringify(o);
  };
  if (strip(git('show', `${mergeBase}:backend/package.json`)) !== strip(git('show', 'HEAD:backend/package.json'))) {
    problems.push('backend/package.json : autre chose que `scripts` a changé (dépendances, versions, métadonnées)');
  }
}

console.log(`base ${mergeBase.slice(0, 12)} : ${changed.length} fichier(s) modifié(s) ou ajouté(s)`);
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log('OK : aucun fichier de SEN GP n\'est modifié.');
