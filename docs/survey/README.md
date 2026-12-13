# SEN GP Survey : phases 1 et 2

- **Phase 1** : accès, comptes, isolation (ci-dessous).
- **Phase 2** : moteur de questionnaire et expérience d'entretien. Voir [questionnaire-v1.md](questionnaire-v1.md), la section « Phase 2 » en bas de ce document et les captures dans `screenshots/phase2/`.

## Phase 1

Application de collecte de terrain pour les enquêteurs SEN GP. **Mode retenu : l'enquêteur mène l'entretien et saisit les réponses ; la personne interrogée ne remplit rien.**

La phase 1 pose uniquement les fondations : application `survey/` indépendante, module serveur isolé, schéma `survey`, comptes et rôles. Le questionnaire, l'analyse, les exports et la collecte hors-ligne ne sont **pas** implémentés.

## Architecture

```
survey/                      Front indépendant (HTML/JS/CSS statiques, sans dépendance)
  src/                       pages, scripts, styles, service worker, manifeste
  scripts/build.js           src -> dist (+ identifiant de cache du service worker)
  scripts/serve.js           aperçu local
  tests/                     tests node:test (en-têtes, isolation, secrets, service worker)
  vercel.json                projet Vercel dédié : CSP stricte appliquée, HSTS, pas de géolocalisation
backend/src/survey/          Module serveur isolé, monté sur /api/v1/survey/*
  config.ts                  activation (désactivé tant que non configuré)
  db.ts                      pool dédié, rôle restreint survey_app
  auth.ts                    jetons dédiés (secret, audience `survey`, émetteur `sengp-survey`)
  accounts.service.ts        comptes, mots de passe, verrouillage
  responses.service.ts       squelette : enregistrement + consentement, lecture cloisonnée
  routes.ts, permissions.ts, audit.ts, errors.ts
  migrate.ts, migrations/    migrations du schéma `survey` (commande explicite)
  cli/                       migrate, check-isolation, create-admin
backend/tests/integration/survey-security.test.ts
```

Choix structurants :

- **Aucune table de l'application n'est touchée.** Le schéma `survey` n'a aucune clé étrangère vers `public`.
- **Comptes séparés** de ceux de SEN GP (table `survey.accounts`), pas de changement de l'enum `user_type`.
- **Jetons séparés** : secret `SURVEY_JWT_SECRET` différent de `JWT_SECRET` (sinon le module se désactive), audience `survey`, émetteur `sengp-survey`. Un jeton SEN GP ne passe pas dans l'Enquête, et inversement.
- **Rôle de base restreint** `survey_app` : droits uniquement sur le schéma `survey`, journal d'audit en ajout seulement, aucun accès à `public`.
- **Pas de migration au démarrage.** Le schéma `survey` est créé par `npm run survey:migrate`, jamais par le serveur : une erreur ne peut pas empêcher l'API principale de démarrer.
- **Module désactivé par défaut.** Sans `SURVEY_DATABASE_URL` et `SURVEY_JWT_SECRET` valides, `/api/v1/survey/*` répond 503 et le reste de l'API est inchangé.

## Rôles

| Rôle | Peut |
|---|---|
| `survey_admin` | créer et modifier les comptes, réinitialiser un mot de passe, voir toutes les réponses |
| `supervisor` | voir les comptes et les réponses de **son équipe** (enquêteurs rattachés) |
| `investigator` | créer des réponses et ne voir **que les siennes** |

Un enregistrement hors du périmètre répond 404 (jamais 403), pour ne pas révéler son existence. Changer le rôle ou le statut d'un compte coupe ses sessions immédiatement.

## Variables d'environnement

| Variable | Où | Rôle |
|---|---|---|
| `SURVEY_DATABASE_URL` | serveur | connexion du rôle **restreint** `survey_app` (utilisée par l'API) |
| `SURVEY_JWT_SECRET` | serveur | secret des jetons Enquête, 32 caractères minimum, **différent** de `JWT_SECRET` |
| `SURVEY_JWT_EXPIRES_IN` | serveur | durée des jetons (défaut `12h`) |
| `SURVEY_DB_POOL_MAX` | serveur | taille du pool dédié (défaut 5) |
| `SURVEY_ADMIN_DATABASE_URL` | commande de migration | connexion d'un rôle propriétaire (à défaut `DATABASE_URL`) |
| `SURVEY_DB_PASSWORD` | commande de migration | mot de passe à donner au rôle `survey_app` (création ou rotation) |
| `SURVEY_ADMIN_PASSWORD` | commande `create-admin` | mot de passe provisoire du premier administrateur (sinon généré et affiché une fois) |
| `FRONTEND_URL` | serveur | **si elle est déjà définie en production, elle remplace la liste d'origines par défaut** : y ajouter `https://enquete.sengp.co` |

Aucune valeur n'est dans le dépôt. Générer les secrets avec un générateur aléatoire et les stocker dans le gestionnaire de secrets.

## Commandes en local

Prérequis : PostgreSQL 13 ou plus (le projet teste avec 16), Node 20.

```bash
cd backend
# 1. créer le schéma survey et le rôle restreint (rôle propriétaire requis)
SURVEY_ADMIN_DATABASE_URL=postgres://<propriétaire>@localhost:5432/sengp_dev \
SURVEY_DB_PASSWORD=<mot_de_passe_du_rôle_survey_app> \
npm run survey:migrate

# 2. variables du serveur (par exemple dans backend/.env, non versionné)
#    SURVEY_DATABASE_URL=postgres://survey_app:<mot_de_passe>@localhost:5432/sengp_dev
#    SURVEY_JWT_SECRET=<32 caractères aléatoires ou plus>

# 3. vérifier l'isolation du rôle restreint (aucune donnée lue ni écrite)
npm run survey:check-isolation

# 4. créer le premier administrateur de l'enquête
npm run survey:create-admin -- --email prenom@exemple.com --name "Prénom Nom"

# 5. lancer l'API, puis le front
npm run dev:simple
cd ../survey && npm run build && npm run preview     # http://localhost:8790
```

En production (conteneur) : `npm run survey:migrate:prod`, `survey:check-isolation:prod`, `survey:create-admin:prod` (le Dockerfile copie les migrations SQL dans `dist/survey/migrations`).

## Tests

```bash
cd backend && TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/sengp_test \
  npx jest --config jest.integration.config.js --runInBand survey-security
cd survey && npm test && npm run build
```

La CI (`.github/workflows/ci.yml`) exécute ces tests : le job `integration` couvre la sécurité serveur, le job `survey` couvre le front.

## Mise en ligne (non faite)

Rien n'a été déployé. Avant la production, voir « Blocages avant la phase 2 » dans le rapport de fin de phase 1 : projet Vercel et domaine `enquete.sengp.co`, variables du serveur, migration du schéma sur la base de production et rotation de l'identifiant exposé (`credential-rotation.md`).

## Conception réservée aux phases suivantes

Le stockage hors-ligne chiffré, le code PIN, le verrouillage automatique, la suppression et la conservation des données sont décrits dans `offline-privacy-design.md`. Ils ne sont pas implémentés en phase 1.

## Phase 2 : questionnaire et entretien

Ce qui s'ajoute (détail dans [questionnaire-v1.md](questionnaire-v1.md)) :

- Schéma versionné du questionnaire v1 (14 questions du PDF, sections A, B, C), moteur d'affichage conditionnel et de validation, côté serveur et côté application.
- Parcours de l'enquêteur : `enqueteur.html` (tableau de bord) puis `entretien.html` : répondant, consentement, questions, relecture, confirmation, envoi, écran de fin.
- Enregistrement d'un entretien complet par `POST /api/v1/survey/responses` (avec `answers`), en une seule transaction ; lecture du schéma par `GET /api/v1/survey/questionnaires/active`.
- Migration `002_questionnaire_and_respondent.sql` : `responses.questionnaire_id`, table `respondent_identity`, type de contact `other`, immutabilité d'une version publiée.

Commandes supplémentaires :

```bash
cd backend
npm run survey:migrate                  # applique aussi la migration 002 (idempotent)
npm run survey:seed-questionnaire       # publie la version 1 (idempotent, SURVEY_DATABASE_URL requise)
# en conteneur : survey:seed-questionnaire:prod
```

### Test de bout en bout (navigateur réel)

Hors de `npm test` : il demande Playwright, l'API locale avec le module Enquête configuré et un compte enquêteur de démonstration.

```bash
cd survey && npm run build
PLAYWRIGHT_MODULE=<chemin du module playwright> SURVEY_E2E_CHANNEL=msedge \
SURVEY_E2E_EMAIL=<enquêteur> SURVEY_E2E_PASSWORD=<mot de passe> node e2e/interview.e2e.js
```

Il parcourt l'entretien complet sur trois tailles d'écran (360×640, 412×915, tablette 820×1180), contrôle la mise en page (pas de défilement horizontal, cibles tactiles de 44 px au moins, bouton Suivant visible), vérifie l'enregistrement côté serveur et écrit les captures dans `docs/survey/screenshots/phase2/`.

## Phase 3 : tableau de bord administrateur (interface 01)

Référence visuelle : `docs/survey/Design/phase3/admin-dashboard-reference.png`. Page `admin.html` (réservée à `survey_admin`), styles `css/admin.css`, logique `js/dashboard.js` (calculs testés) et `js/admin.js`. La liste des comptes de la phase 1 est déplacée dans `comptes.html` (liens « Enquêteurs » et « Superviseurs »).

Données : uniquement `GET /accounts` et `GET /responses` (lues par pages de 100, 20 pages au plus). Répondants, enquêteurs actifs et équipes sont calculés ; âge, intérêt, voyageurs fréquents, objectif et notifications n'ont pas d'API : état « Données indisponibles ». Les autres rubriques du menu sont marquées « Bientôt ».

Règles de calcul : [dashboard-rules.md](dashboard-rules.md). Gestion des enquêteurs (interfaces 05 à 07, phase 3.5) : [investigators.md](investigators.md), test navigateur `survey/e2e/investigators.e2e.js`. Gestion des superviseurs (interfaces 08 à 10, phase 3.6) : [supervisors.md](supervisors.md), test navigateur `survey/e2e/supervisors.e2e.js`. Idempotence de la création des campagnes (phase 4.1) : section « Idempotence » de [campaigns.md](campaigns.md), test navigateur `survey/e2e/campaign-idempotency.e2e.js`. Gestion des campagnes (interface 02), création (interface 03) et détail d'une campagne (interface 04) : [campaigns.md](campaigns.md), tests navigateur `survey/e2e/campaigns.e2e.js`, `survey/e2e/new-campaign.e2e.js` et `survey/e2e/campaign-detail.e2e.js`. Test navigateur (hors `npm test`) : `survey/e2e/admin-dashboard.e2e.js`, captures dans `docs/survey/screenshots/phase3/admin-dashboard/`.
