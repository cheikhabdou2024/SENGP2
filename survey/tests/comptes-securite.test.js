'use strict';
// Phase 5 : invitations, mot de passe oublié, second facteur, import, notifications — cohérence interface / serveur et garanties.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'src');
const read = (p) => fs.readFileSync(path.join(SRC, p), 'utf8');
const routes = fs.readFileSync(path.join(__dirname, '..', '..', 'backend', 'src', 'survey', 'routes.ts'), 'utf8');
const PAGES = ['activer', 'mot-de-passe-oublie', 'securite', 'notifications', 'import-comptes'];

test('les routes appelées par les nouvelles pages existent côté serveur', () => {
  const api = read('js/api.js');
  for (const [fn, route] of [
    ['login2fa', "'/auth/login/2fa'"], ['acceptInvitation', "'/auth/invitation/accept'"], ['forgotPassword', "'/auth/forgot-password'"], ['resetPasswordWithToken', "'/auth/reset-password'"],
    ['mfaStatus', "'/auth/2fa'"], ['mfaBegin', "'/auth/2fa/begin'"], ['mfaConfirm', "'/auth/2fa/confirm'"], ['mfaDisable', "'/auth/2fa/disable'"],
    ['resetMfa', "'/accounts/:id/reset-2fa'"], ['inviteAccount', "'/accounts/:id/invite'"], ['importAccounts', "'/accounts/import'"], ['notifications', "'/notifications'"], ['notificationsRead', "'/notifications/read'"],
  ]) {
    assert.match(api, new RegExp(`${fn}: function`), fn);
    assert.ok(routes.includes(route), `${fn} → ${route}`);
  }
});

test('aucune des nouvelles pages n\'injecte de HTML ni de style en ligne', () => {
  for (const p of PAGES) {
    const js = read(`js/${p}.js`);
    assert.ok(!/innerHTML|insertAdjacentHTML|document\.write|\.style\./.test(js), `${p}.js`);
    const html = read(`${p}.html`);
    assert.ok(!/ style="|<style|onclick=/.test(html), `${p}.html : pas de style ni gestionnaire en ligne (CSP)`);
  }
});

test('pages publiques : pas de garde de session ; pages privées : garde + rôles', () => {
  for (const p of ['activer', 'mot-de-passe-oublie']) assert.ok(!/guard\.js/.test(read(`${p}.html`)), p);
  for (const p of ['securite', 'notifications', 'import-comptes']) assert.match(read(`${p}.html`), /js\/guard\.js/, p);
  assert.match(read('import-comptes.html'), /data-roles="survey_admin"/);
  assert.match(read('securite.html'), /data-roles="survey_admin supervisor investigator"/);
});

test('le jeton de lien reste dans le fragment, est retiré de la barre d\'adresse et n\'est jamais envoyé en en-tête Referer', () => {
  const js = read('js/activer.js');
  assert.match(js, /location\.hash/);
  assert.match(js, /history\.replaceState/);
  assert.match(read('activer.html'), /name="referrer" content="no-referrer"/);
  const tokens = fs.readFileSync(path.join(__dirname, '..', '..', 'backend', 'src', 'survey', 'tokens.service.ts'), 'utf8');
  assert.match(tokens, /activer\.html#t=\$\{raw\}/);
  assert.match(tokens, /activer\.html\?m=reset#t=\$\{raw\}/);
});

test('mot de passe oublié : message identique quelle que soit l\'adresse', () => {
  const js = read('js/mot-de-passe-oublie.js');
  assert.match(js, /Si cette adresse correspond à un compte actif/);
  assert.ok(!/401|404|not found|inconnu/i.test(js));
});

test('connexion : second facteur en mémoire seulement, lien « mot de passe oublié », redirection d\'activation obligatoire', () => {
  const js = read('js/connexion.js');
  assert.match(js, /r\.data\.mfa_required/);
  assert.ok(!/sessionStorage|localStorage/.test(js), 'le jeton intermédiaire n\'est jamais stocké');
  assert.match(js, /securite\.html\?obligatoire=1/);
  assert.match(read('connexion.html'), /href="mot-de-passe-oublie\.html"/);
  assert.match(read('js/api.js'), /MFA_ENROLLMENT_REQUIRED/);
});

test('codes de secours : affichés une fois, jamais persistés dans le navigateur', () => {
  const js = read('js/securite.js');
  assert.ok(!/sessionStorage|localStorage|indexedDB/.test(js));
  assert.match(js, /recovery_codes/);
  assert.match(read('securite.html'), /ne seront plus affichés/);
});

test('import : aperçu avant création, confirmation, rapport par ligne ; liens de notification limités à des pages internes', () => {
  const js = read('js/import-comptes.js');
  assert.match(js, /importAccounts\(csv, false\)/);
  assert.match(js, /importAccounts\(current, true\)/);
  assert.match(js, /window\.confirm\(/);
  assert.match(read('js/notifications.js'), /SAFE_LINK = \/\^\[a-z0-9-\]\+\\\.html/);
});

test('pages nouvelles dans la coquille hors ligne ; accès depuis les menus', () => {
  const sw = read('sw.js');
  for (const p of PAGES) { assert.ok(sw.includes(`'${p}.html'`), `${p}.html`); assert.ok(sw.includes(`'js/${p}.js'`), `js/${p}.js`); }
  assert.match(read('admin.html'), /href="import-comptes\.html"/);
  assert.match(read('admin.html'), /href="notifications\.html"/);
  assert.match(read('supervision.html'), /href="securite\.html"/);
  assert.match(read('enqueteur.html'), /href="notifications\.html"/);
});
