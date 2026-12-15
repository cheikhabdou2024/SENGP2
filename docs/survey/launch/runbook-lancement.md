# Runbook de lancement — SEN GP Survey (`https://campagne.sengp.co`) — V4

**Statut : rédigé, NON EXÉCUTÉ.** Aucune commande de ce document n'a été lancée en production : aucune opération AWS (même en lecture seule), Vercel ou DNS n'a été effectuée. Rédiger ce runbook ne vaut **pas** autorisation. Chaque porte (G1a à G9) exige une autorisation **distincte et explicite** ; l'autorisation d'une porte ne s'étend jamais à la suivante, et une CI verte n'est pas une autorisation de fusion ni de déploiement.

Référence d'architecture : `../architecture-service-survey.md`. Procédure d'effacement : `../data-erasure-procedure.md`. Documents d'infrastructure préparés : `../infra/`.

> **Mise à jour du 15 décembre 2026 (G1a et G2 exécutées).** Survey utilise sa **propre RDS** chiffrée (`sengp-survey-db`), ses sous-réseaux privés sans route Internet, son connecteur VPC, ses groupes de sécurité, ses rôles IAM et ses secrets (`infra/g2-etat-reel.md`). `sengp-db` et les groupes de SEN GP ne sont jamais modifiés. Le service App Runner n'est **pas** encore créé (il exige l'image de G1b et la base migrée). La clé d'effacement HMAC est **reportée à G9** : sans elle, le service démarre, l'administration fonctionne, la collecte répond 503 `COLLECTION_DISABLED` et la publication/activation d'un questionnaire est refusée par la CLI.

## 0. Règles absolues
- Profil AWS **`sengp`** uniquement (compte se terminant par 7592, `us-east-1`), **jamais** le profil `default` (autre compte). Aucun accès root, aucun contournement IAM : si un droit manque, on s'arrête et on le signale.
- **Jamais de secret** dans une ligne de commande, un fichier, un journal, une capture ou ce document. Les secrets sont générés et lus **en mémoire** par les commandes décrites ; ne jamais copier ni consigner les valeurs complètes des variables d'un service.
- **Jamais de port 5432 ouvert à Internet.** Accès temporaire : règle d'entrée sur le groupe `sengp-survey-rds` (jamais sur un groupe de SEN GP) dont la source est le **groupe du relais SSM `sengp-nat-sg` uniquement**, retirée à la fin de G4d.
- **Aucune donnée fictive, même temporaire, dans un environnement réel** : ni compte de test, ni enquêteur, ni entretien, ni campagne de démonstration. Les vérifications en environnement réel se font **sans écriture** (lecture, santé, en-têtes), avec le seul compte administrateur réel. Les tests avec données synthétiques n'existent qu'en CI. **L'ancienne porte G8 est supprimée.**
- Ne **jamais** toucher à `sengp.co`, `www.sengp.co`, au projet Vercel `sengp` ni `sengp-site`, à `frontend/`, `website/`, au service `sengp-backend`, à la politique `secrets-apprunner`, au connecteur VPC ni au groupe de sécurité de SEN GP. Ne jamais lancer `vercel` depuis la racine du dépôt (un lien `.vercel` vers `sengp` y existe) : toujours depuis le dossier généré, avec `--scope nii-peur-s-projects`.
- **Retour arrière : jamais de destruction de données métier.** Aucun secret, rôle IAM, schéma ou donnée n'est supprimé sans décision distincte.
- Ne pas fusionner la PR #2 (branche `deploy/aws-android-prep`). La branche S1 part de `main`.

## 1. Portes

| Porte | Opération | Autorisation requise |
|---|---|---|
| **G0** | Périmètre, consentement, conditions juridiques | décision juridique/produit (aucune opération technique) |
| **G1a** | Lecture AWS seule : réseau, RDS, App Runner, IAM, éligibilité | lecture seule autorisée séparément |
| **G1b** | ECR, CodeBuild, archive S3, construction des images A et B | création de ressources |
| **G2** | Réseau privé, RDS dédiée chiffrée, groupes de sécurité, connecteur VPC, ECR, rôles IAM, secrets, WAF, projet CodeBuild — **exécutée le 15 décembre 2026** (sauf le service App Runner) | création de ressources |
| **G3** | Instantané RDS, règle temporaire, tunnel SSM | accès base |
| **G4a** | Création des rôles SQL et du schéma (compte maître) | migration |
| **G4b** | Migrations, vérification TLS et isolation | migration |
| **G4c** | Création du premier administrateur réel | donnée réelle |
| **G4d** | Migrateur en NOLOGIN, fermeture de l'accès temporaire | fermeture |
| **G5** | Service App Runner (image A), WAF opérateurs, mesures, image B | déploiement |
| **G6** | Projet Vercel indépendant, frontend statique | déploiement |
| **G7** | Politique WAF publique, retrait du diagnostic, attachement du domaine | mise en ligne |
| **G9** | Questionnaire V1 et ouverture progressive | conditions juridiques + effacement opérationnel |

**Éligibilité App Runner (à confirmer en G1a).** AWS App Runner a fermé l'inscription des nouveaux clients le 30 avril 2026 ; les clients existants peuvent créer de nouvelles ressources. Le compte dispose déjà d'un service App Runner. **Si l'éligibilité n'est pas confirmée, ne pas tenter de contourner** : présenter une alternative ECS Fargate distincte et arrêter les opérations d'infrastructure jusqu'à autorisation.

---

## G0 — Conditions juridiques et périmètre (aucune opération technique)
Bloquants de collecte (cases à cocher dans `../data-erasure-procedure.md` §9, dont le **registre externe DynamoDB** opérationnel, la clé d'effacement et la procédure de référence perdue) : responsable du traitement validé, durée de conservation définie, canal d'exercice des droits validé, consentement V1 approuvé, procédure d'effacement opérationnelle et testée. Rien ne se publie ni ne se collecte avant cela.

## G1a — Lecture AWS (lecture seule, autorisée séparément)
À relever, sans rien modifier : identité (`sts get-caller-identity`, compte 7592) ; éligibilité App Runner ; service existant `sengp-backend` (version d'image en service, configuration) ; RDS `sengp-db` (version PostgreSQL, classe, `max_connections`, sauvegardes et rétention, protection contre la suppression, ACL du schéma `public`) ; réseau (VPC, sous-réseaux privés, groupes de sécurité existants, connecteur VPC existant) ; ECR/CodeBuild/S3 existants ; droits réels du profil `sengp` (si insuffisants : s'arrêter). Capacité : `survey_app` (15 connexions, pool de 5 par instance, 3 instances au plus) doit tenir dans `max_connections`.
**Arrêt** si : compte différent de 7592, plateforme principale dégradée, éligibilité App Runner non confirmée.

## G1b — Construction des images
1. Depuis un commit propre de la branche d'intégration (S1 fusionnée sur `main`) : `node scripts/make-survey-archive.js` → `survey-src.zip` + `survey-src.manifest.json` (SHA-256, SHA du commit). Vérifier le manifeste.
2. Créer le dépôt ECR `sengp-survey`, le rôle `sengp-survey-codebuild` (`infra/iam-codebuild-policy.json`) et le projet CodeBuild `sengp-survey-build` (`infra/buildspec-survey.yml`) ; téléverser l'archive dans le préfixe `survey/` du compartiment de build ; **déploiement automatique désactivé**.
3. Construire : image **B** (`<sha>`) et image **A** (`<sha>-diag`) depuis le **même** commit.
**Vérification :** les deux tags existent ; l'image B passe le test d'absence de diagnostic (le build échoue sinon).
**Retour arrière :** supprimer les tags d'images ; rien n'est déployé.

## G2 — Réseau, RDS dédiée, secrets, IAM, WAF (EXÉCUTÉE le 15 décembre 2026)
État réel et limites : `../infra/g2-etat-reel.md`. Le texte ci-dessous est l'ancien plan (RDS partagée) conservé pour mémoire ; **il est remplacé** par : RDS `sengp-survey-db` dédiée (compte maître géré par RDS, base `sengp_survey`), secrets `SURVEY_DATABASE_URL` et `SURVEY_JWT_SECRET` seulement (la clé HMAC et les URL opérateur viennent avec G9/G4), rôle d'instance limité à ces deux secrets.
1. Secrets (valeurs générées **en mémoire**, jamais affichées) : `sengp/survey/prod/SURVEY_JWT_SECRET` (≥ 32 caractères aléatoires, différent de `JWT_SECRET`) ; `sengp/survey/prod/SURVEY_ERASURE_HMAC_KEY` (clé d'effacement courante, **indépendante** de la précédente) et, pour la CLI d'effacement seulement, `sengp/survey/prod/SURVEY_ERASURE_HMAC_KEYS_RETIRED` (voir `data-erasure-procedure.md` §2) ; `sengp/survey/prod/SURVEY_DATABASE_URL` (compte `survey_app`) ; `SURVEY_ERASURE_DATABASE_URL` (compte `survey_erasure_operator`, réservé aux CLI d'effacement) ; `SURVEY_PUBLISHER_DATABASE_URL` (compte `survey_publisher_operator`, temporaire pour le bootstrap d'administrateur et la publication). Tous utilisent le DNS RDS et `sslmode=verify-full`.
2. Rôles `sengp-survey-apprunner-instance` et `sengp-survey-apprunner-access` (`infra/iam-apprunner-*.json`).
3. Groupe de sécurité `sengp-survey-apprunner`, connecteur VPC dédié, règle d'entrée RDS permanente depuis ce groupe (`infra/security-groups.md`).
**Interdit :** modifier `secrets-apprunner`, le connecteur ou le groupe de SEN GP.
**Retour arrière :** planifier la suppression des secrets (fenêtre de récupération 7 jours), supprimer rôles, groupe et connecteur dédiés.

## G3 — Instantané et accès temporaire
Instantané manuel de la RDS **dédiée** `sengp-survey-db` **avant toute migration** (attendre `available`) ; règle temporaire sur `sengp-survey-rds` (source = groupe du relais `sengp-nat-sg`) ; tunnel SSM. **Ne jamais lancer les tests d'intégration en local pendant qu'un tunnel vers une base distante est actif.**

## G4a — Rôles SQL et schéma (compte maître, une fois)
`npm run survey:bootstrap` avec `SURVEY_MASTER_DATABASE_URL`, `SURVEY_APP_PASSWORD`, `SURVEY_MIGRATOR_PASSWORD`, `SURVEY_ERASURE_OPERATOR_PASSWORD` et `SURVEY_PUBLISHER_OPERATOR_PASSWORD` (tous ≥ 24 caractères, générés indépendamment), plus `SURVEY_MIGRATOR_VALID_UNTIL` (date proche). Crée `survey_owner`, `survey_rate_owner`, `survey_erasure` (NOLOGIN), `survey_migrator` (temporaire, membre seulement des propriétaires), `survey_erasure_operator` (membre seulement de `survey_erasure`), `survey_publisher_operator` (NOLOGIN par défaut, membre seulement de `survey_owner`) et `survey_app`. Aucun `REVOKE` sur `PUBLIC` : le schéma `public` n'est pas touché. Renseigner ensuite les trois URL dédiées : `SURVEY_DATABASE_URL`, `SURVEY_ERASURE_DATABASE_URL` et `SURVEY_PUBLISHER_DATABASE_URL`.

## G4b — Migrations, TLS et isolation
`npm run survey:migrate` (`SURVEY_MIGRATOR_DATABASE_URL`) : chaque migration s'exécute sous `SET ROLE survey_owner` (ou `survey_rate_owner`) et les privilèges de `survey_app` sont appliqués depuis la matrice de référence. Puis `npm run survey:check-isolation` avec `SURVEY_DATABASE_URL` : toutes les vérifications doivent passer (rôle sans privilège, aucun accès à `public`, aucun DDL, aucun `SET ROLE`, aucun accès à `rate_events`, aucun UPDATE/DELETE sur les réponses et le journal). **Vérifier aussi** : propriétaire réel de chaque objet, connexion TLS vérifiée (`pg_stat_ssl`) et refus avec une mauvaise CA ou un mauvais nom d'hôte.
**Arrêt** au premier contrôle en échec ; ne rien assouplir.
**Retour arrière :** restauration depuis l'instantané si une migration a abîmé le schéma `survey` (le schéma `public` n'est jamais touché).

## G4c — Premier administrateur réel
Activer temporairement le rôle de publication via `npm run survey:enable-publisher`, puis `npm run survey:create-admin -- --email <adresse réelle> --name "<nom réel>"` avec `SURVEY_PUBLISHER_DATABASE_URL` (mot de passe provisoire aléatoire affiché **une seule fois**, à changer à la première connexion). Désactiver immédiatement `survey_publisher_operator` avec `npm run survey:disable-publisher`. Aucun compte de test.

## G4d — Fermeture
`npm run survey:disable-migrator` (migrateur en NOLOGIN) et `npm run survey:disable-publisher` (publication en NOLOGIN). `survey_erasure_operator` reste une identité séparée pour les demandes autorisées d'effacement ; son accès doit être protégé, audité et ses secrets conservés hors du service HTTP. Retirer la règle temporaire de groupe de sécurité ; fermer le tunnel ; vérifier l'absence de toute règle 5432 non prévue.

## G5 — Service App Runner, WAF opérateur, mesures
0. Prérequis : image A et image B dans ECR (G1b), base migrée (G4), WAF `sengp-survey-waf` existant. **Le jeu d'IP des opérateurs ne contient qu'une adresse IPv4 (/32) : la mesure de G5 exige deux réseaux distincts, donc ajouter l'adresse publique du second réseau (autorisation WAF distincte) avant l'étape 3.**
1. Créer le service `sengp-survey` avec l'**image A** (port 8080, contrôle de santé **TCP**, déploiement automatique désactivé, rôle d'instance `sengp-survey-apprunner-instance`, connecteur VPC dédié, 3 instances au plus). Variables : `NODE_ENV=production`, `SURVEY_TRUST_PROXY_HOPS=0`, `SURVEY_DIAG_TOKEN` (jeton aléatoire à usage unique, **non consigné**), références aux deux secrets.
2. Créer la Web ACL (action par défaut **BLOCK**, règle `allow-operators`) et l'associer **immédiatement** (`infra/waf.md`) : l'URL du service est publique dès sa création, donc la Web ACL doit être en place avant tout trafic. Vérifier que le service reste « Running » avec le contrôle TCP.
3. **Mesure du nombre de sauts de proxy** (image A, depuis deux réseaux d'opérateurs, URL HTTPS directe) : l'opérateur calcule localement `HMAC-SHA-256(jeton, <son adresse publique>)` et appelle `GET /api/v1/survey/_proxy-diagnostic` avec `X-Diag-Token`, `X-Diag-Expect` (et, pour le test falsifié, `X-Forwarded-For: <adresse falsifiée>, <vraie>` + `X-Diag-Spoof`). Lire **uniquement** la ligne `proxy_diagnostic` des journaux (booléens et un nombre : aucune IP). Contrôle négatif : la valeur falsifiée ne doit pas correspondre au nombre de sauts retenu. **Si la mesure contredit l'attente (1 saut), s'arrêter et rendre compte.** Le jeton ne sert qu'une fois (relancer le service pour un nouvel essai).
4. Déployer l'**image B** avec `SURVEY_TRUST_PROXY_HOPS=<valeur mesurée>`, **sans** `SURVEY_DIAG_TOKEN`. Vérifier que l'ancien jeton donne 404.
5. Positionner la rétention CloudWatch à **30 jours** sur les groupes du service ; créer les filtres de métriques et l'alarme de pulvérisation (`infra/cloudwatch.md`).
6. Vérifications **sans écriture** : `/api/v1/survey/health` (constant), `/ready` (200), routes métier sans jeton (401), route inconnue (404), CORS : une requête `Origin: https://campagne.sengp.co` reçoit l'en-tête, toute autre origine non.
**Retour arrière :** redéployer l'image A (diagnostic) ou l'image précédente ; ou bloquer l'accès par la Web ACL. Voir §3.

## G6 — Frontend Vercel indépendant
1. Créer le projet `sengp-survey` dans l'équipe `nii-peur-s-projects`, **sans lien Git**.
2. Préparer un dossier autonome : `SURVEY_API_ORIGIN=https://<id>.us-east-1.awsapprunner.com node survey/scripts/prepare-deploy.js --out <dossier>` ; consigner l'origine, le nombre de fichiers et l'empreinte (`tree_sha256`) dans le rapport de la porte. Le script refuse tant que l'origine réelle n'est pas valide.
3. Déployer **depuis ce dossier** (jamais depuis la racine du dépôt) : `vercel deploy --scope nii-peur-s-projects` ; **pas de promotion en production** avant G7 sans autorisation.
4. Vérifier : l'URL de prévisualisation répond ; la CSP et `config.js` portent la même origine ; les appels API depuis cette origine Vercel sont **refusés par CORS** ; aucune écriture.
**Interdit :** `vercel domains rm sengp.co`, toute commande visant les projets `sengp` ou `sengp-site`.

## G7 — Ouverture du domaine
1. Remplacer la règle `allow-operators` par la **politique WAF publique** (`infra/waf.md`) : groupes gérés Common/KnownBadInputs/IpReputation + `rate-login` 200/5 min/IP + `rate-general` 20 000/5 min/IP, **testés d'abord en Count**.
2. Vérifier que `SURVEY_DIAG_TOKEN` n'est plus défini et que l'image en service est l'image B.
3. Attacher `campagne.sengp.co` au **seul** projet `sengp-survey` (le DNS générique résout déjà vers Vercel : aucun changement DNS). Vérifier le certificat et `https://campagne.sengp.co/connexion.html`.
4. Vérifications **sans écriture**, avec le seul compte administrateur réel : connexion, listes vides, aucun indicateur factice (« Données indisponibles » pour ce qui n'a pas de source), message « L'activation des campagnes n'est pas encore disponible. ».
**Retour arrière :** WAF : revenir à BLOCK + opérateurs ; retirer le domaine du projet `sengp-survey` ; voir §3.

## G9 — Collecte
Conditions : G0 entièrement validé, **clé d'effacement HMAC générée en mémoire et enregistrée dans `sengp/survey/prod/SURVEY_ERASURE_HMAC_KEY`, ARN ajouté à la politique du rôle d'instance et service redéployé avec la référence au secret (autorisations distinctes ; sans cette clé, la collecte reste en 503 et `survey:seed-questionnaire` refuse de publier)**, G0 entièrement validé, procédure d'effacement **opérationnelle et testée de bout en bout**, **registre externe DynamoDB créé (autorisation AWS distincte), chiffré, écriture PENDING, mise à jour APPLIED et rejeu testés**, clés d'effacement en place. Activer ponctuellement l'opérateur avec `npm run survey:enable-publisher`, puis publier : `SURVEY_CONFIRM_PUBLISH_V1=legal-consent-validated npm run survey:seed-questionnaire` avec `SURVEY_PUBLISHER_DATABASE_URL`. Désactiver immédiatement `survey_publisher_operator` avec `npm run survey:disable-publisher`. Ouverture **progressive** (quelques enquêteurs réels d'abord), suivi des alertes, vérification des sauvegardes.

---

## 3. Plan de retour arrière
Le service Survey est indépendant : aucun retour arrière ne touche SEN GP.
1. **Couper l'accès public** : modifier la Web ACL (BLOCK sauf opérateurs).
2. Retirer `campagne.sengp.co` du projet `sengp-survey` si nécessaire.
3. Redéployer l'image Survey précédente ou l'image A de diagnostic. (Ne pas supposer qu'un service App Runner « se met en pause » sans vérifier ses capacités réelles dans la console au moment venu.)
4. Vérifier que **SEN GP principal** reste opérationnel (`/health`, `/health/ready`).
5. **Conserver** données Survey et instantané RDS.
6. Ne supprimer **aucun** secret, rôle IAM, schéma ou donnée sans décision distincte.

## 4. Matrice de contrôle avant chaque porte
| Avant… | Vérifier |
|---|---|
| toute opération | profil `sengp` (compte 7592), plateforme principale saine |
| G4 | instantané RDS terminé, tunnel via SSM uniquement |
| G5 | Web ACL en place **avant** le premier trafic, secrets présents |
| G6 | origine API réelle connue, dossier généré par `prepare-deploy` |
| G7 | image B en service, diagnostic retiré, règles WAF testées en Count |
| G9 | cases du §9 de `data-erasure-procedure.md` toutes cochées |
