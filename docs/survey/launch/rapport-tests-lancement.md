# Rapport de tests — préparation locale du lancement SEN GP Survey

Date : 2026-12-13. Branche `deploy/aws-android-prep` (code non commité). **Tous les tests ont été exécutés en local** (PostgreSQL 18.3 local sur 127.0.0.1:54329, base `sengp_test`). Aucun test n'a touché la production.

## 1. Résultats de cette session (exécutés et lus)
| Contrôle | Commande (dans `backend/`) | Résultat |
|---|---|---|
| Compilation | `npx tsc --noEmit` | exit 0 |
| Lint | `npx eslint src tests --ext .ts` | 0 erreur, 1 avertissement préexistant (`baseUrl` inutilisé dans `mission.admin.service.ts`) |
| Tests unitaires | `npm test` | 10 suites, **101/101** |
| CORS | `npx jest tests/cors.test.ts` | **8/8** (dont 3 nouveaux tests : liste exacte, correspondance stricte, aucun autre sous-domaine) |
| Intégration Survey | `npx jest --config jest.integration.config.js --runInBand tests/integration/survey` | 10 suites, **260/260** |
| Manifeste du ZIP | `sha256sum -c ../docs/survey/launch/backend-zip-manifest.sha256` | 125 OK, 0 échec |
| Archive d'essai (supprimée) | `python -m zipfile -c …` | 125 fichiers, 0 barre oblique inverse, 0 fichier exclu, 6 migrations |

## 2. Preuves de la Phase 4.1 (idempotence de création de campagne)
- **Suite dédiée** `survey-campaign-idempotency.test.ts` : 45 tests, verts dans l'exécution ci-dessus. Elle couvre : migration 006 (table, clé primaire `(account_id, scope, idem_key)`, empreinte SHA-256 sur 32 octets, conservation 72 h, contrainte « tout ou rien ») ; en-tête `Idempotency-Key` ; **rejeu de la réponse initiale avec le même identifiant de campagne** ; **refus de la réutilisation d'une clé avec un autre contenu** (409 `IDEMPOTENCY_KEY_REUSED`) ; atomicité campagne + audit + clé dans une seule transaction (échec d'audit → rien n'est conservé) ; **concurrence** (requêtes simultanées avec la même clé → une seule campagne) ; **réponse perdue** (réessai après coupure → même campagne) ; expiration et purge à 72 h ; en-tête invalide (400) ; comportement hérité sans en-tête.
- **Bout en bout** (exécuté lors de la phase 4.1, avant cette session de préparation) : `campaign-idempotency.e2e.js` 21/21 ; `new-campaign.e2e.js` 142/142 ; tests du front `node --test tests/` 203/203. **Ces trois résultats n'ont pas été relancés dans cette session** (voir §4).
- **Régression :** les 260 tests Survey passent, dont ceux des phases 3.4 à 3.6 (les deux routes supprimées par erreur ont été rétablies).

## 3. Statut réel de la Phase 4.1
**Implémentée et validée en local** : code, migration `006_idempotency_keys.sql`, front, tests, documentation (`docs/survey/campaigns.md`). **Non déployée, non appliquée en production, non commitée.** Elle est donc prête pour la livraison du MVP au sens des preuves locales, mais n'est « terminée » qu'une fois la migration 006 appliquée en production (étape 12 du runbook) et le test d'idempotence refait en production (étape 23, point 6).
Les phases 4.2 à 4.4 (stockage hors ligne, synchronisation, résilience) **ne sont pas commencées** ; le lancement est donc exclusivement en ligne, avec le protocole de terrain du runbook.

## 4. Limites de ces preuves
- Base locale, pas la base de production : le comportement de la connexion TLS, des droits du rôle `survey_app` sur RDS et du réseau App Runner → RDS n'est vérifié qu'en production (étapes 12, 13, 17).
- Les tests de bout en bout et du front n'ont pas été relancés dans cette session de préparation.
- `npx tsc -p tests/tsconfig.json` garde 2 erreurs préexistantes dans `tests/surveyEngine.test.ts` (`interpretation_notes`), sans effet sur les tests ni sur l'image.
- Les scripts de l'annexe A du runbook ont une syntaxe vérifiée mais **n'ont jamais été exécutés** contre AWS.
