# Rapport de tests — S1 (SEN GP Survey isolé)

Exécutions **locales** (Windows, PostgreSQL 16.16 embarqué jetable, base `sengp_test`), données **synthétiques**. **Aucune CI n'a tourné** (rien n'est poussé) ; Docker n'a jamais été exécuté (absent de la machine). Rien n'a été exécuté contre AWS, la vraie base RDS, Vercel ou le DNS.

## Résultats réels
| Contrôle | Node 24 | Node 26 |
|---|---|---|
| Typecheck backend (`tsc --noEmit`) et tests | OK | OK |
| ESLint `src/survey` + `tests-survey` (0 avertissement) / `src tests` principal (0 erreur, 6 avertissements préexistants) | OK | — |
| Tests unitaires Survey (`jest.survey.config.js`, 9 suites) | 133/133 | 133/133 |
| Tests d'intégration Survey, 15 suites (hors TLS) | **329/329** (limiter 25, security 34, campaign-model 48, idempotency 45, detail 27, investigators 23, supervisors 17, campaigns 21, creation 21, interview 25, dashboard-api 15, schema 16, erasure 7, trustProxy 3, smoke 2) **328/329** à la première passe (14 suites vertes), puis `limiter.test.ts` **25/25** après correction (voir ci-dessous) |
| TLS (serveur PostgreSQL local avec TLS, CA de test) | 6/6 | — |
| Frontend (`survey`, `node --test`) | 221/221 | 221/221 |
| Backend principal : tests unitaires | 35/35 | — |

### Node 26 — intégration
Première passe complète : 328/329. L'unique échec était un défaut **du test** (`limiter.test.ts`) : ses pools de test n'avaient pas de gestionnaire d'erreur, et le test « base inaccessible » coupe volontairement leurs connexions ; Node 26 transforme alors l'événement `error` non géré en plantage (Node 24 ne le faisait pas). Correction : gestionnaire d'erreur sur ces pools (inclus dans le commit S1-D). `limiter.test.ts` relancé seul sur Node 26 : 25/25. La passe complète n'a pas été relancée en une seule exécution après ce correctif.

## Non-régression SEN GP
- `scripts/check-sengp-unchanged.js origin/main` : OK — aucun fichier de la plateforme principale n'est modifié (seuls `backend/src/survey`, `backend/tests-survey`, `backend/survey-runtime`, `backend/certs`, `Dockerfile.survey`, jest Survey, scripts de `backend/package.json`, `survey/`, `docs/survey`, `scripts/`, `.github/workflows/survey.yml`, `.gitattributes`).
- Fichiers explicitement inchangés : `backend/src/app.ts`, `backend/src/config/cors.ts`, `backend/src/middlewares/rateLimit.middleware.ts`, routes et contrôleurs principaux, `frontend/`, `website/`, `backend/Dockerfile`, `ci.yml`.
- Lint et tests unitaires du backend principal inchangés et verts. Les **tests d'intégration du backend principal** (`npm run test:integration`) n'ont **pas** été relancés sur cette branche (aucune de leurs dépendances n'est modifiée).

## Limiteur : concurrence et exactitude (tests `limiter.test.ts`, deux pools simulant deux instances)
- 200 tentatives erronées simultanées sur un compte : **exactement 5** réservations, 15 événements en base (aucun partiel).
- 150 échecs par adresse : limite appliquée exactement (150 autorisées, la 151e refusée, compartiment `login_ip_failure`).
- 300 tentatives par adresse (succès compris) : exactement 300, la 301e refusée (`login_ip_total`) ; les succès ne consomment pas le quota d'échecs.
- 40 comptes derrière une même adresse : 40 connexions valides, 40 erreurs de saisie, 40 reconnexions, **aucun blocage** ; 120 tentatives totales, 40 échecs.
- Deux instances : compteurs partagés (5 sur 6). `rate_consume` : exactement la limite sous 60 appels concurrents.
- Succès et échec concurrents : chacun ne touche que son `request_id`. Finalisation idempotente ; contradictoire, clé non correspondante et réservation inconnue refusées.
- Processus interrompu après réservation : événements `pending` restent comptés ; ils expirent après 15 minutes.
- Frontières temporelles (±1 s autour de 15 minutes) et `Retry-After` (plus ancien événement, (n − limite + 1)-ième plus ancien, maximum entre compartiments).
- Échec fermé : sans EXECUTE sur le limiteur → login, lectures et écritures en **503 générique** ; base inaccessible → 503, `/ready` 503 sans détail, `/health` 200.

### Performance du limiteur (mesurée, 300 appels séquentiels, machine au repos, PostgreSQL 16 local)
| | p50 | p95 | max |
|---|---:|---:|---:|
| `SELECT 1` (référence) | 0,58 ms | 0,81 ms | 1,08 ms |
| `rate_consume` | 1,99 ms | 3,02 ms | 99,2 ms |
| réservation + finalisation (2 appels) | 4,55 ms | 5,88 ms | 62,4 ms |

Surcoût p95 d'une consommation : **≈ 2,2 ms** (objectif < 10 ms atteint **localement**, séquentiel, une connexion). Une première mesure sur machine chargée donnait un p95 de ≈ 52 ms : la valeur dépend fortement de la charge de la machine ; à **reconfirmer sur la CI Linux** et sous charge concurrente représentative avant de s'y fier.

## Ce qui n'a PAS été exécuté ni prouvé
- Le workflow `.github/workflows/survey.yml` (jamais lancé), le job Docker (construction des images A et B, démarrage, absence de diagnostic dans l'image B) et le job TLS CI (serveur PostgreSQL du runner).
- À la place, une **simulation sans Docker** a été faite : compilation, `npm ci --omit=dev` du `survey-runtime`, suppression des fichiers de diagnostic, puis démarrage réel : image B sans aucune trace du diagnostic ; `/health` 200, `/ready` 200, routes SEN GP et routes supprimées en 404, routes métier sans jeton en 401 ; jeton de diagnostic ignoré par B ; production refusant `sslmode=disable`, l'absence de `SURVEY_TRUST_PROXY_HOPS` et une adresse IP à la place du nom DNS, sans mot de passe dans les journaux ; image A : seulement `/health` et le diagnostic (204 à usage unique, aucune adresse écrite). Ce n'est **pas** une preuve de build Docker.
- Le diagnostic `trust proxy` sur le **vrai** service App Runner (mesure à la porte G5).
- Le test e2e navigateur (`survey/e2e`, Playwright) : non lancé ; ses textes ont seulement été alignés.
- Les opérations AWS, Vercel et DNS.
