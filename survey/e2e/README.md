# Essai de bout en bout (navigateur réel) — collecte hors ligne

Vérifie, dans un vrai navigateur (Edge ou Chrome pilotés par `playwright-core`), ce que les tests Node ne peuvent pas simuler : IndexedDB, WebCrypto, service worker, coupure réseau.
Non exécuté en CI (il exige un navigateur et une base locale). Scénarios : entretien en ligne ; brouillon repris après rechargement puis abandonné ; réseau coupé pendant l'entretien ; démarrage à froid hors ligne (page, service worker, questionnaire en cache) ; envoi automatique au retour du réseau sans doublon ; campagne mise en pause pendant l'entretien puis reprise.

Mise en place (poste de développement) :
1. Base PostgreSQL 16 locale dont le nom finit par `_test` ; `TEST_DATABASE_URL=... node node_modules/ts-node/dist/bin.js --transpile-only backend/tests-survey/e2e/setup.ts` crée le schéma, le questionnaire V1, un administrateur et l'enquêteur `enq@e2e.test` (mot de passe `E2e-Passw0rd!`, **jeu d'essai local uniquement**) affecté à la campagne.
2. Service Survey local sur le port 8081 (`SURVEY_DATABASE_URL` = rôle applicatif affiché par l'étape 1, `SURVEY_JWT_SECRET`, `SURVEY_ERASURE_HMAC_KEY`, `SURVEY_ERASURE_HMAC_KEY_VERSION=1`, `NODE_ENV=development`).
3. `node survey/e2e/static.js` (fichiers + proxy `/api` sur la même origine, port 8090 ; le service worker exige `localhost`).
4. `npm i playwright-core` (hors dépôt), puis `node survey/e2e/reset.js && node survey/e2e/run.js` (variables facultatives : `E2E_BROWSER`, `E2E_DB`).
