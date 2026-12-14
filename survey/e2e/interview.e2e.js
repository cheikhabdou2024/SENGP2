'use strict';
/* Test de bout en bout de l'expérience enquêteur (navigateur réel, API locale) + captures d'écran.
 * NON lancé par `npm test` : il demande un navigateur Playwright, l'API locale avec le module Enquête
 * configuré et des comptes de démonstration. Voir docs/survey/README.md, section « Test de bout en bout ».
 *
 * Variables : PLAYWRIGHT_MODULE (chemin du module playwright, défaut « playwright »),
 *             SURVEY_E2E_CHANNEL (ex. msedge), SURVEY_E2E_API (défaut http://localhost:5000),
 *             SURVEY_E2E_EMAIL / SURVEY_E2E_PASSWORD (compte enquêteur de démonstration),
 *             SHOT_DIR (dossier des captures).
 * Prérequis : `npm run build` dans survey/. */
const http = require('http');
const fs = require('fs');
const path = require('path');

const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const DIST = path.resolve(__dirname, '..', 'dist');
const SHOTS = process.env.SHOT_DIR || path.resolve(__dirname, '..', '..', 'docs', 'survey', 'screenshots', 'phase2');
const API = process.env.SURVEY_E2E_API || 'http://localhost:5000';
const EMAIL = process.env.SURVEY_E2E_EMAIL || 'enq@demo.enquete';
const PASSWORD = process.env.SURVEY_E2E_PASSWORD || 'Enquete-Demo-2026';
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.woff2': 'font/woff2' };

fs.mkdirSync(SHOTS, { recursive: true });
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : '  -> ' + detail}`);
}

const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  const file = path.join(DIST, p);
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

const VIEWPORTS = {
  phone360: { width: 360, height: 640, deviceScaleFactor: 2, isMobile: true, hasTouch: true, shots: true },
  phone412: { width: 412, height: 915, deviceScaleFactor: 2, isMobile: true, hasTouch: true, shots: false },
  tablet820: { width: 820, height: 1180, deviceScaleFactor: 1.5, isMobile: true, hasTouch: true, shots: true },
};

async function run() {
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const browser = await chromium.launch({ channel: process.env.SURVEY_E2E_CHANNEL || undefined });

  for (const [vpName, vp] of Object.entries(VIEWPORTS)) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: vp.deviceScaleFactor, isMobile: vp.isMobile, hasTouch: vp.hasTouch, locale: 'fr-FR' });
    const page = await ctx.newPage();
    const consoleErrors = [];
    page.on('pageerror', (e) => consoleErrors.push('PAGEERROR ' + e.message));
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 160)); });
    let n = 0;
    const shot = async (name, full) => {
      if (!vp.shots) return;
      n += 1;
      await page.waitForTimeout(250);
      // Capture pleine page : la barre de navigation collante est mise à plat pour ne pas flotter au milieu de l'image.
      if (full) await page.addStyleTag({ content: '.ivnav { position: static !important; }' });
      await page.screenshot({ path: path.join(SHOTS, `${vpName}-${String(n).padStart(2, '0')}-${name}.png`), fullPage: !!full });
    };
    const tag = (s) => `[${vpName}] ${s}`;

    /** Contrôles de mise en page à chaque écran : pas de défilement horizontal, cibles tactiles, navigation visible. */
    async function layout(label) {
      const m = await page.evaluate(() => {
        const vw = window.innerWidth, vh = window.innerHeight;
        const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; };
        const small = [];
        document.querySelectorAll('button, .opt .face, input[type=text], a.btn').forEach((el) => {
          if (!visible(el)) return;
          const r = el.getBoundingClientRect();
          if (r.height < 44) small.push(`${el.tagName}.${el.className}:${Math.round(r.height)}`);
        });
        const next = document.getElementById('next');
        const nr = next && next.getBoundingClientRect();
        const hidden = document.querySelector('.ivnav') && document.querySelector('.ivnav').hidden;
        return {
          hasNav: !!next,
          overflowX: document.documentElement.scrollWidth - vw,
          small,
          navVisible: hidden ? true : !!nr && nr.bottom <= vh + 1 && nr.top >= 0 && nr.width > 0,
        };
      });
      check(tag(`${label} : aucun défilement horizontal`), m.overflowX <= 1, `débord ${m.overflowX}px`);
      check(tag(`${label} : cibles tactiles >= 44 px`), m.small.length === 0, m.small.join(', '));
      if (m.hasNav) check(tag(`${label} : bouton Suivant visible sans défiler`), m.navVisible);
    }

    const text = async (sel) => (await page.locator(sel).first().innerText()).replace(/\s+/g, ' ').trim();
    const choose = async (label) => {
      await page.locator('label.opt').filter({ hasText: new RegExp('^' + label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$') }).first().click();
    };
    const nextBtn = () => page.locator('#next');
    const stepLabel = () => text('#steplabel');
    const question = () => text('.question');

    // 1. Connexion
    await page.goto(base + '/connexion.html');
    await page.waitForSelector('#login');
    await layout('connexion');
    await shot('connexion');
    await page.fill('#email', EMAIL);
    await page.fill('#password', PASSWORD);
    await page.click('#submit');
    await page.waitForURL('**/enqueteur.html');
    await page.waitForSelector('#new-interview');
    check(tag('connexion enquêteur -> tableau de bord'), true);
    check(tag('le tableau de bord affiche le nom de l\'enquêteur connecté'), /Ousmane/.test(await text('#who')));
    await page.waitForTimeout(400);
    await layout('tableau de bord');
    await shot('tableau-de-bord');

    // 2. Nouvel entretien : identité du répondant
    await page.click('#new-interview');
    await page.waitForSelector('#first_name');
    check(tag('étape 1 : prénom et nom du répondant (champs distincts)'), (await page.locator('#first_name').count()) === 1 && (await page.locator('#last_name').count()) === 1);
    check(tag('aucune saisie de l\'identité de l\'enquêteur'), !/enqu[eê]teur\s*:|votre nom/i.test(await text('#stage')));
    check(tag('progression « Étape 1 sur 14 »'), /Étape 1 sur 14/.test(await stepLabel()), await stepLabel());
    await layout('identité');
    await shot('identite');
    await nextBtn().click();
    check(tag('identité vide : message en français'), /prénom du répondant est obligatoire/i.test(await text('#error')), await text('#stage'));
    await shot('identite-erreur');
    await page.fill('#first_name', 'Mariama');
    await page.fill('#last_name', 'Sow');
    await nextBtn().click();

    // 3. Consentement
    await page.waitForSelector('#consent');
    check(tag('étape 2 : consentement avec le texte lu à la personne'), /consentement/i.test(await question()));
    await layout('consentement');
    await shot('consentement');
    await nextBtn().click();
    check(tag('consentement refusé : on ne peut pas commencer'), /consentement/i.test(await text('#error')));
    await shot('consentement-erreur');
    await page.locator('label.opt').first().click();
    await nextBtn().click();

    // 4. Section A
    await page.waitForSelector('.options');
    check(tag('Q1 affichée en section A'), /Section A/i.test(await text('.section-tag')) && /Quel âge avez-vous/.test(await question()), await question());
    check(tag('Q1 est facultative (question sensible) et le bouton propose « Passer »'), /Facultative/.test(await text('.qmeta')) && /Passer/.test(await nextBtn().innerText()));
    await layout('Q1');
    await shot('q1-age');
    await choose('25–34');
    check(tag('le bouton passe de « Passer » à « Suivant » après une réponse'), /Suivant/.test(await nextBtn().innerText()));
    await nextBtn().click();

    await page.waitForFunction(() => /résidence/.test(document.querySelector('.question').textContent));
    await choose('Autre pays');
    check(tag('Q2 : « Autre pays » fait apparaître la précision (obligatoire)'), (await page.locator('.followup').count()) === 1 && /Obligatoire/.test(await text('.followup')));
    await nextBtn().click();
    check(tag('Q2 : précision manquante signalée en français'), /Merci de renseigner/.test(await text('#error')), await text('#stage'));
    await shot('q2-precision-erreur');
    await page.locator('.followup input').fill('Italie');
    await nextBtn().click();

    await page.waitForFunction(() => /destination/.test(document.querySelector('.question').textContent));
    check(tag('Q3 est obligatoire'), /Obligatoire/.test(await text('.qmeta')));
    await nextBtn().click();
    check(tag('Q3 sans réponse : message en français'), /obligatoire : choisissez une réponse/i.test(await text('#error')));
    await layout('Q3 (erreur)');
    await shot('q3-erreur');
    await choose('France');
    await nextBtn().click();

    await page.waitForFunction(() => /fréquence voyagez/.test(document.querySelector('.question').textContent));
    await choose('2–3 fois/an');
    await nextBtn().click();

    // 5. Section B
    await page.waitForFunction(() => /déjà transporté un colis/.test(document.querySelector('.question').textContent));
    check(tag('Q5 en section B'), /Section B/i.test(await text('.section-tag')));
    await choose('Oui');
    check(tag('Q5 = Oui : le parcours passe à 17 étapes (Q6 à Q8 ajoutées)'), /sur 17/.test(await stepLabel()), await stepLabel());
    await nextBtn().click();
    await page.waitForFunction(() => /Si oui, à quelle fréquence/.test(document.querySelector('.question').textContent));
    check(tag('Q6 apparaît après Q5 = Oui'), true);
    await choose('Souvent');
    await nextBtn().click();
    await page.waitForFunction(() => /type de colis/.test(document.querySelector('.question').textContent));
    check(tag('Q7 est à choix multiples'), /Plusieurs réponses possibles/.test(await text('.qmeta')));
    await choose('Documents');
    await choose('Autre');
    check(tag('Q7 : plusieurs choix cochés en même temps'), (await page.locator('.opt input:checked').count()) === 2);
    await page.locator('.followup input').fill('Médicaments');
    await layout('Q7');
    await shot('q7-choix-multiples');
    await nextBtn().click();
    await page.waitForFunction(() => /mis en relation/.test(document.querySelector('.question').textContent));
    await choose('Famille/amis');
    await nextBtn().click();

    // 6. Section C
    await page.waitForFunction(() => /intéressé\(e\) par un service/.test(document.querySelector('.question').textContent));
    check(tag('Q9 en section C'), /Section C/i.test(await text('.section-tag')));
    await choose('Oui');
    await nextBtn().click();
    await page.waitForFunction(() => /montant/.test(document.querySelector('.question').textContent));
    check(tag('Q10 sensible : facultative, on peut passer'), /Passer/.test(await nextBtn().innerText()) && /Question sensible/.test(await text('#stage')));
    await shot('q10-facultative');
    await nextBtn().click();
    await page.waitForFunction(() => /rassurerait/.test(document.querySelector('.question').textContent));
    check(tag('Q11 : choix unique'), (await page.locator('.opt input[type=radio]').count()) === 5);
    await choose('Paiement sécurisé');
    await nextBtn().click();
    await page.waitForFunction(() => /préoccupations/.test(document.querySelector('.question').textContent));
    check(tag('Q12 : choix multiples'), (await page.locator('.opt input[type=checkbox]').count()) === 6);
    await choose('Sécurité');
    await choose('Retard');
    await layout('Q12');
    await shot('q12-preoccupations');
    await nextBtn().click();
    await page.waitForFunction(() => /profil GP/.test(document.querySelector('.question').textContent));
    await choose('Peut-être');
    await nextBtn().click();
    await page.waitForFunction(() => /contacté\(e\)/.test(document.querySelector('.question').textContent));
    check(tag('Q14 : le champ de contact est caché tant que la réponse n\'est pas Oui'), (await page.locator('#contact').count()) === 0);
    await choose('Non');
    check(tag('Q14 = Non : toujours pas de champ de contact'), (await page.locator('#contact').count()) === 0);
    await choose('Oui');
    check(tag('Q14 = Oui : le champ de contact apparaît, facultatif'), (await page.locator('#contact').count()) === 1 && /Facultatif/.test(await text('.followup')));
    await layout('Q14');
    await shot('q14-contact');
    const contactBox = await page.locator('#contact').boundingBox();
    check(tag('Q14 : le champ de contact est visible au-dessus de la barre de navigation'), contactBox && contactBox.y + contactBox.height <= vp.height - 70, JSON.stringify(contactBox));
    await page.fill('#contact', '+221 77 123 45 67');
    await nextBtn().click();

    // 7. Relecture
    await page.waitForFunction(() => /Vérifiez les réponses/.test(document.querySelector('.question').textContent));
    const review = await text('#stage');
    check(tag('relecture : identité, consentement, 14 réponses et contact'), /Mariama Sow/.test(review) && /Accepté · texte consent-v1/.test(review) && /\+221 77 123 45 67/.test(review) && /Italie/.test(review) && /Médicaments/.test(review));
    check(tag('relecture : la question facultative sautée est marquée « Non renseignée »'), /Non renseignée/.test(review));
    check(tag('relecture : 14 boutons « Modifier » (une par question) + identité'), (await page.locator('.review-row button').count()) === 14 + 2);
    check(tag('le bouton principal propose d\'envoyer l\'entretien'), /Envoyer l'entretien/.test(await nextBtn().innerText()));
    await layout('relecture');
    await shot('relecture', true);

    // 8. Modification depuis la relecture
    await page.locator('button[aria-label="Modifier la question 3"]').click();
    await page.waitForFunction(() => /destination/.test(document.querySelector('.question').textContent));
    await choose('Canada');
    await nextBtn().click();
    await page.waitForFunction(() => /Vérifiez les réponses/.test(document.querySelector('.question').textContent));
    check(tag('modifier une réponse ramène directement à la relecture, avec la nouvelle valeur'), /Canada/.test(await text('#stage')));

    // 9. Confirmation puis envoi
    await nextBtn().click();
    await page.waitForSelector('#modal:not([hidden])');
    check(tag('confirmation avant l\'envoi définitif'), /Envoyer l'entretien \?/.test(await text('#modal-title')));
    await shot('confirmation-envoi');
    await page.click('#modal-ok');
    await page.waitForSelector('.done');
    check(tag('écran de confirmation après l\'envoi'), /Entretien enregistré/.test(await text('.done')));
    await layout('confirmation');
    await shot('entretien-enregistre');

    // 10. Contrôle côté serveur
    const login = await (await fetch(`${API}/api/v1/survey/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: EMAIL, password: PASSWORD }) })).json();
    const H = { Authorization: `Bearer ${login.data.token}` };
    const list = (await (await fetch(`${API}/api/v1/survey/responses?limit=100`, { headers: H })).json()).data;
    const mine = list[0];
    const detail = (await (await fetch(`${API}/api/v1/survey/responses/${mine.id}`, { headers: H })).json()).data;
    check(tag('serveur : réponse enregistrée avec la version 1 du questionnaire et le consentement'), mine.questionnaire_version === 1 && mine.consent_given === true && mine.consent_text_version === 'consent-v1' && mine.status === 'submitted');
    check(tag('serveur : réponses fidèles (Q3 = Canada, Q5 = Oui, Q7 avec précision)'), detail.answers.q3.selected[0] === 'canada' && detail.answers.q5.selected[0] === 'oui' && detail.answers.q7.text.autre === 'Médicaments' && Object.keys(detail.answers).length === 13);
    check(tag('serveur : l\'enquêteur attaché est celui du compte connecté'), mine.investigator_id === login.data.account.id);
    check(tag('serveur : ni nom ni contact du répondant dans l\'API'), !/Mariama|Sow|221 ?77/.test(JSON.stringify(detail) + JSON.stringify(list)));

    // 11. Deuxième entretien : Q5 = Non, abandon
    await page.click('#again');
    await page.waitForSelector('#first_name');
    await page.fill('#first_name', 'Cheikh');
    await page.fill('#last_name', 'Ba');
    await nextBtn().click();
    await page.locator('label.opt').first().click();
    await nextBtn().click();
    for (const [re, label] of [[/Quel âge/, null], [/résidence/, 'Sénégal'], [/destination/, 'France'], [/fréquence voyagez/, '1 fois/an ou moins']]) {
      await page.waitForFunction((s) => new RegExp(s).test(document.querySelector('.question').textContent), re.source);
      if (label) await choose(label);
      await nextBtn().click();
    }
    await page.waitForFunction(() => /déjà transporté un colis/.test(document.querySelector('.question').textContent));
    await choose('Non');
    check(tag('Q5 = Non : le parcours reste à 14 étapes'), /sur 14/.test(await stepLabel()), await stepLabel());
    await nextBtn().click();
    await page.waitForFunction(() => /intéressé\(e\) par un service/.test(document.querySelector('.question').textContent));
    check(tag('Q5 = Non : on passe directement de Q5 à Q9 (Q6 à Q8 masquées)'), true);
    await page.click('#quit');
    await page.waitForSelector('#modal:not([hidden])');
    check(tag('quitter en cours d\'entretien demande confirmation'), /Abandonner/.test(await text('#modal-title')));
    await shot('abandon');
    await page.click('#modal-cancel');
    check(tag('« Continuer l\'entretien » ferme la confirmation'), await page.locator('#modal').isHidden());
    // Retour arrière jusqu'à Q5
    await page.click('#prev');
    await page.waitForFunction(() => /déjà transporté un colis/.test(document.querySelector('.question').textContent));
    check(tag('Retour ramène à Q5 en sautant Q6 à Q8'), true);

    check(tag('aucune erreur JavaScript dans la console'), consoleErrors.length === 0, consoleErrors.join(' | '));
    await ctx.close();
  }
  await browser.close();
  server.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} vérifications réussies`);
  fs.writeFileSync(path.join(SHOTS, 'e2e-results.json'), JSON.stringify(results, null, 2));
  process.exit(failed.length ? 1 : 0);
}

run().catch((e) => { console.error('E2E FAIL', e); server.close(); process.exit(1); });
