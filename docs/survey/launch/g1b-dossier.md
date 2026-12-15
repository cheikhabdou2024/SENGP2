# Dossier G1b : construction et publication des images (PROPOSITION, rien n'est exécuté)

Statut : préparation ET mise au point locale terminées (option B et buildspec réalisés et testés localement). Aucune écriture S3, aucun build, aucune image ECR : G1b reste à autoriser.

## 0. Constats de la préparation (lecture seule)

| Contrôle | Résultat |
|---|---|
| Projet CodeBuild `sengp-survey-build` | Source S3 `survey/survey-src.zip` du compartiment de build existant, image `standard:7.0`, mode privilégié, hors VPC, délai 30 min, variables `ECR_REPO` et `IMAGE_TAG`. Buildspec inline : celui du dépôt (non corrigé). |
| Rôle `sengp-survey-codebuild` | Aucune politique gérée attachée. Une politique inline : lecture `s3://<compartiment>/survey/*`, jeton ECR, envoi vers le SEUL dépôt `sengp-survey`, journaux de CE projet. Simulation : `GetSecretValue`, `rds-db:connect`, `iam:CreateRole`, `apprunner:UpdateService` = implicitDeny. |
| WAF `sengp-survey-waf` | Action par défaut `Block`. Règle `allow-operators` priorité 0, action **`Allow`** (pas Count), sur le jeu d'IP `sengp-survey-operators`. |
| Jeu d'IP des opérateurs | UNE adresse IPv4 en /32 (celle de la machine de travail au moment de G2). Aucune IPv6. À compléter avant G5 si d'autres opérateurs doivent accéder. |
| Compartiment de build | Chiffré AES256. **Pas de versionnement** : aucune « version d'objet » n'existe ; l'intégrité reposera sur le SHA-256 et un total de contrôle S3. |
| Dépendances réseau de l'API HTTP | Aucune connexion sortante hors PostgreSQL. Le service HTTP n'importe ni `erasure.ts` ni les adaptateurs de registre (réservés aux CLI d'opérateur) : DynamoDB n'est utilisé que par les CLI, jamais par App Runner. Aucun NAT ni endpoint n'est justifié pour la première mise en ligne. |
| CI existante | Le job `docker` teste l'image B en `NODE_ENV=test` (absence de diagnostic, de code SEN GP, de dépendances tierces, de secrets, utilisateur non root, santé, 404 hors routes Survey, 401 sans jeton). Ce mode **ne détecte pas** l'exigence HMAC de la production (voir §2). |

## 1. Périmètre exact de G1b

1. Produire l'archive depuis un commit propre et identifié (après la correction du §2 et son commit).
2. Téléverser l'archive et son manifeste sous le préfixe S3 `survey/`.
3. Lancer `sengp-survey-build` avec un buildspec corrigé (surcharge au lancement, **sans modifier le projet ni son rôle**).
4. Construire A (`<sha12>-diag`) et B (`<sha12>`) depuis la MÊME archive, les tester, puis les pousser dans ECR.
5. Vérifier tags, empreintes et métadonnées.

Aucun service App Runner, aucune migration, aucune modification du WAF, de Vercel ou du DNS.

## 2. Blocage HMAC : option B RÉALISÉE (voir le rapport de validation)

**Constat.** `server.ts` appelle `requireErasureKeyring()` au démarrage dès que `NODE_ENV=production` et sort en échec si la clé est absente. Or `SURVEY_ERASURE_HMAC_KEY` est reportée à G9 : l'image B ne démarrerait pas.

**Ce qui est déjà fermé (fail-closed) sans la clé :**
- `getActiveQuestionnaire` et `loadPublishedQuestionnaire` lèvent 503 si la clé manque et qu'un questionnaire actif existe ;
- `submitInterview` convertit l'absence de clé en `SurveyError 400 « Invalid erasure reference »` : fermé, mais le code d'erreur est trompeur ;
- les CLI d'effacement exigent la clé (`requireErasureKeyring`).
Les fonctions administratives (connexion, comptes, campagnes en brouillon, supervision) ne dépendent pas de la clé.

**Modification proposée (option B), à valider avant tout code :**
1. `server.ts` : en production, appeler `loadErasureKeyring()` au lieu de `requireErasureKeyring()` :
   - clé **présente mais invalide** (trop courte, égale au secret JWT, version ou JSON invalide) : le démarrage échoue toujours (`fail('config')`) ;
   - clé **absente** : le service démarre, journalise `{event:'collection_disabled', reason:'erasure_key_absent'}` (sans valeur), et la collecte reste refusée.
2. `responses.service.ts` (`submitInterview`) : l'absence de clé répond **503** `Service temporarily unavailable` (comme les deux autres chemins), au lieu de 400. Le 400 reste réservé à une référence malformée ou à une mauvaise version.
3. Frontend (`tableau.js` et page d'entretien) : un 503 sur le questionnaire actif désactive aussi « Nouvel entretien » avec le message « La collecte n'est pas encore ouverte » (aujourd'hui seul le 404 le fait), pour ne pas afficher un entretien impossible.
4. À examiner (CLI de publication/seed) : refuser la publication d'un questionnaire tant que la clé n'est pas configurée dans l'environnement de l'opérateur, afin qu'aucune campagne active ne puisse exister sans clé.

**Tests à ajouter :**
- démarrage production sans clé : le serveur écoute, `/health` = 200 ;
- démarrage production avec clé invalide (courte, égale au JWT, version hors plage) : échec ;
- sans clé, avec campagne active et questionnaire publié : `GET /questionnaires/active` = 503, `POST /responses` = 503 et **aucune ligne** insérée dans `survey.responses` ;
- sans clé : routes administratives (connexion, enquêteurs, superviseurs, campagnes brouillon) = comportement normal ;
- avec clé valide : comportement actuel inchangé (suite existante verte).
Exécution sur Node 24 et 26, intégration comprise, puis CI GitHub.

**Risques.** (a) Oubli de la clé avant la collecte : sans effet de sécurité (la collecte reste refusée), mais fonctionnellement bloquant ; G9 garde la case « clé provisionnée + entretien de test sur base jetable » comme condition. (b) Un 503 à répétition pourrait masquer un incident de configuration : le journal `collection_disabled` au démarrage le signale. (c) Aucun affaiblissement : on ne génère aucune clé provisoire et aucune règle de sécurité n'est assouplie.

**Option A (provisionner la clé avant G5)** reste possible mais contredit le report décidé et ajoute un secret sensible avant qu'il serve.

## 3. Provenance de l'archive

Prérequis avant tout téléversement :
1. Toutes les corrections voulues sont **commitées** sur `integration/sengp-survey-isolated-s1` (état actuel : HEAD `a4f74b6`, arbre propre, rien d'indispensable ne vit uniquement dans le scratchpad). La correction du §2 et le buildspec du §4 deviendront des commits avant l'archive.
2. `node scripts/make-survey-archive.js --out <dossier>` : refuse un `backend/` modifié ; utilise `git archive` du commit HEAD (donc sans fichier non suivi, sans `.env`, sans `node_modules`). Produit `survey-src.zip`, `survey-src.manifest.json` (SHA-256, taille, SHA du commit complet) et `survey-src.zip.sha256`.
3. Contrôle de contenu avant envoi : la liste du ZIP ne contient ni `.env*`, ni `node_modules/`, ni clé ou certificat privé (le bundle CA RDS public est attendu), et `Dockerfile.survey` est à la racine.
4. Le dossier de sortie est conservé hors du dépôt avec les trois fichiers.

## 4. Contrôle d'intégrité et de provenance corrigé (buildspec)

Défaut actuel : `sha256sum survey-src.zip 2>/dev/null || true` ne vérifie rien (le ZIP n'existe pas dans le répertoire de build, CodeBuild l'a extrait, et l'échec est masqué).

Correction réalisée (fichier `docs/survey/infra/buildspec-survey.yml`, passé à `start-build` en surcharge : le projet et son rôle ne sont pas modifiés) :
- variables passées au lancement : `EXPECTED_SHA256` (du manifeste), `SOURCE_COMMIT` (SHA complet), `IMAGE_TAG` (12 premiers caractères du commit), `ARCHIVE_BUCKET` ;
- le buildspec **retélécharge l'objet S3 d'origine** et **échoue** si son SHA-256 diffère de `EXPECTED_SHA256` ;
- il lit le **commentaire du ZIP** (les 40 derniers octets, après l'enregistrement de fin de 22 octets, sans `unzip` : `tail`, `head`, `od`) et **échoue** s'il diffère de `SOURCE_COMMIT` ;
- il vérifie la cohérence du manifeste S3 (sha256 et commit), l'absence de `.env`/`node_modules` et que les deux tags n'existent pas déjà ;
- images étiquetées avec le commit et le SHA-256 de l'archive ; les empreintes (digests) sont journalisées après la poussée ;
- **aucune commande de contrôle n'est masquée** (`set -euo pipefail`, aucun `|| true`) ;
- **la poussée est la dernière commande de la phase `build`**, après `survey-image-checks.sh run` ; `post_build` (qui s'exécute même après un échec) ne pousse rien et échoue si `CODEBUILD_BUILD_SUCCEEDING` n'est pas 1.

**Point découvert pendant la mise au point :** `git archive <commit>:backend` n'écrit **aucun** commentaire (son argument est un arbre). `scripts/make-survey-archive.js` inscrit donc maintenant lui-même le SHA du commit comme commentaire du ZIP (fonction `stampZipComment`, testée), avant de calculer le SHA-256 du manifeste.

**Disponibilité de `unzip` :** non vérifiée dans l'image `aws/codebuild/standard:7.0` (Docker et accès à l'image indisponibles localement), **donc non utilisé** : la lecture du commentaire n'utilise que des outils coreutils présents dans toute image Ubuntu.

**Ce qui a été testé localement (sans AWS ni Docker) :** la phase `pre_build` extraite du YAML a été exécutée contre une vraie archive estampillée, avec des doublures de `aws` et `docker` : cas nominal OK ; SHA-256 erroné, commit erroné, tag incohérent, tag déjà existant, variable manquante, ZIP altéré d'un octet, ZIP sans commentaire : **tous refusés** ; la phase `build` avec contrôles en échec : **0 poussée** (2 constructions) ; avec contrôles OK : 2 poussées, en dernier ; `post_build` après un échec : refus. Les fonctions de comportement de `survey-image-checks.sh` (`behavior-a`, `behavior-b`) ont été exécutées contre de vrais serveurs Survey locaux (A et B) et refusent un serveur qui n'est pas l'image A. **Non testé :** les commandes `docker` réelles (`static`, `run`), qui ne s'exécuteront pour la première fois que dans CodeBuild (ou dans le job `docker` de la CI après un push, non autorisé à ce stade).

## Digests ECR attendus et retour arrière
Les digests ne sont connus qu'après la construction : le journal de build écrit `IMAGE B: <dépôt>@sha256:…` et `IMAGE A: <dépôt>@sha256:…`, à reporter dans le rapport G1b avec le commit et le SHA-256 de l'archive. Retour arrière : voir §9 (suppression des deux tags avec `aws ecr batch-delete-image` ; si une seule poussée a abouti, supprimer ce tag).

## 5. Contrôles de sécurité (avant poussée dans ECR)

Image A : diagnostic présent ; seules `/api/v1/survey/health` et `/api/v1/survey/_proxy-diagnostic` répondent ; jeton exigé, jeton erroné = 404 ; usage unique ; aucune route métier (404) ; utilisateur non root ; pas de secret dans la configuration de l'image.
Image B : diagnostic absent (fichiers et chaînes) ; jeton de diagnostic sans effet (404) ; aucun code de la plateforme principale ; dépendances runtime limitées à `survey-runtime/` (Redis, SDK AWS, Stripe, etc. absents, vérifié en CI) ; aucun `.env`, aucune chaîne de connexion ; bundle CA RDS présent ; utilisateur non root ; santé OK.
Les deux images ne sont poussées qu'après la réussite de **tous** ces contrôles (poussée en `post_build`, après `build`). Ces contrôles complètent la CI sans la remplacer : la suite complète (unitaires, intégration PostgreSQL, TLS) reste exécutée sur GitHub avant l'archive.

## 6. Commandes exactes prévues (après autorisation)

Écritures : (2) S3, (3) CodeBuild, (4) ECR via CodeBuild.
1. `node scripts/make-survey-archive.js --out <dossier hors dépôt>` (local ; lit seulement git).
2. **Écriture S3** : `aws s3api put-object --bucket sengp-codebuild-<compte> --key survey/survey-src.zip --body <zip> --checksum-algorithm SHA256 --server-side-encryption AES256` puis le manifeste sous `survey/survey-src.manifest.json`. Remplace l'objet précédent s'il existe (il n'y en a pas : le préfixe est vide).
3. **Lancement CodeBuild** : `aws codebuild start-build --project-name sengp-survey-build --buildspec-override file://<buildspec> --environment-variables-override name=IMAGE_TAG,value=<sha12> name=SOURCE_COMMIT,value=<sha40> name=EXPECTED_SHA256,value=<sha256> name=ARCHIVE_BUCKET,value=sengp-codebuild-<compte>`.
4. Suivi : `aws codebuild batch-get-builds` ; journaux CloudWatch du projet.
5. **Publication ECR** : faite par le buildspec (`docker push`), seulement si tous les contrôles passent.
6. Vérification : `aws ecr describe-images --repository-name sengp-survey` (deux tags attendus, digests relevés, analyse de vulnérabilités à consulter).

Tags ECR attendus : `<sha12>` (image B, finale) et `<sha12>-diag` (image A). Dépôt immuable : un tag ne peut pas être réécrit.

## 7. Conditions d'arrêt

Arrêt immédiat, sans poursuivre, si : compte différent de 7592 ; arbre `backend/` non propre ou commit non identifié ; CI GitHub du commit non verte ; SHA-256 ou commit de l'archive différents de ceux attendus ; contenu du ZIP contenant un secret, `.env` ou `node_modules` ; échec d'un contrôle de build ; tag ECR déjà existant ; coût ou durée du build anormaux.

## 8. Coût estimé

Build `BUILD_GENERAL1_SMALL` Linux : environ 0,005 $/minute, soit de l'ordre de 0,05 à 0,15 $ par exécution (10 à 20 minutes avec les deux images). Stockage ECR (2 images, quelques centaines de Mo) : moins de 0,10 $/mois. S3 et transferts : négligeables. Ordre de grandeur, non vérifié par l'API de prix.

## 9. Retour arrière

- Avant la poussée ECR : rien à défaire hors S3 (supprimer `survey/survey-src.zip` et le manifeste).
- Après la poussée : `aws ecr batch-delete-image` sur les deux tags (l'immuabilité n'empêche pas la suppression) ; si un seul tag a été poussé, supprimer aussi celui-ci.
- Aucun service n'est déployé, donc aucun effet côté exécution ni côté SEN GP. Le projet CodeBuild et son rôle ne sont pas modifiés.

## 10. Séquence recommandée

1. Valider ce dossier (HMAC option B, buildspec corrigé, IP des opérateurs).
2. Implémenter la correction HMAC + tests (Node 24 et 26) + CI verte + commit.
3. Tester localement le buildspec autant que possible, le commiter.
4. Autorisation G1b distincte → archive → envoi S3 → build → vérification.
5. Seulement ensuite : G3/G4 (accès temporaire, migration, premier administrateur), puis G5.
