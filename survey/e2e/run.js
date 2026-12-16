// Essai de bout en bout dans un vrai navigateur (Edge headless) : collecte hors ligne (phase 2).
const path = require('path');
const { chromium } = require('playwright-core');
const { Client } = require(path.resolve(__dirname, '../../backend/node_modules/pg'));
const DB = process.env.E2E_DB || 'postgres://postgres:postgres@127.0.0.1:54329/sengp_test';
const BROWSER = process.env.E2E_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const BASE = 'http://localhost:8090';
const results = [];
const check = (name, cond, extra) => { results.push({ name, ok: !!cond }); console.log((cond ? 'OK   ' : 'FAIL ') + name + (extra ? ' — ' + extra : '')); };

async function dbCount() {
  const c = new Client({ connectionString: DB });
  await c.connect();
  const r = await c.query('SELECT (SELECT count(*)::int FROM survey.responses) AS responses, (SELECT count(*)::int FROM survey.respondent_identity) AS ids');
  await c.end();
  return r.rows[0];
}
async function idb(page) {
  return page.evaluate(() => new Promise((resolve) => {
    const r = indexedDB.open('survey-offline');
    r.onerror = () => resolve({ error: String(r.error) });
    r.onsuccess = () => {
      const db = r.result;
      const read = (s) => new Promise((res) => { const q = db.transaction(s).objectStore(s).getAll(); q.onsuccess = () => res(q.result); });
      Promise.all([read('queue'), read('draft'), read('cache')]).then(([queue, draft, cache]) => { db.close(); resolve({ queue, draft, cache }); });
    };
  }));
}

async function queueEmpty(page, timeout = 30000) {
  const t0 = Date.now();
  for (;;) { const s = await idb(page); if (s.queue && s.queue.length === 0) return true; if (Date.now() - t0 > timeout) return false; await page.waitForTimeout(250); }
}

async function answerAll(page, first, last) {
  await page.waitForSelector('#first_name', { timeout: 15000 });
  await page.fill('#first_name', first);
  await page.fill('#last_name', last);
  await page.click('#next');
  await page.waitForSelector('#consent');
  await page.check('#consent');
  await page.click('#next');
  for (let i = 0; i < 60; i++) {
    await page.waitForTimeout(80);
    const label = (await page.textContent('#next')) || '';
    if (/Envoyer/.test(label)) break;
    const opts = await page.$$('#stage .options label');
    if (opts.length) {
      const checked = await page.$$('#stage .options input:checked');
      if (!checked.length) await opts[0].click();
    }
    await page.click('#next');
  }
}
async function sendInterview(page) {
  await page.click('#next'); // « Envoyer l'entretien » -> modale
  await page.waitForSelector('#modal:not([hidden])');
  await page.click('#modal-ok');
}

(async () => {
  const browser = await chromium.launch({ executablePath: BROWSER, headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on('pageerror', (e) => console.log('PAGE ERROR', e.message));

  // --- connexion
  await page.goto(BASE + '/connexion.html');
  await page.fill('#email', 'enq@e2e.test');
  await page.fill('#password', 'E2e-Passw0rd!');
  await page.click('#submit');
  await page.waitForURL('**/enqueteur.html');
  await page.waitForSelector('#campaign-list li', { timeout: 15000 });
  console.log('sw:', await page.evaluate(() => Promise.race([navigator.serviceWorker.ready.then(() => 'ready'), new Promise((r) => setTimeout(() => r('timeout'), 8000))])));
  check('connexion enquêteur, campagne affichée', true);
  await page.waitForTimeout(1500);
  let st = await idb(page);
  check('questionnaire mis en cache à l\'accueil (sans donnée personnelle)', st.cache && st.cache.length >= 1 && !JSON.stringify(st.cache).includes('Fatou'));

  // --- A. entretien en ligne
  const before = await dbCount();
  await page.goto(BASE + '/entretien.html');
  await answerAll(page, 'AliceEnLigne', 'Durand-secret');
  await sendInterview(page);
  await page.waitForSelector('#erasure-ref', { timeout: 15000 });
  const titleA = await page.textContent('h1.question');
  const afterA = await dbCount();
  check('A. entretien en ligne enregistré', /Entretien enregistré/.test(titleA) && afterA.responses === before.responses + 1);

  // --- C. brouillon : fermeture / rechargement en cours d'entretien
  await page.goto(BASE + '/entretien.html');
  await page.waitForSelector('#first_name');
  await page.fill('#first_name', 'BrouillonPrenom');
  await page.fill('#last_name', 'BrouillonNom');
  await page.click('#next');
  await page.check('#consent');
  await page.click('#next');
  const opts = await page.$$('#stage .options label');
  if (opts.length) await opts[0].click();
  await page.click('#next');
  await page.waitForTimeout(1200); // enregistrement différé du brouillon
  const stepBefore = await page.textContent('#steplabel');
  st = await idb(page);
  check('C. brouillon enregistré chiffré (aucun nom en clair)', st.draft.length === 1 && !JSON.stringify(st.draft).includes('Brouillon'));
  await page.reload();
  await page.waitForSelector('#modal:not([hidden])', { timeout: 15000 });
  const modalText = await page.textContent('#modal-title');
  await page.click('#modal-ok');
  await page.waitForTimeout(400);
  const stepAfter = await page.textContent('#steplabel');
  check('C. reprise proposée puis reprise à la même étape', /Reprendre/.test(modalText) && stepBefore === stepAfter, `${stepBefore} -> ${stepAfter}`);
  for (let i = 0; i < 6 && !(await page.$('#first_name')); i++) { await page.click('#prev'); await page.waitForTimeout(150); }
  check('C. identité retrouvée dans le brouillon', (await page.inputValue('#first_name')) === 'BrouillonPrenom' && (await page.inputValue('#last_name')) === 'BrouillonNom');
  // abandon : le brouillon disparaît
  await page.click('#quit');
  await page.waitForSelector('#modal:not([hidden])');
  await page.click('#modal-ok');
  await page.waitForURL('**/enqueteur.html');
  await page.waitForTimeout(500);
  st = await idb(page);
  check('C. abandon : brouillon supprimé de l\'appareil', st.draft.length === 0);

  // --- B. réseau coupé PENDANT l'entretien
  await page.goto(BASE + '/entretien.html');
  await page.waitForSelector('#first_name');
  await context.setOffline(true);
  await answerAll(page, 'BobHorsLigne', 'Martin-secret');
  await sendInterview(page);
  await page.waitForSelector('#queued-note', { timeout: 15000 });
  const noteB = await page.textContent('#queued-note');
  const refB = await page.textContent('#erasure-ref');
  const midB = await dbCount();
  check('B. réseau coupé : entretien conservé sur l\'appareil, rien côté serveur', /Pas de réseau/.test(noteB) && midB.responses === afterA.responses, noteB.slice(0, 60));
  check('B. référence d\'effacement tout de même remise', /v1-[0-9a-f]{4}(-[0-9a-f]{4}){7}/.test(refB));
  st = await idb(page);
  const raw = JSON.stringify(st.queue);
  check('B. file d\'attente chiffrée (ni nom, ni réponse en clair)', st.queue.length === 1 && !raw.includes('BobHorsLigne') && !raw.includes('Martin-secret') && !raw.includes('selected'));

  // --- D. démarrage à froid hors ligne (pages et questionnaire en cache)
  await page.goto(BASE + '/entretien.html?x=1').catch(() => null);
  await page.waitForSelector('#first_name', { timeout: 15000 });
  const cacheNote = await page.$('#cache-note');
  check('D. page d\'entretien ouverte sans réseau (service worker + questionnaire en cache)', !!cacheNote);
  await answerAll(page, 'CarolHorsLigne2', 'Petit-secret');
  await sendInterview(page);
  await page.waitForSelector('#queued-note', { timeout: 15000 });
  st = await idb(page);
  check('D. second entretien conservé hors ligne (2 en attente)', st.queue.length === 2);

  // --- retour du réseau : envoi automatique depuis le tableau de bord
  await context.setOffline(false);
  await page.goto(BASE + '/enqueteur.html');
  check('B/D. file d\'attente vidée après retour du réseau', await queueEmpty(page));
  const end = await dbCount();
  check('B/D. retour du réseau : les 2 entretiens sont envoyés automatiquement, sans doublon', end.responses === afterA.responses + 2 && end.ids === afterA.ids + 2, JSON.stringify(end));
  await page.waitForTimeout(500);
  const boxHidden = await page.$eval('#pending-box', (e) => e.hidden);
  check('B/D. encadré « en attente » masqué une fois tout envoyé', boxHidden);

  // --- campagne mise en pause : l'entretien est conservé avec son motif, puis envoyé à la reprise
  const c = new Client({ connectionString: DB });
  await c.connect();
  await page.goto(BASE + '/entretien.html');
  await page.waitForSelector('#first_name');
  await c.query(`UPDATE survey.campaigns SET status = 'paused' WHERE status = 'active'`); // mise en pause pendant l'entretien
  await answerAll(page, 'DanPause', 'Test-secret');
  await sendInterview(page);
  await page.waitForSelector('#queued-note', { timeout: 15000 });
  check('E. campagne en pause : entretien conservé avec le motif', /pause/.test(await page.textContent('#queued-note')));
  await page.goto(BASE + '/enqueteur.html');
  await page.waitForSelector('#pending-box:not([hidden])', { timeout: 15000 });
  check('E. tableau de bord : entretien en attente visible avec son motif', /pause/.test(await page.textContent('#pending-list')));
  await c.query(`UPDATE survey.campaigns SET status = 'active' WHERE status = 'paused'`);
  await page.click('#flush-now');
  check('E. file d\'attente vidée après reprise', await queueEmpty(page));
  const fin = await dbCount();
  check('E. reprise de la campagne : l\'entretien en attente est envoyé', fin.responses === end.responses + 1);
  await c.end();

  await browser.close();
  const bad = results.filter((r) => !r.ok);
  console.log(`\n${results.length - bad.length}/${results.length} contrôles réussis`);
  process.exit(bad.length ? 1 : 0);
})().catch((e) => { console.error('E2E ERROR', e); process.exit(2); });
