# SEN GP Survey — architecture du service isolé (V4, implémentation S1)

**Statut : implémenté et testé en local/CI uniquement. Rien n'est déployé.** Aucune opération AWS, Vercel ou DNS n'a été effectuée. Les portes de mise en production (G1a à G9) restent à autoriser séparément (voir `launch/runbook-lancement.md`).

## 1. Principe

Deux applications indépendantes à l'exécution :

| | SEN GP principal | SEN GP Survey |
|---|---|---|
| Service | App Runner `sengp-backend` (inchangé) | **nouveau** service App Runner `sengp-survey` |
| Code | `backend/src` (hors `survey/`) | `backend/src/survey/` (point d'entrée `dist/survey/server.js`) |
| Image | `backend/Dockerfile` | `backend/Dockerfile.survey` |
| Base | schéma `public`, rôle applicatif SEN GP | schéma `survey`, rôle `survey_app` |
| Secrets / IAM | existants (non modifiés) | deux secrets et trois rôles dédiés |
| Limiteur, CORS, journaux | ceux de SEN GP (non modifiés) | propres à Survey |
| Frontend | `frontend/`, projet Vercel `sengp` | `survey/`, projet Vercel `sengp-survey`, `campagne.sengp.co` |

Le serveur Survey ne charge **ni** `backend/src/app.ts`, **ni** le pool principal, **ni** les routes SEN GP, **ni** `RateLimitMiddleware`, **ni** Redis, paiements, téléversements, i18n. Un test statique (`importIsolation.test.ts`) l'impose ; un contrôle de CI (`scripts/check-sengp-unchanged.js`) impose qu'aucun fichier de SEN GP ne soit modifié.

## 2. Diagramme d'architecture

```mermaid
flowchart LR
  subgraph Navigateur
    FE["Frontend statique<br/>campagne.sengp.co (Vercel, projet sengp-survey)"]
  end
  subgraph AWS["AWS us-east-1"]
    WAF["Web ACL WAF<br/>(opérateurs seuls jusqu'à G6, politique publique en G7)"]
    SVC["App Runner sengp-survey<br/>dist/survey/server.js<br/>(Express dédié, limiteur SQL, CORS 1 origine)"]
    VPCC["Connecteur VPC dédié<br/>SG sengp-survey-apprunner"]
    RDS[("RDS PostgreSQL privé<br/>schéma survey<br/>rôle survey_app, TLS vérifié")]
    SM["Secrets Manager<br/>sengp/survey/prod/*"]
    ECR["ECR sengp-survey"]
    CB["CodeBuild sengp-survey-build"]
    CW["CloudWatch (rétention 30 j)"]
  end
  subgraph Principal["SEN GP principal (inchangé)"]
    MAIN["App Runner sengp-backend"] --- RDSP[("schéma public")]
  end
  FE -- "HTTPS + jeton Survey" --> WAF --> SVC
  SVC -- "sortie 5432 seulement" --> VPCC --> RDS
  SM -. "2 secrets" .-> SVC
  CB --> ECR -. "image" .-> SVC
  SVC --> CW
  RDS --- RDSP
```

**Mise à jour (15 décembre 2026) :** Survey dispose de sa **propre** instance RDS (`sengp-survey-db`, PostgreSQL 16, chiffrée au repos, privée), de ses sous-réseaux privés, de son connecteur VPC et de ses groupes de sécurité. Rien n'est partagé avec `sengp-db` ni avec les groupes de SEN GP, qui ne sont pas modifiés. Le rôle `survey_app` n'atteint de toute façon aucune table de `public`. Voir `infra/g2-etat-reel.md`.

## 3. Flux réseau et exposition publique

> **Le connecteur VPC ne rend pas le service privé en entrée.** Il ne gère que la **sortie** vers RDS. L'API est publique sur son URL par défaut `https://<id>.us-east-1.awsapprunner.com` dès la création du service, **avant** que `campagne.sengp.co` n'existe. CORS protège les navigateurs ; ce n'est **ni** une authentification **ni** une protection contre les clients non navigateurs.

```mermaid
sequenceDiagram
  participant U as Utilisateur (navigateur)
  participant V as Vercel (statique)
  participant W as WAF
  participant S as sengp-survey
  participant D as RDS (schéma survey)
  U->>V: GET campagne.sengp.co (HTML/JS/CSS, CSP stricte)
  U->>W: POST /api/v1/survey/auth/login (Origin: https://campagne.sengp.co)
  W->>S: requête autorisée par la politique WAF
  S->>D: rate_reserve_login (réservation atomique, 3 événements)
  S->>D: SELECT compte + vérification bcrypt
  S->>D: rate_finalize_login (succès/échec du même request_id)
  S-->>U: 200 + jeton Survey (aud=survey, iss=sengp-survey, 12 h)
  U->>W: GET /api/v1/survey/campaigns (Authorization: Bearer …)
  W->>S: ...
  S->>D: contrôle du jeton (compte actif, rôle, version) + rate_consume(read)
  S-->>U: 200
```

### Phases d'exposition (ce qui est accessible, quand)
| Phase | Porte | Accès réseau | Contenu servi |
|---|---|---|---|
| P0 | G5 | WAF : opérateurs seulement (action par défaut BLOCK) | **image A** : `/health` et le diagnostic de proxy ; toute autre route 404 |
| P1 | G5 | idem | **image B** (finale) : API fonctionnelle, **aucune donnée métier** (un administrateur, questionnaire non publié) |
| P2 | G6 | WAF : opérateurs seulement ; frontend sur l'URL Vercel de prévisualisation | l'API refuse l'origine Vercel (CORS) |
| P3 | G7 | politique WAF publique (règles gérées, limitation de débit) ; domaine attaché | mise en ligne publique, sans collecte réelle |
| P4 | G9 | publique | collecte réelle, **après** validation juridique et effacement opérationnel |

Protections avant G7 : `/health` renvoie un corps constant `{"status":"ok"}` (aucun module, version ou configuration) ; `/ready` ne renvoie que 200 ou 503 ; aucune route métier sans jeton valide et permission ; toute route inconnue donne un 404 générique ; la seule route non authentifiée est la connexion (3 limiteurs SQL) ; aucune donnée de répondant n'existe avant G9. Voir `infra/waf.md`.

## 4. Rôles applicatifs et permissions

| Rôle | Permissions (fichier `permissions.ts`, lues à chaque requête) |
|---|---|
| `survey_admin` | comptes (lecture/écriture), campagnes (lecture/écriture : brouillons et objectif), questionnaires, toutes les réponses |
| `supervisor` | son équipe (comptes et réponses des enquêteurs rattachés), questionnaires ; la page de supervision est en lecture seule |
| `investigator` | créer ses propres entretiens, lire les siens, lire le questionnaire |

Jetons : secret propre `SURVEY_JWT_SECRET` (≥ 32 caractères, différent de `JWT_SECRET`), audience `survey`, émetteur `sengp-survey`, durée 12 h. Un jeton SEN GP est refusé par Survey et inversement. À chaque requête, le compte est relu : statut `active`, rôle et `token_version` doivent correspondre (suspension, changement de rôle ou de mot de passe coupent aussitôt les sessions).

## 5. Routes (25, sous `/api/v1/survey`)
`GET /health`, `GET /ready` · `POST /auth/login`, `GET /auth/me`, `POST /auth/change-password` · `GET /accounts`, `POST /accounts/:id/reset-password` · `GET|POST /investigators`, `GET|PATCH /investigators/:id`, `POST /investigators/:id/status` · `GET|POST /supervisors`, `GET|PATCH /supervisors/:id`, `POST /supervisors/:id/status` · `GET|POST /campaigns`, `GET /campaigns/:id`, `PATCH /campaigns/:id/target`, `GET /questionnaires/published`, `GET /questionnaires/active` · `POST /responses`, `GET /responses`.

**Supprimées (404)** : `DELETE /campaigns/:id`, `POST /campaigns/:id/status`, `PATCH /campaigns/:id`, `GET /responses/:id`, `POST /accounts`, `PATCH /accounts/:id`. Aucune route d'activation de campagne : la création produit un **brouillon** ; l'interface affiche « Créer un brouillon » et « L'activation des campagnes n'est pas encore disponible. ». Le test `surface.test.ts` impose les 25 routes et un type de limite explicite (lecture/écriture) pour chacune.

`POST /responses` exige un questionnaire actif, `consent_given === true`, des `answers` valides contre la version exacte du questionnaire (questions obligatoires, affichage conditionnel) : jamais d'entretien « consentement seul ». La réponse créée porte une `erasure_reference` (voir `data-erasure-procedure.md`). `GET /responses` renvoie la liste paginée et, dans `meta`, les **totaux exacts** `total` et `today` calculés en base dans le périmètre du lecteur (jour UTC = jour de Dakar).

## 6. Base de données

### 6.1 Rôles
| Rôle | Connexion | Rôle |
|---|---|---|
| `survey_owner` | NOLOGIN | propriétaire du schéma `survey` et des tables métier |
| `survey_rate_owner` | NOLOGIN | propriétaire **exclusif** de `rate_events`, `rate_state` et des fonctions `rate_*` ; aucun accès aux données de répondants ni aux comptes |
| `survey_migrator` | LOGIN temporaire, sans héritage, 2 connexions | migrations : `SET LOCAL ROLE survey_owner` (ou `survey_rate_owner` si l'en-tête `-- survey-role:` le demande) ; repassé NOLOGIN en G4d |
| `survey_erasure_operator` | LOGIN, sans héritage, 2 connexions | seul membre de `survey_erasure`, utilisé uniquement par les CLI d'effacement et de rejeu |
| `survey_publisher_operator` | NOLOGIN par défaut, sans héritage, 2 connexions | membre de `survey_owner`, activé ponctuellement par G4c/G9 puis immédiatement désactivé |
| `survey_app` | LOGIN, 15 connexions | exécution normale : aucun DDL, aucun SUPERUSER/CREATEROLE/CREATEDB/REPLICATION/BYPASSRLS ; membre d'aucun rôle |
| `survey_erasure` | NOLOGIN | suppression contrôlée, uniquement par `survey_erasure_operator` via `SET ROLE` (jamais par le processus HTTP) |

Le bootstrap (`npm run survey:bootstrap`, compte maître, G4a) crée ces rôles et le schéma (propriétaire `survey_owner`) ; `survey_publisher_operator` est créé NOLOGIN et n'est activé qu'au moment d'une opération autorisée. **Rien n'est retiré à `PUBLIC` sur le schéma `public`** (SEN GP n'est pas touché ; un test compare l'ACL de `public` avant/après).

### 6.2 Matrice des privilèges (source unique : `backend/src/survey/grants.ts`, appliquée par les migrations, comparée à PostgreSQL par `schema.test.ts`)
| Table | `survey_app` | `survey_erasure` | Propriétaire |
|---|---|---|---|
| `accounts` | SELECT, INSERT, UPDATE | — | survey_owner |
| `campaigns` | SELECT, INSERT, UPDATE | — | survey_owner |
| `questionnaires` | SELECT | — | survey_owner |
| `responses` | SELECT, INSERT | SELECT, DELETE | survey_owner |
| `answers` | SELECT, INSERT | SELECT, DELETE | survey_owner |
| `respondent_identity` | SELECT, INSERT | SELECT, DELETE | survey_owner |
| `respondent_contacts` | SELECT, INSERT | SELECT, DELETE | survey_owner |
| `audit_log` | INSERT | INSERT | survey_owner |
| `idempotency_keys` | SELECT, INSERT, UPDATE (*) | — | survey_owner |
| `erasure_log` | — | SELECT, INSERT | survey_owner |
| `schema_migrations` | — | — | survey_owner |
| `rate_events`, `rate_state` | **aucun accès direct** | — | survey_rate_owner |

(*) Le droit UPDATE sur `idempotency_keys` est **justifié par test** : la création d'une campagne réserve la clé puis y enregistre le résultat à rejouer dans la même transaction. Aucune donnée de répondant dans cette table. Aucun DELETE : la purge passe par `survey.idempotency_purge_expired`.

Sur `responses`, `answers`, `respondent_*`, `audit_log` : **aucun UPDATE ni DELETE** pour l'application. Le rôle applicatif n'a pas non plus TRUNCATE/REFERENCES/TRIGGER, ni CREATE sur le schéma.

### 6.3 TLS vers RDS
Bundle CA RDS officiel `backend/certs/rds-global-bundle.pem`, empreinte SHA-256 épinglée dans le code et vérifiée au démarrage ; `rejectUnauthorized: true` ; nom d'hôte vérifié ; connexion par le nom DNS RDS jamais par l'adresse IP. En production, `sslmode=disable|allow|prefer|require|no-verify|verify-ca`, tout paramètre libre de l'URL (`host=`, `sslrootcert=`, `options=`…), une adresse IP à la place du nom, un fichier CA personnalisé, un bundle absent ou modifié font **refuser le démarrage**. Migrations et CLI utilisent la même vérification.

## 7. Limiteur de requêtes

Table **journalisée** `survey.rate_events (id, request_id, bucket, key_hash, occurred_at, outcome)` ; `key_hash` = HMAC-SHA-256 (sous-clé HKDF de `SURVEY_JWT_SECRET`, domaines `ip`/`email`/`account` séparés ; la clé d'effacement est **indépendante**, voir `data-erasure-procedure.md`) ; IPv6 regroupée en /64 ; e-mail normalisé (trim, minuscules) ; aucun e-mail ni IP en clair. Unicité `(request_id, bucket)`, index `(bucket, key_hash, occurred_at)`.

**Fenêtre glissante exacte** : un événement compte si `occurred_at > clock_timestamp() − 15 min`, avec une heure de référence prise **après** l'acquisition des verrous consultatifs (`pg_advisory_xact_lock`, un par clé, pris dans l'ordre croissant : pas d'interblocage, sérialisation entre instances).

| Fonction (propriétaire `survey_rate_owner`, SECURITY DEFINER, `search_path = pg_catalog, survey, pg_temp`, `EXECUTE` retiré à PUBLIC et donné à `survey_app`) | Rôle |
|---|---|
| `rate_reserve_login(request_id, ip, account, pair)` | Réserve **atomiquement** 4 événements `pending` (`login_ip_total`, `login_ip_failure`, `login_account_failure` = plafond global de 50 par e-mail, `login_pair_failure` = 5 par couple e-mail + adresse ; migration 017) ou refuse (429) sans aucune trace partielle ; renvoie les compteurs et `Retry-After` |
| `rate_finalize_login(request_id, ip, account, succès)` | Succès : l'événement de tentative totale reste compté, les deux événements de quota d'échec cessent de compter ; échec : les trois comptent. Idempotente ; un résultat contradictoire, une clé qui ne correspond pas ou une réservation inconnue sont refusés |
| `rate_reset_account(account)` | Remise à zéro des échecs d'**un** compte (réinitialisation du mot de passe par un administrateur ; l'opération est auditée) |
| `rate_consume(request_id, bucket, key)` | Lectures/écritures authentifiées par compte : refus 429 ou événement `consumed` ; les seuils (300/150/5 et 600/120) sont définis dans les fonctions SQL, non fournis par le rôle applicatif |
| `rate_purge()` | Supprime les événements de plus de 24 h, au plus une fois par minute, sous verrou global |

Une réservation jamais finalisée (processus interrompu) reste `pending`, **comptée comme échec**, et expire d'elle-même après 15 minutes : une interruption ne permet jamais de contourner le limiteur. Les anciennes colonnes `failed_attempts`/`locked_until` ne sont plus écrites (pas de second mécanisme). `Retry-After` = sortie de la fenêtre de l'événement dont le départ libère la limite (le (n − limite + 1)-ième plus ancien), le plus long des compartiments bloquants.

### Seuils initiaux (`rateLimit/config.ts`)
| Compartiment | Clé | Limite | Fenêtre | Alerte |
|---|---|---:|---|---:|
| Échecs par compte | HMAC e-mail | 5 | 15 min | 4 |
| Échecs par adresse | HMAC IP | 150 | 15 min | 75 |
| Tentatives par adresse (succès compris) | HMAC IP | 300 | 15 min | 150 |
| Lectures authentifiées | HMAC compte | 600 | 15 min | — |
| Écritures authentifiées | HMAC compte | 120 | 15 min | — |

Référence : 40 utilisateurs derrière une seule adresse. Valeurs prudentes **à éprouver** (la simulation de dimensionnement reposait sur des hypothèses de comportement, pas sur des mesures de terrain). Une alerte n'enregistre que le compartiment et le nombre.

### Modes d'échec
**Tout** échec du limiteur ou de la base pendant une opération métier donne un **503 générique**, sans détail PostgreSQL ni de configuration, et aucun contournement en mémoire : connexion, changement de mot de passe, écritures, lectures personnelles/administratives et questionnaires (actif/publiés) sont **fermés**. Seules exceptions : `/health` (indépendant de la base) et `/ready` (200 ou 503).

## 8. `trust proxy` (protocole de mesure, G5)
`SURVEY_TRUST_PROXY_HOPS` (0 à 3) est **obligatoire en production** et n'est fixé qu'après mesure. Deux images depuis le même commit : **A** (diagnostic temporaire, `SURVEY_DIAG_TOKEN` à usage unique) et **B** (finale, le Dockerfile supprime `dist/survey/diagnostic.js` et le build échoue si une trace subsiste). Le diagnostic n'écrit **jamais** d'adresse IP ni de valeur brute `X-Forwarded-For` : l'opérateur calcule hors du service `HMAC-SHA-256(jeton, son adresse)` (`X-Diag-Expect`) et celui d'une adresse falsifiée (`X-Diag-Spoof`) ; le service compare à ses candidats pour 0, 1 et 2 sauts et ne journalise que des booléens et un nombre d'entrées ; réponse `204` vide. Mesure depuis deux réseaux, URL HTTPS directe du service, plus un test avec `X-Forwarded-For` falsifié. Si la mesure contredit l'attente, on s'arrête. Le jeton et la variable sont retirés avant G7 ; l'image B prouve l'absence du diagnostic (le même jeton y donne 404).

## 9. Frontend : une seule valeur pour l'API et la CSP
Aucune adresse d'API de production n'est écrite dans le dépôt (`survey/src/js/config.js` ne vise que `localhost`). `survey/scripts/prepare-deploy.js` reçoit `SURVEY_API_ORIGIN` et produit, dans un dossier autonome, `js/config.js` **et** `vercel.json` (CSP `connect-src 'self' <origine>`) à partir de cette même valeur, puis vérifie leur concordance. Il refuse une origine absente, non HTTPS, hors `https://<id>.us-east-1.awsapprunner.com`, avec chemin/paramètre/joker, la fixture de CI, ou l'ancienne adresse du backend principal. Le build de production est donc impossible tant que l'URL réelle n'est pas connue (après G5). `dist/` n'est pas versionné.

## 10. Journalisation
`backend/src/survey/log.ts` : JSON vers stdout/stderr, liste blanche de champs (événement, identifiant de requête généré côté serveur, référence pseudonymisée du compte, rôle, gabarit de route, code HTTP, durée, catégorie d'erreur contrôlée). Jamais d'e-mail, de nom, de téléphone, d'IP, de jeton, de mot de passe, de corps de requête, de réponse au questionnaire ni de message d'erreur brut. Indépendante de la PR #5. Rétention CloudWatch prévue : 30 jours (`infra/cloudwatch.md`). La table d'audit n'enregistre plus l'adresse IP.

## 11. Construction et livraison
`Dockerfile.survey` (multi-étapes, utilisateur non-root, dépendances d'exécution limitées à `backend/survey-runtime`, bundle CA RDS copié, aucun secret) ; archive `survey-src.zip` + manifeste SHA-256 (`scripts/make-survey-archive.js`) ; CodeBuild `sengp-survey-build` (`infra/buildspec-survey.yml`) → ECR `sengp-survey` ; déploiement automatique **désactivé**. CI : `.github/workflows/survey.yml` (garde de non-régression, typecheck, lint, tests unitaires et d'intégration sur Node 24 et 26 avec PostgreSQL 16, TLS, Docker, frontend).

## 12. Rôles IAM, secrets, réseau (préparés, non créés)
Secrets créés en G2 : `sengp/survey/prod/SURVEY_DATABASE_URL`, `sengp/survey/prod/SURVEY_JWT_SECRET`. **Reporté à G9 :** `sengp/survey/prod/SURVEY_ERASURE_HMAC_KEY` (sans elle, le service démarre mais la collecte répond 503 `COLLECTION_DISABLED` et la publication d'un questionnaire est refusée). Secrets prévus : `sengp/survey/prod/SURVEY_ERASURE_HMAC_KEY` (clé d'effacement courante, INDÉPENDANTE du secret des jetons) et, pour la seule CLI d'effacement, `sengp/survey/prod/SURVEY_ERASURE_HMAC_KEYS_RETIRED`. Registre externe : DynamoDB `sengp-survey-erasure-ledger` (conçu, non créé : `infra/dynamodb-erasure-ledger.md`). Rôles : `sengp-survey-apprunner-instance` (lecture des trois premiers secrets), `sengp-survey-apprunner-access` (lecture du seul dépôt ECR `sengp-survey`), `sengp-survey-codebuild`. Groupe de sécurité `sengp-survey-apprunner`. Documents : `infra/*.json`, `infra/security-groups.md`. Aucune politique SEN GP existante (`secrets-apprunner`, connecteur, groupe) n'est modifiée.
