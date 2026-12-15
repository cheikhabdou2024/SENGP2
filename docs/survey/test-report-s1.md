# Rapport de tests — S1 (SEN GP Survey isolé), version actualisée

## Addendum — corrections de revue appliquées à l'archive de travail (15 décembre 2026)

Le rapport historique ci-dessous documente les validations effectuées avant les correctifs de cette archive. Les nouvelles corrections (migrations 010/011, saga PENDING/APPLIED, opérateurs SQL distincts, idempotence de POST, correctifs d'authentification et CI) **n'ont pas été validées par les anciennes exécutions Node 24/26 mentionnées plus bas**. Ne pas interpréter ces anciens résultats comme une validation de la présente archive corrigée.

Vérifications réellement exécutées sur la copie corrigée par la revue :
- Frontend `survey`: **221/221 tests passés** sous Node 22.16.0.
- `node --check` : tous les fichiers JavaScript de `survey/` et `backend/` passés.
- Transpilation syntaxique TypeScript via TypeScript 5.8.3 : **101 fichiers analysés, aucune erreur syntaxique**. Ce contrôle ne remplace pas `tsc --noEmit` ni une vérification de types.
- Workflow GitHub Actions YAML : syntaxe parsée correctement par PyYAML.
- Les tests Jest/backend, PostgreSQL, TLS, migrations 001–011, intégration, Docker, CI GitHub, benchmark Linux et AWS réel **n'ont pas été exécutés** dans l'environnement de revue. Le runtime présent était Node 22.16.0 alors que `backend/package.json` exige Node 24 ou 26 ; l'installation des dépendances a expiré ; Docker et PostgreSQL étaient absents.

L'adaptateur DynamoDB et sa simulation ont été étendus à `UpdateItem`, transition conditionnelle, réconciliation conditionnelle d'un identifiant historique et garde-fous monotones, mais les tests correspondants restent à rejouer sous Node 24/26 dans l'environnement backend prévu.

---

Exécutions **locales** (Windows, PostgreSQL 16.16 embarqué jetable, bases `sengp_test` et `sengp_main_test`), données **synthétiques**. **Aucune CI GitHub n'a tourné** et **Docker n'a jamais été exécuté** (rien n'est poussé ; Docker absent de la machine). Rien n'a été exécuté contre AWS, la vraie base RDS, Vercel ou le DNS.

## Compléments après la revue (registre DynamoDB, performance du limiteur)
Ajouts : adaptateur de production du registre DynamoDB (`erasureLedgerDynamo.ts`, SDK `aws-sdk` v2 déjà présent dans le backend, chargé à la demande, **hors image et hors service HTTP**), commandes `--ledger-table`, benchmark du limiteur (`npm run survey:bench`), workflow Linux manuel `survey-bench.yml`, tests des commandes d'administration en processus réel.

| Contrôle (relancé après ces ajouts) | Node 24.24.0 | Node 26.15.0 |
|---|---|---|
| Typecheck backend + tests ; ESLint `src/survey` + `tests-survey` (`--max-warnings 0`) | OK | OK |
| Tests unitaires Survey (12 suites, dont **adaptateur DynamoDB sur client simulé : 13 tests**) | **161/161** | **161/161** |
| Intégration ciblée (6 suites : erasure, erasureCli, schema, migrations, smoke, trustProxy) | **43/43** | **43/43** |

- **Adaptateur DynamoDB** (client simulé en mémoire, aucun réseau ni table AWS) : écriture conditionnelle `attribute_not_exists(request_hmac)`, doublon détecté, idempotence (rejouer la même entrée renvoie « written » sans second élément), **réponse perdue après écriture réussie** (la reprise relit l'élément et conclut « written »), reprises avec attente exponentielle sur erreurs transitoires (limitation, 5xx, réseau), échec explicite et retryable à épuisement **sans écriture supposée**, échec immédiat sans reprise pour les erreurs permanentes (droits, table absente, validation) sans contenu sensible dans le message, lecture par Scan paginé fortement cohérent avec validation stricte, et **compatibilité avec l'adaptateur fichier** (mêmes résultats sur doublon, idempotence et lecture).
- **Commandes réelles** (`erasureCli.test.ts`) : effacement par référence avec registre, répétition (code 2, sans doublon), refus sans registre / avec deux registres / registre illisible (rien n'est supprimé), référence perdue (recherche puis effacement d'un seul entretien), rejeu du registre.
- **Non couvert** : le chemin « suppression réussie mais écriture du registre impossible » (code de sortie 3, ligne affichée pour inscription manuelle) est écrit mais **non testé** ; l'écriture DynamoDB réelle n'a pas été exécutée (aucune table).
- **Les passes complètes Node 24 / 26 de la section suivante n'ont pas été relancées en entier** après ces ajouts : seules les suites concernées l'ont été (ci-dessus).

## Passes complètes (une exécution complète par version de Node)
| Contrôle | Node 24.24.0 | Node 26.15.0 |
|---|---|---|
| Typecheck backend + tests Survey (`tsc --noEmit`) | OK | OK |
| Tests unitaires Survey (11 suites) | **145/145** | **145/145** |
| Tests d'intégration Survey (17 suites, **TLS compris**, 0 ignoré) | **346/346** | **346/346** |
| Frontend (`survey`, `npm test`, 221 tests) | **221/221** | **221/221** |
| ESLint `src/survey` + `tests-survey` (`--max-warnings 0`) | OK (relancé après un nettoyage d'une variable inutilisée dans un test, sans relancer la passe complète) | — |

Détail des 17 suites d'intégration (Node 24) : tls 6, campaign-model 48, campaign-idempotency 45, limiter 25, campaign-creation 21, campaigns 21, security 34, investigators 23, interview 25, campaign-detail 27, **erasure 12**, supervisors 17, dashboard-api 15, **migrations 6**, trustProxy 3, schema 16, smoke 2.

Les suites TLS tournent contre un serveur PostgreSQL local **avec TLS** et une CA de test (bonne CA, mauvaise CA, bon nom d'hôte, adresse IP absente du certificat, bundle RDS officiel contre un serveur de test, serveur sans TLS : refus ; pool de l'application chiffré).

### Correctifs apportés pendant ces contrôles
- **Frontend sur Node 24** : la commande `node --test tests/` (dossier) échoue sur Node 24 (« Cannot find module … tests »). Corrigée : `node --test "tests/*.test.js"` (`engines` >= 22). *Rectification* : le compte rendu précédent annonçait « frontend 221/221 sur Node 24 » ; ce résultat avait en réalité été obtenu avec Node 20 par défaut. Il est maintenant **réellement** mesuré sur Node 24 et Node 26.
- **Fuite d'un code d'erreur de configuration** : sans clé d'effacement, `POST /responses` répondait 503 avec le code interne `ERASURE_KEY_UNAVAILABLE`. Détecté par le nouveau test ; le code est retiré (503 générique).
- Référence d'effacement sans version `v0`, refusée.

## Historique des tests de migrations 001 à 009 (avant la présente copie corrigée)
- Les assertions ci-dessous portent sur l’état historique testé avant l’ajout des migrations 010 et 011. Elles ne valident pas ces deux migrations dans la présente copie.
- Seule la 007 s'exécute sous `survey_rate_owner`. Tous les objets du schéma `survey` appartiennent à `survey_owner` ou `survey_rate_owner` (aucun à un rôle de connexion). Aucune migration ne cite `public.` ni ne crée d'extension ; **l'instantané du schéma `public` (objets, propriétaires, droits, colonnes, fonctions, ACL) est identique avant et après**.
- Privilèges réels comparés à la matrice de référence, table par table (survey_app et survey_erasure), séquences, fonctions SECURITY DEFINER (7, `search_path` fixé, EXECUTE retiré à PUBLIC), `survey_rate_owner` sans accès aux données métier ; `survey_app` ne peut pas lire `public.users`, supprimer/modifier réponses ou journal, lire `rate_events`, faire `SET ROLE`, créer des objets, lire des fichiers.
- Les migrations correctives 010/011 et les nouveaux tests correspondants restent à exécuter sous Node 24/26 et PostgreSQL avant fusion.

## Effacement, clé indépendante, registre, rejeu (`erasure.test.ts`, `erasureKeys.test.ts`, `erasureLedger.test.ts`)
Données synthétiques locales uniquement :
- référence `v<N>-` + 128 bits, remise une fois, seul le HMAC et la version sont stockés ; introuvable en clair dans aucune table ;
- **la rotation de `SURVEY_JWT_SECRET` n'invalide aucune référence** ; rotation de la clé d'effacement : référence de version 1 utilisable avec la clé 1 conservée, échec explicite et **aucune suppression** sans elle ; sans clé, aucun entretien n'est enregistré (503 générique) ;
- suppression complète sans tombstone, autres répondants intacts, compteurs recalculés (`meta.total` suit les entretiens conservés) ; registre et audit sans donnée personnelle ; idempotence ; atomicité ;
- registre externe (adaptateur fichier, détection des doublons, format strict, correspondance DynamoDB et condition d'écriture) et **rejeu après « restauration »** idempotent, sans doublon ;
- référence perdue : recherche administrative **bornée** (période obligatoire), sans nom en sortie, cas aucune / une / plusieurs correspondances ; effacement par identifiant d'**un seul** entretien sans toucher à l'homonyme.

## Non-régression SEN GP
- `scripts/check-sengp-unchanged.js origin/main` : voir l'exécution finale ci-dessous ; aucun fichier de la plateforme principale n'est modifié (seuls les chemins Survey, `backend/package.json` pour ses `scripts`, `.gitattributes`, `scripts/`, `.github/workflows/survey.yml`).
- Backend principal : ESLint `src tests` **0 erreur** (6 avertissements préexistants), tests unitaires **35/35**, tests d'intégration du backend principal (`npm run test:integration` sur une base dédiée `sengp_main_test`) **7/7**.
- Fichiers inchangés : `backend/src/app.ts`, `config/cors.ts`, `middlewares/rateLimit.middleware.ts`, routes et contrôleurs principaux, `frontend/`, `website/`, `backend/Dockerfile`, `ci.yml`.

## Limiteur : concurrence et exactitude
Inchangé et revalidé dans les deux passes : 200 tentatives simultanées sur un compte → exactement 5 ; 150 échecs et 300 tentatives par adresse appliqués exactement ; 40 utilisateurs derrière une adresse sans blocage ; deux instances partagent les compteurs ; succès/échec concurrents isolés par `request_id` ; `pending` compté jusqu'à expiration ; frontières de fenêtre et `Retry-After` ; échec fermé (503 générique) sans limiteur ou sans base.

### Performance du limiteur — mesure de la passe complète (300 appels séquentiels). **Voir `limiter-performance.md` pour l'enquête ; l'explication « bruit de la machine » donnée plus bas est RETIRÉE : les arrêts d'environ 1 s sont reproduits, non attribuables au limiteur (exécution serveur ≤ 2,4 ms, boucle d'événements ≤ 41 ms) et leur cause n'est pas identifiée.**
| Passe | `SELECT 1` p95 | `rate_consume` p50 / p95 / max | réservation + finalisation p50 / p95 / max |
|---|---:|---|---|
| Node 24 | 0,26 ms | 1,4 / 2,4 / 25,9 ms | 4,4 / 6,0 / 81,8 ms |
| Node 26 | 0,97 ms | 2,0 / 3,0 / 47,2 ms | 5,5 / **29,2** / **1 151** ms |

Surcoût p95 d'une consommation ≈ **2 ms** (objectif < 10 ms atteint, séquentiel, une connexion). **Réserve** : pendant la passe Node 26, la réservation + finalisation a eu un p95 de 29 ms et un maximum de 1,15 s. Reproduit depuis dans le benchmark dédié (pics de 0,8 à 1,07 s dans 3 passes sur 18, y compris avec le vidage du journal au COMMIT désactivé) ; non dû au temps d'exécution serveur ni au processus client ; cause non identifiée. Mesure sous Linux avec concurrence représentative : workflow `survey-bench.yml`, à lancer après autorisation de push.

## Ce qui n'a PAS été exécuté ni prouvé
- Le workflow `survey.yml` (jamais lancé) ; le job Docker (construction des images A et B, démarrage, absence de diagnostic dans l'image B) ; le job TLS de la CI (serveur PostgreSQL du runner).
- Le benchmark Linux (`survey-bench.yml`) : non exécuté.
- À la place, une **simulation sans Docker** (compilation, `npm ci --omit=dev` de `survey-runtime`, suppression des fichiers de diagnostic, démarrage réel) a été faite avant ces décisions ; elle n'a pas été refaite après l'ajout de la clé d'effacement obligatoire en production, et ce n'est **pas** une preuve de build Docker.
- L'écriture réelle dans DynamoDB (table, IAM, chiffrement : non créés, non implémentés).
- Le diagnostic `trust proxy` sur le vrai service App Runner (G5) ; le test e2e navigateur (`survey/e2e`, Playwright) ; toute opération AWS, Vercel ou DNS.

## Validation de l'archive corrigée (15 décembre 2026) — résultats réels

Exécution locale uniquement (Windows, PostgreSQL 16.16 jetable, TLS local), commit `427f8a5` + correctifs ci-dessous.

| Contrôle | Node 24.24.0 | Node 26.15.0 |
|---|---|---|
| typecheck `src` + `tests-survey` | OK | OK |
| ESLint `src/survey tests-survey --max-warnings 0` | OK | OK |
| tests unitaires Survey | 168/168 (12 suites) | 168/168 |
| intégration Survey (migrations 001–011, rôles, limiteur, effacement, trust proxy, TLS) | 354/354 (18 suites, 0 ignoré) | 354/354 |
| frontend `survey/` | 225/225 | 225/225 |
| backend principal (unitaires 35/35, ESLint : 0 erreur, 6 avertissements existants) | OK | — |
| `check-sengp-unchanged.js origin/main` | aucun fichier SEN GP modifié | — |

Premier passage sur l'archive telle que reçue (avant correctifs) : typecheck en échec (3 erreurs), 1 test unitaire et 53 tests d'intégration en échec. Causes, toutes corrigées :

- `erasure.ts` : le paramètre par défaut `crypto.randomUUID()` était typé comme gabarit de chaîne ; annotation `string`.
- Le rôle d'effacement n'avait pas `UPDATE` sur `erasure_log` alors que l'effacement le met à jour (8 tests). `UPDATE` ajouté à la matrice. Le rejeu n'écrit plus dans `audit_log` (le rôle n'y a pas `UPDATE`) : il ajoute une ligne `respondent.erase_replayed`.
- Le déclencheur de la migration 010 interdit à `survey_app` de créer un administrateur : l'assistant de test `mkAccount` le faisait (40 tests). Il passe désormais par la connexion privilégiée, comme en production.
- Tests périmés par les nouvelles règles : seuil d'écriture fixé à 120 (test limiteur), connexion d'un compte suspendu → 401 uniforme (le message du frontend le dit), ajout idempotent au registre, `target_id` d'audit = `operation_id`, simulateur DynamoDB qui mutait les paramètres enregistrés.
- Fichiers hors périmètre Survey touchés par l'archive (`.gitignore`, `.claude/settings.local.json`, description de `backend/package.json`) : rétablis tels que dans `main`.

Non exécutés (inchangé) : build Docker des images A/B, CI GitHub, benchmark Linux, DynamoDB réel, mesure `trust proxy` sur le service réel, tests e2e navigateur.

## Clé d'effacement différée (option B) et buildspec G1b (15 décembre 2026)

Validation locale (Node 24.24.0 et 26.15.0, PostgreSQL 16.16 jetable, TLS inclus), après les changements :
- typecheck `src` et `tests-survey`, ESLint (`--ext .ts --max-warnings 0`) : OK ;
- tests unitaires Survey : 193/193 sur les deux versions (dont `collection` et `archiveStamp`) ;
- tests d'intégration Survey : 370/370 sur Node 26 ; sur Node 24, 369/370 au passage complet (un délai de 60 s dépassé dans un `beforeAll` de `survey-campaign-idempotency` pendant une charge anormale de la machine), puis la suite concernée relancée seule : 45/45 ;
- frontend : 227/227 sur les deux versions ;
- garde de périmètre `check-sengp-unchanged.js` : OK.

Nouveaux tests : `unit/collection.test.ts` (état de la collecte, politique de démarrage, garde de route, prérequis de publication), `unit/archiveStamp.test.ts` (commentaire du ZIP), `integration/survey-collection-disabled.test.ts` (administration sans clé, 503 `COLLECTION_DISABLED` sans aucune écriture, publication refusée sans prérequis, CLI de publication en processus réel, **démarrage du vrai serveur en `NODE_ENV=production`** : sans clé il écoute, avec clé invalide il échoue). Le test de démarrage sans clé échoue bien avec l'ancien `server.ts` (vérifié).

Non testé localement : les commandes `docker` réelles de `survey-image-checks.sh` et du buildspec (Docker indisponible) ; elles ne s'exécuteront pour la première fois que dans CodeBuild ou dans la CI après un push.
