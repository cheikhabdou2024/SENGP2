# Audit correctif S1 — SEN GP Survey

**Date : 15 décembre 2026**  
**Source :** `SENGP2-S1-source(1).zip`  
**Périmètre :** revue et corrections dans une copie de travail uniquement. L'archive source n'a pas été écrasée. Aucun accès ni aucune opération AWS, RDS, DynamoDB, App Runner, Vercel, DNS ou production n'a été effectué.

## 1. Résumé exécutif

La copie corrige plusieurs défauts de sécurité et de fiabilité qui pouvaient soit rendre l'effacement non récupérable après une panne, soit laisser des privilèges trop larges dans la base, soit empêcher certaines opérations administratives après le lancement.

Les changements les plus importants sont :

1. **Effacement RDS–DynamoDB :** le registre externe est préparé en `PENDING` avant toute mutation RDS ; la suppression et les journaux internes restent atomiques dans une transaction RDS ; l'entrée passe ensuite en `APPLIED`. Le rejeu réapplique les suppressions et termine la transition.
2. **Idempotence :** l'opération par HMAC est sérialisée côté PostgreSQL ; les répétitions ne créent plus d'audits contradictoires. Une compatibilité conditionnelle réconcilie également un identifiant canonique déjà présent dans l'ancien journal RDS.
3. **SQL :** les limites du rate limiter sont fixées dans la base, et ne sont plus des arguments contrôlables par `survey_app`. Une migration protège l'attribution du rôle `survey_admin` par ce rôle applicatif.
4. **Rôles opérateurs :** l'effacement et la publication ne dépendent plus du compte migrateur, désactivé après les migrations.
5. **POST d'entretien :** `client_uuid` et référence d'effacement sont exigés ; une relance identique après perte de réponse retourne la même référence, tandis qu'une relance modifiée est refusée.
6. **Authentification :** les limites de mot de passe sont appliquées en octets UTF-8 conformément à la limite bcrypt ; les erreurs d'authentification sont génériques et le hash factice utilise le coût configuré.
7. **CI / frontend :** préconditions Docker corrigées, permissions minimales dans le workflow Survey, blocage des builds fixture pour le déploiement et suppression d'un fichier Claude local.

**Statut global : copie corrigée, non validée pour la production.** Les vérifications backend et base de données n'ont pas pu être exécutées dans l'environnement présent ; la validation par Claude sous Node 24 et 26 reste obligatoire.

## 2. Corrections appliquées

### 2.1. Transaction d'effacement et registre externe

Fichiers principaux :
- `backend/src/survey/erasure.ts`
- `backend/src/survey/erasureLedger.ts`
- `backend/src/survey/erasureLedgerDynamo.ts`
- `backend/src/survey/cli/erase-respondent.ts`
- `backend/src/survey/cli/replay-erasures.ts`
- `backend/tests-survey/unit/erasureLedger*.test.ts`
- `docs/survey/data-erasure-procedure.md`
- `docs/survey/infra/dynamodb-erasure-ledger.md`

**Ancien risque :** l'effacement RDS était commité avant l'inscription externe. Une panne réseau ou un arrêt de processus entre les deux pouvait laisser une suppression sans trace externe durable ; une restauration ultérieure pouvait alors faire réapparaître la donnée.

**Nouveau protocole :**

1. `begin()` inscrit conditionnellement une entrée `PENDING` dans le registre externe, avec HMAC, version de clé et identifiant d'opération ; aucune référence en clair ni donnée d'identité n'est inscrite.
2. PostgreSQL verrouille l'opération par HMAC, supprime les données et écrit `erasure_log` et `audit_log` dans une seule transaction.
3. Après le commit RDS, `markApplied()` fait un `UpdateItem` conditionnel vers `APPLIED`.
4. Si l'étape 3 échoue, la commande renvoie le code 3 et laisse une entrée `PENDING` explicitement récupérable.
5. `replay-erasures` traite les entrées du registre avant la réouverture des accès, rejoue les suppressions même si le journal RDS existe déjà, puis marque l'opération `APPLIED`.

Le client simulé DynamoDB prend maintenant en charge `PutItem`, `GetItem`, `UpdateItem` et `Scan`. Les mises à jour sont conditionnelles et vérifient l'identifiant d'opération ainsi que la monotonie du résultat. Le rejeu peut augmenter le nombre de lignes supprimées ou transformer `not_found` en `erased`, mais ne peut pas rétrograder un effacement déjà confirmé.

**Compatibilité historique :** si le journal RDS contient déjà l'identifiant d'opération canonique d'une suppression d'une ancienne version, mais qu'aucune entrée externe n'a été écrite, la copie peut adopter cet identifiant dans une entrée encore `PENDING`, sous condition, puis terminer sa mise à jour. Une entrée déjà `APPLIED` ne peut pas être rebaptisée.

**Limite :** `FileLedger` est un adaptateur local/test. Il ne fournit pas de verrouillage inter-processus ; la production doit utiliser DynamoDB et des accès opérateurs contrôlés.

### 2.2. Privilèges SQL et limiteur

Fichiers principaux :
- `backend/src/survey/migrations/010_security_and_idempotency.sql`
- `backend/src/survey/migrations/011_rate_limiter_fixed_thresholds.sql`
- `backend/src/survey/grants.ts`
- `backend/src/survey/rateLimit/limiter.ts`
- `backend/tests-survey/integration/migrations.test.ts`
- `backend/tests-survey/integration/limiter.test.ts`
- `backend/tests-survey/integration/schema.test.ts`

La migration 011 remplace les signatures des fonctions SQL du limiteur qui acceptaient les seuils depuis l'appelant. Les seuils deviennent des constantes détenues par la fonction `SECURITY DEFINER` :

| Fonction | Seuils fixés en base |
|---|---:|
| Réservation de connexion, IP (volume total / échecs) | 300 / 150 sur 15 minutes |
| Réservation de connexion, compte (échecs) | 5 sur 15 minutes |
| Consommation lecture / écriture | 600 / 120 sur 15 minutes |

Les signatures, droits `EXECUTE` et appels TypeScript ont été alignés. `survey_app` ne peut plus demander un seuil arbitrairement élevé par appel SQL.

La migration 010 ajoute `submission_hash` (SHA-256 de la soumission normalisée) et un déclencheur empêchant `survey_app` de créer ou promouvoir un compte en `survey_admin`. Le bootstrap privilégié distinct conserve la capacité de créer le premier administrateur.

**Limite de portée :** ce déclencheur empêche l'élévation du champ rôle par le login `survey_app`; il ne constitue pas une séparation complète de toutes les colonnes de `survey.accounts`. La protection globale d'un compte administrateur contre une compromission des identifiants DB applicatifs demanderait une refonte plus large en fonctions SQL dédiées et doit être réévaluée par Claude avant production.

### 2.3. Identités d'exploitation

Fichiers principaux :
- `backend/src/survey/config.ts`
- `backend/src/survey/migrate.ts`
- `backend/src/survey/cli/bootstrap.ts`
- `backend/src/survey/cli/create-admin.ts`
- `backend/src/survey/cli/seed-questionnaire.ts`
- `backend/src/survey/cli/enable-publisher.ts`
- `backend/src/survey/cli/disable-publisher.ts`
- `docs/survey/launch/runbook-lancement.md`

Trois identités distinctes sont désormais prévues :

- `survey_migrator` : connexion temporaire, désactivable après les migrations ;
- `survey_erasure_operator` : login opérationnel limité à `SET ROLE survey_erasure` ;
- `survey_publisher_operator` : `NOLOGIN` par défaut, activé temporairement pour les opérations de bootstrap/publication, puis désactivé.

Les commandes d'effacement/recherche utilisent `SURVEY_ERASURE_DATABASE_URL`; création du premier administrateur et publication utilisent `SURVEY_PUBLISHER_DATABASE_URL`. Le runbook G4/G9 et les tests d'isolation ont été alignés.

### 2.4. Idempotence des soumissions et référence d'effacement

Fichiers principaux :
- `backend/src/survey/responses.service.ts`
- `backend/src/survey/routes.ts`
- `backend/tests-survey/integration/survey-interview.test.ts`
- `backend/tests-survey/integration/survey-security.test.ts`
- `survey/src/js/entretien.js`
- `survey/src/js/flow.js`

`client_uuid` et `erasure_reference` sont désormais obligatoires. Le navigateur crée une référence aléatoire de 128 bits, versionnée, et la conserve dans l'état de l'onglet pendant les tentatives. Le serveur ne stocke que son HMAC et la version de clé.

Le serveur calcule un hash de soumission normalisé et le sauvegarde dans `submission_hash`. Sur un POST répété avec le même `client_uuid`, il renvoie la référence d'origine uniquement si l'enquêteur, le HMAC de référence, la version et le contenu sont identiques. Sinon, il répond 409. L'audit `response.submitted` est désormais écrit dans la même transaction que l'entretien.

**Limites connues :** l'état navigateur n'est pas persisté après un rechargement de page ; les reprises après refresh/hors-ligne ne sont pas couvertes par cette phase. Une référence créée sous une ancienne version de clé sera refusée par l'API après rotation, même si la CLI d'effacement peut encore traiter les anciennes versions ; ne pas faire tourner la clé pendant une fenêtre de soumission sans stratégie dédiée.

### 2.5. Authentification

Fichier principal : `backend/src/survey/accounts.service.ts`.

La taille maximale des mots de passe est contrôlée en octets UTF-8 (72 octets), en création, mise à jour et connexion. Une entrée plus longue ne peut pas être acceptée sur le même préfixe bcrypt. Les erreurs « compte inconnu / compte inactif / mauvais mot de passe » sont uniformisées et le hash factice utilise le coût configuré. `BCRYPT_ROUNDS` est validé : 10–14 en production, minimum 4 hors production.

### 2.6. Docker, workflow CI et frontend

Fichiers principaux :
- `.github/workflows/survey.yml`
- `survey/scripts/prepare-deploy.js`
- `survey/tests/prepare-deploy.test.js`
- `.gitignore`

Le workflow Survey déclare `permissions: contents: read`. Les tests Docker de garde TLS/proxy reçoivent maintenant une clé HMAC factice valide afin d'atteindre la vérification qu'ils sont censés tester. Les identifiants opérateurs factices sont prévus pour le bootstrap de la base CI.

Le CLI `prepare-deploy.js` refuse `--fixture`, et le contrôle de production refuse un dossier portant `FIXTURE_BUILD.txt`. Le fixture reste utilisable dans les tests automatisés via l'API de test.

Le CSP frontend a été audité sans assouplissement : pas de `unsafe-inline`, `unsafe-eval` ou joker `*` dans les directives examinées ; les tests frontend couvrent CSP et la construction du déploiement. Aucun changement de politique CSP n'a été nécessaire.

Le fichier machine-spécifique `.claude/settings.local.json` a été retiré de la copie et ajouté à `.gitignore`.

## 3. Vérifications exécutées sur la copie

| Vérification | Résultat | Portée |
|---|---|---|
| Frontend `survey` | **221/221 tests réussis** | Exécution réelle sous Node 22.16.0 |
| `node --check` | Réussi | Syntaxe JavaScript dans les dossiers Survey/backend |
| Transpilation TypeScript (TS 5.8.3) | 108 fichiers, 0 diagnostic syntaxique | Syntaxe uniquement ; pas de typecheck |
| Parse YAML du workflow Survey et CI | Réussi | Syntaxe YAML uniquement |
| Inspection statique des secrets / fichiers locaux | Aucun `.env` actif, fichier de clé privée ou secret évident ajouté ; CA RDS public seul | Scan statique des fichiers |
| Tests backend/Jest | **Non exécutés** | Environnement Node 22.16.0, alors que le backend exige Node 24 ou 26 ; installation des dépendances backend expirée |
| PostgreSQL / migrations / intégration / TLS | **Non exécutés** | PostgreSQL absent de l'environnement |
| Docker / images A et B | **Non exécutés** | Docker absent |
| CI GitHub | **Non exécutée** | Aucun push/PR lancé |
| Benchmark Linux | **Non exécuté** | Pas d'environnement Linux de benchmark dédié |
| DynamoDB réel / IAM / KMS / restauration AWS | **Non exécutés** | Aucune action AWS autorisée ni effectuée |

Les anciens résultats du dossier S1 ne valident pas les corrections ajoutées ici. Le rapport historique a été annoté explicitement en ce sens.

## 4. Risques et tâches restantes avant toute mise en production

1. **Validation backend obligatoire :** rejouer les tests Jest unitaires et d'intégration, typecheck, ESLint et migrations 001–011 sous Node 24 et 26, contre PostgreSQL jetable.
2. **Docker/CI :** construire les deux images Survey sur les deux versions Node, vérifier leur contenu, exécuter les smoke tests et laisser passer le workflow GitHub sur une PR Draft avant toute opération d'infrastructure.
3. **DynamoDB :** créer la table, activer chiffrement/KMS, PITR si exigé par la politique, définir les politiques IAM minimales (PutItem/GetItem/UpdateItem/Scan), puis tester écriture, réponse perdue, rejeu et restauration dans un compte/environnement non-production autorisé.
4. **AWS SDK v2 :** l'adaptateur administratif utilise encore `aws-sdk` JavaScript v2. Ce SDK est hors de l'image et du runtime HTTP Survey, mais sa migration vers `@aws-sdk/client-dynamodb` (SDK v3) est requise avant production. Ne pas supprimer le SDK v2 de tout le backend sans vérifier les dépendances du SEN GP principal.
5. **Clé d'effacement :** traiter explicitement la fenêtre de soumission et de rotation ; une référence ancienne n'est pas acceptée par le POST après rotation, bien que l'effacement CLI conserve la prise en charge des clés retirées.
6. **Performances du limiteur :** rejouer `survey:bench` sur Linux avec charge représentative. Les anciens rapports mentionnent des pointes de latence qui n'ont pas été expliquées par cette revue ; elles ne sont pas déclarées résolues.
7. **Accès SQL comptes :** faire évaluer si l'accès `UPDATE` de `survey_app` à la table `survey.accounts` reste trop large pour le modèle de menace attendu. La protection ajoutée couvre l'attribution de `survey_admin`, pas toutes les opérations possibles avec des identifiants DB applicatifs compromis.
8. **Concurrence des reprises :** le registre de production doit être DynamoDB. `FileLedger` ne doit pas être choisi comme registre multi-opérateur.

## 5. Conclusion

Cette archive est une **base corrective de revue**, pas une version de production certifiée. Les défauts identifiés ont été corrigés dans la copie dans la mesure vérifiable sans environnement AWS, PostgreSQL ni Docker. Les contrôles bloquants et les limites ci-dessus doivent être clos par Claude sur un environnement local isolé Node 24/26 avant une demande séparée d'autorisation d'infrastructure.
