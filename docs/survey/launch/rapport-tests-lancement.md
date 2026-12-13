# Rapport de tests — préparation locale du lancement SEN GP Survey

Vérifications du **2026-12-13**, branche `deploy/aws-android-prep`. **Tous les tests ont été exécutés en local** ; aucun n'a touché la production, AWS, Vercel ou RDS.

Deux sessions de vérification, le même jour :
- **Session A — préparation :** exécution des contrôles du backend, avant le premier commit.
- **Session B — vérification du commit :** relance des tests du front et des tests de bout en bout, avant le premier commit (`a020483`).

Les résultats ci-dessous sont ceux que j'ai lus dans la sortie des commandes. Les commandes sont indiquées lorsqu'elles figurent dans les traces ; sinon, seul le résultat l'est.

## 1. Résultats par session

### Backend — session A uniquement (non relancé en session B)
| Contrôle | Commande | Résultat |
|---|---|---|
| Compilation TypeScript | `npx tsc --noEmit` (dans `backend/`) | réussie (code de sortie 0) |
| ESLint | `npx eslint src tests --ext .ts` | 0 erreur ; 1 avertissement préexistant (`baseUrl` inutilisé dans `mission.admin.service.ts`) |
| Tests unitaires | `npm test` | 10 suites, **101/101** |
| Tests CORS | `npx jest tests/cors.test.ts` | **8/8**, dont 3 nouveaux tests : liste exacte des origines, correspondance stricte, aucun autre sous-domaine autorisé |
| Intégration Survey | `npx jest --config jest.integration.config.js --runInBand tests/integration/survey` | 10 suites, **260/260** (dont les 45 tests de la suite d'idempotence) |
| Manifeste | `sha256sum -c` sur `backend-zip-manifest.sha256` | 125 OK, 0 échec |

Environnement : PostgreSQL 18.3 local jetable (127.0.0.1:54329, base `sengp_test`).

### Front et bout en bout — session B (relancés, résultats lus)
| Contrôle | Commande | Résultat |
|---|---|---|
| Tests du front | `npm test` dans `survey/` (`node --test tests/`) | **203/203**, 0 échec |
| E2E idempotence Phase 4.1 | `node e2e/campaign-idempotency.e2e.js` | **21/21** (exécuté deux fois, 21/21 les deux fois) |
| E2E création de campagne | `node e2e/new-campaign.e2e.js` | **142/142** |

Environnement des E2E : PostgreSQL jetable local (base `sengp_demo`, migrations 001 à 006 appliquées, questionnaire V1 publié, comptes de démonstration administrateur / superviseur / enquêteur), API Express locale sur 127.0.0.1:5000 avec le module Survey activé, navigateur Edge piloté par Playwright. Les captures ont été écrites **hors du dépôt**. La base et l'API ont été arrêtées après les tests (aucun port d'écoute restant).

Remarque : les premières tentatives de l'E2E de création de campagne ont échoué sur la connexion, parce que la base de démonstration n'avait pas encore de comptes superviseur et enquêteur. C'était une lacune de préparation de l'environnement, pas un défaut du code. Après création de ces comptes, l'E2E a donné 142/142.

### Manifeste — session B
- `sha256sum -c ../docs/survey/launch/backend-zip-manifest.sha256` (dans `backend/`) : **125 fichiers vérifiés, 125 OK, 0 échec**.
- La liste des fichiers de `backend/src` correspond à celle du manifeste (comparaison `diff` sans écart).

### Vérifications complémentaires — session B
- `frontend/` et `website/` : aucune modification.
- `git diff --check` : avertissements de fins de ligne CRLF (fichiers suivis modifiés) et une ligne vide en fin de fichier dans `survey/tests/campaigns.test.js`. Ces avertissements sont **documentés ici et n'ont pas été corrigés** (aucune incidence fonctionnelle).
- Recherche de secrets dans les fichiers ajoutés : aucun secret ; seuls des exemples avec des valeurs fictives, des adresses de test fictives et des adresses locales.

## 2. Preuves de la Phase 4.1 (idempotence de création de campagne)
- **Suite dédiée** `survey-campaign-idempotency.test.ts` : 45 tests (session A, dans les 260/260). Elle couvre la migration 006 (table, clé primaire `(account_id, scope, idem_key)`, empreinte SHA-256 sur 32 octets, conservation de 72 h, contrainte « tout ou rien »), l'en-tête `Idempotency-Key`, le rejeu de la réponse initiale avec le même identifiant de campagne, le refus de la réutilisation d'une clé avec un autre contenu (409 `IDEMPOTENCY_KEY_REUSED`), l'atomicité campagne + audit + clé, la concurrence, la réponse perdue, l'expiration et la purge, l'en-tête invalide (400) et le comportement sans en-tête.
- **Bout en bout** (session B) : 21/21, avec réponse perdue simulée dans un vrai navigateur.
- **Régression :** les 260 tests d'intégration Survey passent, y compris ceux des phases 3.4 à 3.6.

## 3. Statut réel de la Phase 4.1
**Validée en local seulement** : code, migration `006_idempotency_keys.sql`, front, tests et documentation.
- **Non validée en production :** la migration 006 n'est **pas appliquée** en production, et le test d'idempotence en production (étape 23 du runbook) n'a pas été fait.
- **Aucun déploiement** n'a été effectué (ni backend, ni front, ni domaine).
- **Phases 4.2 à 4.4** (stockage hors ligne, synchronisation, résilience) : **non commencées**. Le lancement est exclusivement en ligne, avec le protocole de terrain du runbook.

## 4. Limites restantes
- **Aucun test sur l'infrastructure AWS de production** : le TLS vers RDS, les droits du rôle `survey_app` sur la vraie base, le réseau App Runner → RDS, l'image construite par CodeBuild et le comportement du domaine `campagne.sengp.co` ne sont vérifiables qu'en production (étapes 7, 12, 13, 17, 21 du runbook).
- **Les tests du backend n'ont pas été relancés en session B** : leurs résultats proviennent de la session A, sur le même code (aucun fichier fonctionnel modifié entre les deux sessions, hors le rapport).
- `npx tsc -p tests/tsconfig.json` garde 2 erreurs préexistantes dans `tests/surveyEngine.test.ts` (`interpretation_notes`), sans effet sur les tests ni sur l'image.
- Les scripts de l'annexe A du runbook ont une syntaxe vérifiée (`node --check`) mais n'ont **jamais été exécutés** contre AWS.
- Le runbook n'a pas été exécuté : aucune de ses étapes de production n'a été lancée.
