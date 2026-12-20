# Dossier de revue technique — S1 (SEN GP Survey isolé)

## Addendum après revue corrective — archive de travail du 15 décembre 2026

La revue a porté sur une copie de `SENGP2-S1-source(1).zip` ; l'archive originale n'a pas été modifiée et ce ZIP ne contient pas de métadonnées Git permettant de vérifier son historique. La copie corrigée contient deux nouvelles migrations (`010_security_and_idempotency.sql`, `011_rate_limiter_fixed_thresholds.sql`), le protocole d'effacement PENDING/APPLIED, les rôles opérateurs séparés et les correctifs de soumission, authentification, CI et frontend. Voir `AUDIT-CORRECTIONS-S1.md` et `CLAUDE-HANDOFF-S1.md` à la racine de l'archive pour le relevé complet et les contrôles qui restent obligatoires.

Les résultats historiques du rapport précédent ne valident pas les nouveaux correctifs : les tests backend/Jest, PostgreSQL et Docker doivent être rejoués par Claude sous Node 24 et 26 dans un environnement de test isolé avant toute fusion ou opération d'infrastructure.

---

**Branche locale** `integration/sengp-survey-isolated-s1` — base `main` = `42f44a522fb4eda762b8a0c762a200d996fa1aee`. **Non poussée, aucune PR.** Aucune opération AWS, Vercel, DNS ou sur la vraie base n'a été effectuée.

## 1. Historique de l’archive source (état historique, avant corrections de cette copie)
| Commit | Contenu |
|---|---|
| `dc18d2b` S1-A | module Survey, 25 routes, migrations 001–008, rôles et droits SQL, TLS RDS, limiteur exact, effacement |
| `aa4e793` S1-B | `app.ts`, `server.ts`, `cors.ts`, diagnostic (image A), `Dockerfile.survey`, `survey.yml`, garde de non-régression |
| `2fcd922` S1-C | frontend, `prepare-deploy.js` (URL API + CSP depuis une seule valeur), compteurs exacts, « Créer un brouillon » |
| `ff7bd01` S1-D | architecture, effacement, runbook G0–G9, infra préparée, rapport de tests |
| `f44636e` | clé d'effacement indépendante et versionnée (migration 009), registre externe (format + adaptateur fichier), référence perdue, tests de migrations |
| *(commit courant)* | adaptateur DynamoDB (client simulé), CLI avec `--ledger-table`, benchmark du limiteur et son workflow Linux, tests CLI réels, rapports |

Cette chronologie décrit l’archive reçue, avant les corrections de cette copie. La copie corrigée conserve les migrations historiques 001–009 et ajoute `010_security_and_idempotency.sql` ainsi que `011_rate_limiter_fixed_thresholds.sql`.

## 2. Par où commencer (ordre de revue conseillé)
1. `docs/survey/architecture-service-survey.md` — modèle, flux réseau, privilèges.
2. **Isolation SQL** : `backend/src/survey/grants.ts` (matrice), `migrate.ts` (bootstrap + `SET ROLE`), `migrations/007_rate_limiter.sql`, `008_…`, `009_…`, puis `010_…` et `011_…` ; tests `schema.test.ts`, `migrations.test.ts`.
3. **Limiteur** : `rateLimit/*`, fonctions SQL de la 007 (verrous consultatifs ordonnés, fenêtre exacte, réservation atomique) ; tests `limiter.test.ts`, `trustProxy.test.ts`.
4. **Authentification et routes** : `auth.ts`, `routes.ts`, `permissions.ts`, `http.ts` ; test de surface `surface.test.ts` (25 routes, limite explicite sur chacune).
5. **Effacement** : `erasureKeys.ts`, `erasure.ts`, `erasureLedger.ts`, `erasureLedgerDynamo.ts`, `cli/*` ; `data-erasure-procedure.md` ; tests `erasure*.test.ts`, `erasureCli.test.ts`.
6. **Isolation du code** : `importIsolation.test.ts`, `scripts/check-sengp-unchanged.js`, `Dockerfile.survey`, `survey-runtime/`.
7. **Frontend** : `survey/scripts/prepare-deploy.js`, `vercel.template.json`, tests `prepare-deploy.test.js`.
8. **Exploitation** : `docs/survey/launch/runbook-lancement.md`, `docs/survey/infra/*`.

## 3. Points de sécurité à contrôler en priorité
- `survey_app` : aucun DDL, aucun DELETE/UPDATE sur réponses/audit, aucun accès direct à `rate_events`, pas de `SET ROLE` ; fonctions `SECURITY DEFINER` à `search_path` fixé, `EXECUTE` retiré à `PUBLIC`.
- TLS RDS strict : bundle épinglé, nom DNS obligatoire, paramètres libres de l'URL refusés, démarrage refusé sinon.
- Échec **fermé** (503 générique) pour toute indisponibilité du limiteur ou de la base ; aucune fuite de configuration (corrigé : code interne `ERASURE_KEY_UNAVAILABLE`).
- Journaux : liste blanche de champs ; aucune IP, e-mail, nom, jeton ni corps de requête ; diagnostic de proxy sans IP, absent de l'image finale (le build échoue sinon).
- Effacement : clé indépendante de `SURVEY_JWT_SECRET`, références versionnées, suppression complète sans tombstone, registre sans donnée personnelle, aucune API publique de recherche.
- Registre DynamoDB : écriture conditionnelle, idempotence après réponse perdue, reprises bornées ; **le service HTTP ne charge jamais ce module** (testé) et `aws-sdk` n'est pas dans l'image.

## 4. Comment rejouer les contrôles localement
```bash
cd backend && npm ci
npm run typecheck && npx tsc --noEmit -p tests-survey/tsconfig.json
npx eslint src/survey tests-survey --ext .ts --max-warnings 0
npm run test:survey                                   # unitaires (sans base)
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/sengp_test npm run test:survey:integration
# TLS : bash tests-survey/tls/gen-certs.sh <dossier> puis SURVEY_TLS_TEST_URL / SURVEY_TLS_TEST_CA / SURVEY_TLS_TEST_WRONG_CA (voir tls.test.ts)
TEST_DATABASE_URL=… npm run survey:bench -- --ops 600 --rounds 4 --concurrency 1,4,10 --out bench.json
cd ../survey && npm test                              # frontend (Node >= 22)
node scripts/check-sengp-unchanged.js origin/main     # depuis la racine du dépôt
```

## 5. Résultats et limites
Voir `test-report-s1.md` (résultats historiques et addendum de cette copie) et `limiter-performance.md` (enquête sur les latences). **Pour cette copie corrigée, non prouvé** : tests backend/Jest sous Node 24/26, PostgreSQL (migrations et intégration), Docker (images A et B), CI GitHub (`survey.yml`), benchmark Linux (`survey-bench.yml`), écriture DynamoDB réelle (table, IAM, chiffrement non créés), diagnostic `trust proxy` sur le vrai service, e2e navigateur.

## 6. Décisions déjà prises (ne pas rouvrir sans motif)
Service App Runner dédié ; une seule branche S1 / une PR ; suppression complète sans tombstone ; clé d'effacement indépendante `SURVEY_ERASURE_HMAC_KEY` (secret séparé, versions conservées) ; registre `sengp-survey-erasure-ledger` (DynamoDB, distinct de RDS) ; référence perdue : procédure administrative manuelle, aucune recherche publique ; migrations 001–008 non réécrites ; limiteur non réécrit (problème non reproduit au niveau du limiteur).

## 7. Autorisations encore nécessaires (chacune distincte)
Push de la branche et PR Draft (puis vérification de la CI GitHub et du build Docker A/B) ; lecture AWS G1a ; création des ressources (ECR, CodeBuild, secrets, IAM, SG, connecteur VPC, **table DynamoDB et ses droits**) ; instantané RDS, accès temporaire, migrations et premier administrateur ; service App Runner et WAF ; projet Vercel ; domaine ; publication du questionnaire V1 (après validation juridique, registre opérationnel, effacement testé de bout en bout).
