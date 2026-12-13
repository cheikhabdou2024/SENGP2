# Runbook de lancement — SEN GP Survey (`https://campagne.sengp.co`)

**Statut : rédigé le 2026-12-13, NON EXÉCUTÉ.** Aucune commande de ce document n'a été lancée en production. Rédiger ce runbook ne vaut **pas** autorisation de production : chaque porte (G1 à G9) exige une autorisation explicite et distincte.

## 0. Décisions validées
- La Phase 4.1 (idempotence de création des campagnes, migration `006_idempotency_keys.sql`) fait partie du MVP.
- Projet Vercel : `sengp-survey`, créé dans l'équipe `nii-peur-s-projects` (affichée « ZamaniFlow »), propriétaire du domaine `sengp.co`.
- Sous-domaine : `https://campagne.sengp.co`.

## 1. Conventions et règles absolues
```bash
export AWS_PROFILE=sengp AWS_REGION=us-east-1 AWS_DEFAULT_REGION=us-east-1 AWS_PAGER=""   # jamais le profil « default » (autre compte)
export SCOPE=nii-peur-s-projects                                                           # équipe Vercel : toujours --scope explicite
export API=https://2txjgdd3cj.us-east-1.awsapprunner.com                                   # API de production (déjà dans survey/src/js/config.js et la CSP)
```
- **Jamais de secret** dans une ligne de commande, un fichier, un journal ou ce document. Les secrets sont générés et lus **en mémoire** par les scripts de l'annexe A.
- Ne **jamais** copier ni consigner les valeurs complètes des variables App Runner : les scripts n'écrivent que les clés qu'ils ajoutent.
- Ne **jamais** exécuter de commande Vercel ciblant `sengp.co`, le projet `sengp` ou le projet `sengp-site` (`vercel domains rm sengp.co`, `vercel remove sengp`…).
- Ne jamais toucher à `frontend/`, `website/`, ni aux projets de l'équipe étrangers à SEN GP.
- **Retour arrière : jamais de suppression du schéma `survey`, des données collectées ou des secrets sans une décision distincte.** Le retour arrière privilégie l'ancienne version du backend, qui laisse les données Survey intactes (voir §17).

## 2. Portes d'autorisation (chacune distincte)
| Porte | Opération | Étapes |
|---|---|---|
| **G0** | Périmètre final et texte de consentement validés | 3, 4 |
| **G1** | Image backend : S3, CodeBuild, redéploiement du service principal | 7 |
| **G2** | Secrets Survey et politique IAM | 8, 9 |
| **G3** | Snapshot RDS, accès temporaire à la base (règle de groupe de sécurité + tunnel) | 10, 11 |
| **G4** | Migrations, isolation, premier administrateur, publication du questionnaire V1 | 12 à 15 |
| **G5** | Fermeture de l'accès, mise à jour d'App Runner (activation du module) | 16, 17 |
| **G6** | Création du projet Vercel et déploiement | 19, 20 |
| **G7** | Association du domaine (mise en ligne publique) | 21 |
| **G8** | Comptes de test et entretien de test en production | 23 |
| **G9** | Ouverture progressive aux utilisateurs réels | 24 |

## 3. Ordre d'exécution recommandé
Préparer et geler → contrôler l'état → **backend d'abord** (image dormante, puis secrets, base, activation) → **front ensuite** → domaine en dernier. Le module Survey répond 503 tant qu'il n'est pas configuré : l'image peut donc être déployée sans effet visible, ce qui permet de prouver l'absence de régression de la plateforme principale avant tout le reste.

---

## Étape 1 — Contrôle des accès et état de référence (lecture seule)
- **Objectif :** partir d'un état connu et enregistrer les références de retour arrière.
- **Prérequis :** poste avec AWS CLI, Vercel CLI connecté, `curl`.
- **Commandes :**
```bash
aws sts get-caller-identity --query '[Account,Arn]' --output text            # compte se terminant par 7592, utilisateur « sengp »
vercel whoami --scope $SCOPE                                                  # compte connecté
vercel project inspect sengp --scope $SCOPE | head -12                        # lecture seule : le projet existant n'est PAS modifié
curl -fsS $API/health && curl -fsS $API/health/ready                         # plateforme principale saine AVANT toute opération
curl -sS -o /dev/null -w "%{http_code}\n" $API/api/v1/survey/health           # attendu aujourd'hui : 404 (module non monté)
aws ecr describe-images --repository-name sengp-backend --query 'reverse(sort_by(imageDetails,&imagePushedAt))[:3].[imageTags,imagePushedAt]' --output text   # noter le tag en service (build-62)
aws rds describe-db-instances --db-instance-identifier sengp-db --query 'DBInstances[0].[DBInstanceStatus,DeletionProtection,BackupRetentionPeriod,LatestRestorableTime]' --output text
```
- **Résultat attendu / vérification :** compte 7592 ; `/health` et `/health/ready` en 200 ; Survey 404 ; RDS `available`, protection active, sauvegardes 7 jours. **Noter** le tag backend en service : c'est la cible du retour arrière.
- **Arrêt :** un contrôle de santé échoue, ou la plateforme principale est déjà dégradée : ne pas continuer.
- **Retour arrière :** sans objet (lecture seule).

## Étape 2 — Variables Vercel
- **Objectif :** confirmer qu'**aucune** variable n'est requise.
- **Fait :** le front est statique. L'adresse de l'API est dans `survey/src/js/config.js` (hôte autre que `localhost` → l'API de production) et la CSP de `survey/vercel.json` n'autorise que cette adresse (`connect-src`). Il n'y a ni variable d'environnement, ni clé.
- **Vérification :** `grep -rn "process.env" survey/src survey/scripts` ne renvoie rien d'utile à l'exécution du site.
- **Conséquence :** ne rien configurer dans l'interface Vercel. Si l'adresse de l'API changait un jour, il faudrait modifier `config.js` **et** la CSP.
- **Retour arrière :** sans objet.

## Étape 3 — Préparation et gel du code (local) — porte G0
- **Objectif :** figer exactement ce qui sera livré.
- **Prérequis :** décision de périmètre (Phase 4.1 incluse, déjà prise) ; **texte de consentement V1 validé par le responsable juridique** (voir §22, point bloquant) ; tests verts (`rapport-tests-lancement.md`).
- **Commandes (dans `backend/`, puis `survey/`) :**
```bash
npx tsc --noEmit && npx eslint src tests --ext .ts && npm test                     # attendu : 0 erreur ; tests unitaires verts
TEST_DATABASE_URL=postgres://…/sengp_test npx jest --config jest.integration.config.js --runInBand tests/integration/survey   # sur base LOCALE de test uniquement
(cd ../survey && npm test && npm run build)                                         # attendu : tests verts ; « survey build: 56 files »
sha256sum -c ../docs/survey/launch/backend-zip-manifest.sha256                      # attendu : 125 « OK »
```
- **Gel :** si un seul fichier du manifeste a changé depuis le 2026-12-13, **régénérer le manifeste** (procédure du manifeste, §4) et le faire valider. Ne plus modifier le code après le gel.
- **Commit/push :** non nécessaires pour la voie S3 (le ZIP est construit depuis le poste). S'ils sont souhaités, ils exigent une autorisation distincte.
- **Arrêt :** un test échoue, un empreinte diffère, un fichier hors manifeste apparaît.
- **Retour arrière :** sans objet (local).

## Étape 4 — Validation du consentement V1 — porte G0
- **Objectif :** éviter de publier un texte à corriger : une version publiée est **immuable** (une correction exige une version 2 et une nouvelle association à la campagne).
- **Contenu actuel (`consent-v1`) :** participation volontaire ; finalité ; nom, prénom et contact conservés à part ; pas de position précise ; suppression sur demande. **Absents :** identité du responsable du traitement, durée de conservation, canal de contact pour exercer ses droits. L'application n'a aucun outil de suppression des données d'un répondant.
- **Vérification :** validation écrite du responsable juridique (par exemple au regard de la loi sénégalaise 2008-12 et d'une éventuelle déclaration à la CDP) **avant** l'étape 14.
- **Arrêt :** pas de validation = pas de publication du questionnaire.

## Étape 5 — Préparation de l'instantané du front (local)
- **Objectif :** déployer un contenu propre, indépendant du dépôt (et du lien `.vercel` de la racine, qui pointe vers `sengp`).
```bash
SNAP="$(mktemp -d)/survey-snapshot"; mkdir -p "$SNAP"
(cd survey && tar --exclude=dist --exclude=node_modules --exclude=tests --exclude=e2e --exclude=.vercel -cf - .) | tar -xf - -C "$SNAP"
cd "$SNAP" && ls && node scripts/build.js        # attendu : package.json scripts src vercel.json ; « survey build: 56 files -> dist »
test ! -d .vercel && echo "aucun lien Vercel hérité"
```
- **Arrêt :** le build échoue, ou un dossier `.vercel` est présent.
- **Retour arrière :** supprimer le dossier temporaire.

## Étape 6 — (réservée) Revue finale des secrets nécessaires
Liste fermée : `SURVEY_DATABASE_URL` et `SURVEY_JWT_SECRET` (étape 8). Aucune autre variable n'est requise (`SURVEY_JWT_EXPIRES_IN` est facultative, 12 h par défaut). **Ne pas définir `FRONTEND_URL`** : il remplacerait toute la liste des origines autorisées (il n'est pas défini aujourd'hui).

---

## Étape 7 — Image backend — porte G1
- **Objectif :** déployer le code (dormant : module Survey en 503) et l'origine CORS `https://campagne.sengp.co`.
- **Prérequis :** étapes 1 et 3 ; `python` (ce poste n'a pas `zip`) ; profil AWS `sengp`.
- **Commandes (dans `backend/`) :**
```bash
T="$(mktemp -d)"
python -m zipfile -c "$T/backend-src.zip" Dockerfile package.json package-lock.json tsconfig.json src      # chemins en « / » (indispensable pour CodeBuild)
unzip -Z1 "$T/backend-src.zip" | grep -v '/$' | wc -l                                                      # attendu : 125
unzip -Z1 "$T/backend-src.zip" | grep -c '\\'                                                              # attendu : 0
aws s3 cp "$T/backend-src.zip" "s3://sengp-codebuild-711387127592/backend-src.zip" --only-show-errors
BID=$(aws codebuild start-build --project-name sengp-build --query 'build.id' --output text)
until [ "$(aws codebuild batch-get-builds --ids "$BID" --query 'builds[0].buildStatus' --output text)" != IN_PROGRESS ]; do sleep 10; done
aws codebuild batch-get-builds --ids "$BID" --query 'builds[0].buildStatus' --output text                  # attendu : SUCCEEDED
ARN=$(aws apprunner list-services --query "ServiceSummaryList[?ServiceName=='sengp-backend'].ServiceArn" --output text)
aws apprunner start-deployment --service-arn "$ARN" --query OperationId --output text
bash ../scripts/wait-apprunner.sh "$ARN"                                                                   # attendu : RUNNING
```
(`scripts/deploy-backend.sh` fait la même chose mais exige `zip` ; il lance aussi les tests.)
- **Variables / secrets :** aucun nouveau.
- **Résultat attendu :** nouvelle image `build-N` poussée ; service `RUNNING`.
- **Vérification :**
```bash
curl -fsS $API/health && curl -fsS $API/health/ready                                   # 200 : plateforme principale saine
curl -sS $API/api/v1/survey/health                                                      # attendu : 503 « Survey module is not available » (monté, non configuré) — et non plus 404
curl -sSI -H "Origin: https://campagne.sengp.co" -X OPTIONS -H "Access-Control-Request-Method: GET" $API/api/v1/survey/health | grep -i access-control-allow-origin   # attendu : https://campagne.sengp.co
curl -sSI -H "Origin: https://evil.example" $API/health | grep -ci access-control-allow-origin                             # attendu : 0
```
- **Arrêt :** build `FAILED`, service pas `RUNNING` après le délai, `/health/ready` ≠ 200, plateforme principale dégradée.
- **Retour arrière :** `AWS_PROFILE=sengp bash scripts/rollback-backend.sh build-62` (remplacer par le tag noté à l'étape 1). Aucune donnée n'est concernée à ce stade.

## Étape 8 — Création des secrets Survey — porte G2
- **Objectif :** créer `sengp/apprunner/prod/SURVEY_DATABASE_URL` et `sengp/apprunner/prod/SURVEY_JWT_SECRET`, générés en mémoire.
- **Prérequis :** étape 7 réussie ; annexe A2.
- **Commande :** `node create-survey-secrets.js` (annexe A2, exécuté dans `backend/` pour utiliser `aws-sdk`).
- **Secrets :** `SURVEY_DATABASE_URL` contient le mot de passe du rôle `survey_app` (24 octets aléatoires, adresse de l'instance RDS, base `sengp_db`) ; `SURVEY_JWT_SECRET` fait 64 caractères et **diffère** de `JWT_SECRET` (le script le vérifie en mémoire). Les valeurs ne sont jamais affichées.
- **Résultat attendu :** deux ARN affichés, longueurs seulement.
- **Vérification :** `aws secretsmanager list-secrets --filters Key=name,Values=sengp/apprunner/prod/SURVEY --query 'SecretList[].Name' --output text` (noms seulement) ; aucune lecture de valeur.
- **Arrêt :** le script refuse d'écraser un secret existant (`ResourceExistsException`) : ne pas forcer, comprendre pourquoi.
- **Retour arrière :** **aucune suppression.** Un secret inutilisé est inoffensif. Si une suppression devient nécessaire : décision distincte, avec délai de récupération.

## Étape 9 — Mise à jour IAM strictement nécessaire — porte G2
- **Objectif :** autoriser le rôle d'instance `sengp-apprunner-instance` à lire **uniquement** les deux nouveaux secrets (la politique en ligne `secrets-apprunner` liste des ARN précis, pas un joker).
- **Commande :** `node iam-add-survey-secrets.js` (simulation par défaut : affiche les ARN à ajouter), puis `node iam-add-survey-secrets.js --apply` (annexe A3).
- **Résultat attendu :** la politique contient les sept ARN existants **plus** deux ; l'action reste `secretsmanager:GetSecretValue` ; aucun joker, aucune autre ressource.
- **Vérification :** `aws iam get-role-policy --role-name sengp-apprunner-instance --policy-name secrets-apprunner --query 'PolicyDocument.Statement[].Resource' --output json` : 9 ARN.
- **Arrêt :** la simulation montre autre chose que deux ajouts.
- **Retour arrière :** `node iam-add-survey-secrets.js --remove --apply` retire ces deux ARN (rien d'autre).

## Étape 10 — Sauvegarde et vérifications RDS — porte G3
- **Objectif :** disposer d'un point de restauration immédiatement avant la migration.
```bash
SNAPID="sengp-db-pre-survey-$(date +%Y%m%d-%H%M)"
aws rds create-db-snapshot --db-instance-identifier sengp-db --db-snapshot-identifier "$SNAPID" --query 'DBSnapshot.Status' --output text
until [ "$(aws rds describe-db-snapshots --db-snapshot-identifier "$SNAPID" --query 'DBSnapshots[0].Status' --output text)" = available ]; do sleep 20; done
aws rds describe-db-instances --db-instance-identifier sengp-db --query 'DBInstances[0].[DBInstanceStatus,DeletionProtection,PubliclyAccessible]' --output text   # available True False
```
- **Résultat attendu / vérification :** snapshot `available` ; instance `available`, protection active, **non publique**.
- **Arrêt :** snapshot en échec ou instance non `available`.
- **Retour arrière :** le snapshot est conservé (ne pas le supprimer).

## Étape 11 — Accès contrôlé à la base — porte G3
- **Objectif :** ouvrir un accès temporaire, restreint à l'instance relais, uniquement pour la durée des étapes 12 à 15. **Ne jamais** ouvrir le port 5432 à une adresse IP ou à `0.0.0.0/0`, ni modifier le groupe d'App Runner.
- **Prérequis :** plugin Session Manager sur le poste (absent par défaut ; il peut être extrait sans installation depuis l'archive officielle AWS dans un dossier temporaire et ajouté au `PATH`) ; l'instance relais `sengp-nat` est en ligne dans SSM.
```bash
SG_RDS=$(aws rds describe-db-instances --db-instance-identifier sengp-db --query 'DBInstances[0].VpcSecurityGroups[0].VpcSecurityGroupId' --output text)
RELAY=$(aws ec2 describe-instances --filters Name=tag:Name,Values=sengp-nat Name=instance-state-name,Values=running --query 'Reservations[0].Instances[0].[InstanceId,SecurityGroups[0].GroupId]' --output text)   # id + groupe du relais
HOST=$(aws rds describe-db-instances --db-instance-identifier sengp-db --query 'DBInstances[0].Endpoint.Address' --output text)
RULE=$(aws ec2 authorize-security-group-ingress --group-id "$SG_RDS" --ip-permissions "IpProtocol=tcp,FromPort=5432,ToPort=5432,UserIdGroupPairs=[{GroupId=<groupe-du-relais>,Description=TEMP-SURVEY-MIGRATION-$(date +%Y%m%d)}]" --query 'SecurityGroupRules[0].SecurityGroupRuleId' --output text)
echo "$RULE"                                                                           # NOTER l'identifiant : il servira à la révocation
aws ssm start-session --target <id-du-relais> --document-name AWS-StartPortForwardingSessionToRemoteHost --parameters "{\"host\":[\"$HOST\"],\"portNumber\":[\"5432\"],\"localPortNumber\":[\"15432\"]}"   # dans un terminal dédié, laissé ouvert
```
- **Résultat attendu :** « Port 15432 opened … Waiting for connections ».
- **Vérification :** le groupe RDS contient **une règle supplémentaire**, source = le groupe du relais, description `TEMP-SURVEY-MIGRATION-…`.
- **Arrêt / nettoyage obligatoire :** à la moindre erreur, passer à l'étape 16 (fermeture) **avant** toute autre action. La règle doit être révoquée y compris en cas d'échec.
- **Retour arrière :** étape 16.

## Étape 12 — Migrations Survey 001 à 006 — porte G4
- **Objectif :** créer le schéma `survey`, le rôle `survey_app` et ses droits, sans toucher au schéma `public`.
- **Prérequis :** étapes 8 à 11 ; consentement validé (étape 4) ; annexe A1.
- **État de référence (lecture) :** nombre de tables du schéma `public` avant : `SELECT count(*) FROM information_schema.tables WHERE table_schema='public'` (via le wrapper, noter la valeur).
- **Commande (dans `backend/`) :**
```bash
node run-with-prod-secrets.js migrate        # annexe A1 : injecte en mémoire SURVEY_ADMIN_DATABASE_URL, SURVEY_DB_PASSWORD, NODE_ENV=production, puis lance « npm run survey:migrate »
```
- **Variables :** `SURVEY_ADMIN_DATABASE_URL` (compte propriétaire, mot de passe lu dans `sengp/apprunner/prod/RDS_PASSWORD`, adresse `127.0.0.1:15432`), `SURVEY_DB_PASSWORD` (extrait de `SURVEY_DATABASE_URL`). `NODE_ENV=production` est nécessaire pour que le lanceur active TLS (RDS l'exige) ; ce lanceur ne vérifie pas le certificat (limite connue : la session passe par un tunnel privé et l'adresse locale ne correspond pas au certificat).
- **Résultat attendu :** `applied 001_survey_schema.sql` … `applied 006_idempotency_keys.sql` (6 lignes), « role survey_app created ».
- **Vérification :** relancer la commande : `applied` vide (rejeu sans effet) ; nombre de tables `public` **identique** à l'état de référence.
- **Arrêt :** toute migration en échec s'annule seule (une transaction par fichier) ; ne pas poursuivre, diagnostiquer. Les fichiers déjà appliqués restent (le rejeu est sûr).
- **Retour arrière :** les migrations sont additives et isolées dans `survey` : **aucun retour arrière destructif**. En cas de doute sur le schéma `public`, décision distincte (le snapshot de l'étape 10 existe).

## Étape 13 — Vérification d'isolation — porte G4
```bash
node run-with-prod-secrets.js isolation      # « npm run survey:check-isolation » avec SURVEY_DATABASE_URL (rôle survey_app) via le tunnel
```
- **Résultat attendu :** toutes les vérifications `ok` : le rôle `survey_app` ne peut lire ni écrire aucune table de l'application (`users`, `missions`, `payments`…), ni créer d'objet.
- **Arrêt :** une seule vérification en échec : **ne pas activer le module** ; fermer l'accès (étape 16) et décider.
- **Retour arrière :** aucun (lecture seule).

## Étape 14 — Premier administrateur — porte G4
```bash
node run-with-prod-secrets.js create-admin -- --email <adresse-du-responsable> --name "<Nom Prénom>"
```
- **Secrets :** le mot de passe provisoire est généré par la commande et **affiché une seule fois dans ce terminal** : le noter dans un gestionnaire de mots de passe, le transmettre par un canal sûr, puis effacer l'écran. Le compte doit le changer à la première connexion (imposé par le serveur).
- **Résultat attendu :** `survey_admin created: <adresse>`.
- **Vérification :** connexion testée à l'étape 22.
- **Arrêt :** adresse déjà utilisée (409) : choisir une autre adresse, ne rien forcer.
- **Retour arrière :** suspendre le compte (interface) : pas de suppression.

## Étape 15 — Publication du questionnaire V1 — porte G4
```bash
node run-with-prod-secrets.js seed           # « npm run survey:seed-questionnaire »
```
- **Attention :** la commande publie la version 1 **et crée puis active** la campagne « Enquête voyageurs et mobilisation des GP » si aucune autre campagne n'est en cours. Aucune collecte n'est pourtant possible tant qu'**aucun compte d'enquêteur** n'existe : ne pas en créer avant l'étape 23.
- **Résultat attendu :** `Questionnaire v1 published.` ; relancée : `already published (unchanged)`.
- **Vérification :** après activation du module (étape 17) : `GET /questionnaires/active` répond avec la version 1.
- **Arrêt :** si le texte de consentement n'est pas validé : **ne pas exécuter** (publication irréversible).
- **Retour arrière :** une version publiée est immuable ; pas de suppression. Une correction = version 2 (hors de ce runbook).

## Étape 16 — Fermeture de l'accès temporaire — porte G5 (obligatoire, même en cas d'échec)
```bash
# arrêter le tunnel (Ctrl+C dans le terminal dédié) puis :
aws ssm describe-sessions --state Active --query 'Sessions[].SessionId' --output text            # attendu : vide (sinon : aws ssm terminate-session --session-id <id>)
aws ec2 revoke-security-group-ingress --group-id "$SG_RDS" --security-group-rule-ids "$RULE" --query Return --output text   # attendu : True
aws ec2 describe-security-groups --group-ids "$SG_RDS" --query 'SecurityGroups[0].IpPermissions[].UserIdGroupPairs[].GroupId' --output text   # attendu : seulement le groupe d'App Runner
```
- **Vérification :** plus de règle temporaire, plus de session, port local 15432 fermé.
- **Arrêt :** la révocation échoue : incident de sécurité, la résoudre immédiatement avant toute autre action.

## Étape 17 — Activation du module : mise à jour d'App Runner — porte G5
- **Objectif :** ajouter **uniquement** les deux références de secrets au service, sans toucher aux autres variables.
- **Commande :** `node update-apprunner-survey.js` (annexe A4 ; simulation par défaut), puis `--apply`. App Runner redéploie l'image `latest` (celle de l'étape 7) avec les nouveaux secrets.
- **Vérification :**
```bash
bash ../scripts/wait-apprunner.sh "$ARN"                                              # RUNNING
curl -fsS $API/health && curl -fsS $API/health/ready                                  # plateforme principale toujours saine
curl -sS $API/api/v1/survey/health                                                    # {"success":true,"module":"survey","enabled":true}
curl -sS $API/api/v1/survey/ready                                                     # base Survey joignable (200)
curl -sS -o /dev/null -w "%{http_code}\n" $API/api/v1/survey/auth/me                  # 401 (jeton absent) : authentification active
```
- **Arrêt :** service non `RUNNING`, `/health/ready` ≠ 200, ou `enabled:false` (secret absent, trop court, ou égal à `JWT_SECRET`).
- **Retour arrière :** `node update-apprunner-survey.js --remove --apply` retire les deux clés (le module redevient 503) ; ou retour d'image : `AWS_PROFILE=sengp bash scripts/rollback-backend.sh build-62`. **Dans les deux cas, schéma, données et secrets Survey sont conservés.**

## Étape 18 — (réservée) Observation de 30 minutes
Surveiller les journaux du service (`/aws/apprunner/sengp-backend/…/application`) et `/health/ready` : aucune erreur 5xx nouvelle, aucune connexion refusée à la base. Si une dégradation de la plateforme principale apparaît : retour d'image immédiat (étape 17).

## Étape 19 — Création du projet Vercel `sengp-survey` — porte G6
- **Objectif :** un projet **indépendant** de `sengp` et `sengp-site`, dans l'équipe propriétaire du domaine.
- **Prérequis :** étape 5 (instantané) ; Vercel connecté ; **exécuter depuis `$SNAP`** (jamais depuis la racine du dépôt, qui est liée à `sengp`).
```bash
cd "$SNAP"
vercel project create sengp-survey --scope $SCOPE
vercel link --yes --project sengp-survey --scope $SCOPE
cat .vercel/project.json                    # projectName attendu : sengp-survey (et NON sengp)
```
- **Configuration :** `survey/vercel.json` porte déjà : framework `null`, installation `echo …`, build `node scripts/build.js`, sortie `dist`, en-têtes de sécurité et CSP. Répertoire racine : celui de l'instantané (laisser vide) ; si un jour le dépôt est connecté à Git, définir le répertoire racine `survey`. Ne **pas** connecter Git ni activer de déploiement automatique tant que le code n'est pas commité.
- **Arrêt :** `projectName` ≠ `sengp-survey` : **ne rien déployer**, supprimer le dossier `.vercel` de l'instantané et recommencer.
- **Retour arrière :** aucun effet public à ce stade (projet vide).

## Étape 20 — Déploiement du front — porte G6
```bash
cd "$SNAP"
vercel deploy --prod --yes --scope $SCOPE   # build sur Vercel : node scripts/build.js
```
- **Résultat attendu :** une adresse `https://sengp-survey-….vercel.app`, build réussi.
- **Vérification (statique seulement : l'API refusera cette origine, c'est normal) :**
```bash
U=<adresse-affichée>
curl -sSI $U/ | grep -iE "^HTTP|content-security-policy|strict-transport|x-frame-options|x-content-type"     # 200 + en-têtes de vercel.json
curl -sSI $U/sw.js | grep -i cache-control                       # no-cache, no-store, must-revalidate
curl -sS $U/sw.js | grep -c "__BUILD_ID__"                       # 0 : l'identifiant de build a été injecté
curl -sS $U/manifest.json | head -c 120
```
- **Arrêt :** build en échec, en-têtes manquants (CSP absente), `__BUILD_ID__` encore présent.
- **Retour arrière :** `vercel rollback` (déploiement précédent) ; au premier déploiement, il n'y en a pas : le site n'est pas encore public (pas de domaine).

## Étape 21 — Association du sous-domaine — porte G7 (mise en ligne publique)
- **Objectif :** `campagne.sengp.co` → `sengp-survey`. **Aucun enregistrement DNS à créer ni modifier** : le joker `* ALIAS cname.vercel-dns-016.com.` existe déjà, `campagne.sengp.co` résout déjà vers Vercel, et le domaine appartient à la même équipe.
- **Prérequis :** étapes 17 et 20 réussies (API prête, CORS en place) ; décision G7.
```bash
vercel domains add campagne.sengp.co sengp-survey --scope $SCOPE
vercel domains inspect campagne.sengp.co --scope $SCOPE            # affectation au projet sengp-survey
```
- **Vérification :**
```bash
curl -sSI https://campagne.sengp.co/ | grep -iE "^HTTP|content-security-policy|strict-transport"      # 200 (et non plus 404 DEPLOYMENT_NOT_FOUND) ; certificat valide (Let's Encrypt, autorisé par les CAA)
curl -sS https://sengp.co -o /dev/null -w "%{http_code}\n"; curl -sS https://www.sengp.co -o /dev/null -w "%{http_code}\n"    # inchangés (apex et www)
```
- **Arrêt :** certificat non émis après quelques minutes ; une autre adresse du domaine change de comportement.
- **Retour arrière :** retirer **uniquement** `campagne.sengp.co` du projet (interface Vercel : Projet → Settings → Domains, ou `vercel alias rm campagne.sengp.co --scope $SCOPE`). **Jamais** `vercel domains rm sengp.co`. Le DNS n'ayant pas bougé, l'adresse redevient 404 comme avant.

## Étape 22 — Tests de santé et de configuration (sans donnée)
| Contrôle | Commande / action | Attendu |
|---|---|---|
| Page de connexion | ouvrir `https://campagne.sengp.co/` | page de connexion, aucune erreur de console, aucune violation CSP |
| CORS depuis le vrai domaine | connexion administrateur depuis la page | la requête `/auth/login` aboutit (pas d'erreur CORS) |
| Premier administrateur | connexion avec le mot de passe provisoire | changement de mot de passe **imposé**, puis accès au tableau de bord |
| Refus sans jeton | `curl $API/api/v1/survey/accounts` | 401 |
| Droits | avec des comptes de test (étape 23) | superviseur et enquêteur : 403 sur `/campaigns` et `/investigators` |
| Plateforme principale | `$API/health`, `/health/ready`, parcours habituel de `sengp` | inchangés |

## Étape 23 — Tests fonctionnels en production — porte G8
- **Objectif :** vérifier le parcours réel avec des comptes **identifiés comme tests** (adresses `test-…@…`, noms « TEST SEN GP »).
1. Administrateur : créer un superviseur de test et un enquêteur de test rattaché (interface) ; communiquer leurs mots de passe provisoires par un canal sûr.
2. Enquêteur de test : connexion, changement de mot de passe, `enqueteur.html`, **un entretien de test complet** (répondant fictif « TEST SEN GP », consentement V1 coché).
3. **Persistance :** l'entretien apparaît dans « Mes entretiens » de l'enquêteur ; le tableau de bord administrateur passe à 1 entretien soumis ; l'API ne renvoie ni identité ni contact.
4. **Cloisonnement :** un second compte enquêteur de test ne voit pas l'entretien du premier ; le superviseur ne voit que son équipe.
5. **Sessions :** suspendre l'enquêteur de test (interface administrateur) → sa session est coupée (401) et sa connexion refusée (403) ; le réactiver.
6. **Idempotence (Phase 4.1) :** créer un brouillon de campagne de test depuis le formulaire ; coupure réseau simulée (outils du navigateur : hors ligne au moment de l'envoi) puis réessai → une seule campagne ; supprimer ce brouillon de test (interface).
- **Données de test :** les entretiens de test restent dans la base. Ils sont identifiables (compte enquêteur de test, répondant « TEST SEN GP ») et **doivent être exclus de l'analyse**. Leur suppression logique (`deleted_at`) exige une nouvelle fenêtre d'accès (étapes 11 et 16) et une autorisation distincte ; le tableau de bord ne compte pas les entretiens supprimés logiquement.
- **Arrêt :** le moindre échec de ces tests (perte d'entretien, donnée visible par le mauvais rôle) bloque l'ouverture du pilote.
- **Retour arrière :** suspendre les comptes de test ; ne rien supprimer.

## Étape 24 — Pilote progressif — porte G9
| Phase | Périmètre | Durée | Critères pour passer à la suivante |
|---|---|---|---|
| P0 | Administrateur seul (comptes réels : superviseur et 2 enquêteurs créés, non communiqués) | 1 jour | Étapes 22 et 23 sans réserve |
| P1 | 1 superviseur, 2 enquêteurs, **10 entretiens au plus** | 1 jour | 0 entretien perdu, 100 % d'envois réussis, 0 erreur 5xx, 0 erreur 429, `/health/ready` stable |
| P2 | 5 enquêteurs au plus | 1 semaine | Mêmes critères ; contrôle quotidien du nombre d'entretiens (application et base) |
| P3 | Déploiement général | — | Décision distincte de la direction |

**Protocole de terrain (lancement exclusivement en ligne — à remettre aux enquêteurs) :**
- Réseau obligatoire pendant tout l'entretien. Aucun mode hors ligne.
- **Se connecter chaque matin** : le jeton dure 12 heures. S'il expire pendant l'envoi, l'application renvoie à la connexion et **l'entretien en cours est perdu**.
- Ne jamais recharger la page ni fermer l'onglet pendant un entretien ; envoyer chaque entretien dès qu'il est terminé.
- Si l'envoi échoue sans que la page change : ne pas fermer l'écran, rétablir le réseau, renvoyer.
- Une seule campagne est active ; aucune interface ne permet de l'activer ou de la clore (voir limites).

**Surveillance :** journaux du service (erreurs, 5xx, 429), `/health/ready`, nombre d'entretiens, connexions à la base. **Arrêt d'urgence :** retirer le domaine du projet (étape 21, retour arrière) et, si nécessaire, désactiver le module (étape 17, retrait des secrets) : les données sont conservées.

---

## 17 bis. Retour arrière global (synthèse)
| Situation | Action | Effet sur les données Survey |
|---|---|---|
| Image backend défectueuse | `AWS_PROFILE=sengp bash scripts/rollback-backend.sh <tag précédent>` | **Conservées** (schéma, données, secrets intacts) |
| Module Survey à désactiver | `node update-apprunner-survey.js --remove --apply` | Conservées (le module répond 503) |
| Front à retirer | retirer `campagne.sengp.co` du projet (jamais `sengp.co`) | Sans effet |
| Mauvais secret / politique IAM | `iam-add-survey-secrets.js --remove --apply` ; corriger le secret **par une nouvelle version**, pas par suppression | Conservées |
| Migration en échec | rien à défaire (transaction par fichier) ; rejouer après correction | Conservées |
| **Schéma `survey` : suppression, restauration du snapshot, suppression de secrets** | **Interdits sans décision distincte** | — |

Un retour d'image ne défait pas les migrations : elles restent compatibles avec l'ancienne version (ajouts seulement, dans un schéma séparé).

## 22. Conditions de lancement et blocages connus
1. **Consentement V1** à valider juridiquement avant l'étape 15 (publication irréversible). **Critique.**
2. **Autorisation d'accès à la base** pour les étapes 10 à 16. **Critique.**
3. **Limites du lancement en ligne** : perte d'un entretien si le jeton expire pendant l'envoi ; protocole de terrain obligatoire. **Élevée.**
4. **Limite de débit** : 100 requêtes par 15 minutes et par adresse IP : plusieurs enquêteurs derrière une même adresse d'opérateur peuvent être limités (429). Surveiller en P1 et P2. **Moyenne.**
5. **Pas d'interface pour activer ou clore une campagne** (API seulement). **Moyenne.**
6. **Pas d'outil de suppression des données d'un répondant** (promesse du consentement). **Élevée.**
7. **Connexion à la base sans vérification de certificat** (`rejectUnauthorized: false`) : à durcir. **Moyenne.**
8. **Service partagé** : le module Survey est servi par le même service App Runner que la plateforme principale. **Moyenne** (alternative : un second service, plus isolé et plus coûteux).

---

## Annexe A — Scripts opérateur (non exécutés, non versionnés)
À placer dans `backend/` (pour utiliser `aws-sdk`, dépendance existante) **sur le poste de l'opérateur**, hors dépôt versionné. Syntaxe vérifiée (`node --check`) ; **jamais exécutés** : à valider à blanc (modes simulation) avant G2/G5.

### A1. `run-with-prod-secrets.js` — lance une commande Survey avec les secrets injectés en mémoire
```js
// usage : node run-with-prod-secrets.js <migrate|isolation|create-admin|seed> [-- args…]   (tunnel SSM ouvert sur 127.0.0.1:15432)
const AWS = require('aws-sdk'), { spawn } = require('child_process');
const sm = new AWS.SecretsManager({ region: 'us-east-1' });
const get = async (n) => (await sm.getSecretValue({ SecretId: `sengp/apprunner/prod/${n}` }).promise()).SecretString;
const SCRIPTS = { migrate: 'survey:migrate', isolation: 'survey:check-isolation', 'create-admin': 'survey:create-admin', seed: 'survey:seed-questionnaire' };
(async () => {
  const [, , cmd, ...rest] = process.argv;
  if (!SCRIPTS[cmd]) throw new Error('commande inconnue');
  const surveyUrl = new URL(await get('SURVEY_DATABASE_URL'));
  const local = (u, user, pass) => `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@127.0.0.1:15432${u.pathname}`;
  const env = { ...process.env, NODE_ENV: 'production',
    SURVEY_DATABASE_URL: local(surveyUrl, surveyUrl.username, decodeURIComponent(surveyUrl.password)),
    SURVEY_DB_PASSWORD: decodeURIComponent(surveyUrl.password),
    SURVEY_JWT_SECRET: await get('SURVEY_JWT_SECRET') };
  if (cmd === 'migrate') env.SURVEY_ADMIN_DATABASE_URL = local(surveyUrl, 'sengpadmin', await get('RDS_PASSWORD'));  // compte propriétaire, jamais affiché
  const args = ['run', SCRIPTS[cmd], ...(rest.length ? ['--', ...rest.filter((a) => a !== '--')] : [])];
  spawn('npm', args, { env, stdio: 'inherit', shell: true }).on('exit', (c) => process.exit(c));
})().catch((e) => { console.error('Échec :', e.code || e.message); process.exit(1); });   // jamais de valeur dans les messages
```

### A2. `create-survey-secrets.js` — crée les deux secrets (valeurs générées en mémoire)
```js
const AWS = require('aws-sdk'), crypto = require('crypto');
const sm = new AWS.SecretsManager({ region: 'us-east-1' }), rds = new AWS.RDS({ region: 'us-east-1' });
(async () => {
  const host = (await rds.describeDBInstances({ DBInstanceIdentifier: 'sengp-db' }).promise()).DBInstances[0].Endpoint.Address;
  const dbPassword = crypto.randomBytes(24).toString('base64url');
  const jwt = crypto.randomBytes(48).toString('base64url');            // 64 caractères
  const mainJwt = (await sm.getSecretValue({ SecretId: 'sengp/apprunner/prod/JWT_SECRET' }).promise()).SecretString;
  if (jwt === mainJwt || jwt.length < 32) throw new Error('secret Survey invalide');
  const url = `postgresql://survey_app:${dbPassword}@${host}:5432/sengp_db`;
  for (const [name, value] of [['SURVEY_DATABASE_URL', url], ['SURVEY_JWT_SECRET', jwt]]) {
    const r = await sm.createSecret({ Name: `sengp/apprunner/prod/${name}`, SecretString: value, Description: 'SEN GP Survey (phase pilote)' }).promise();  // refuse d'écraser
    console.log(name, r.ARN.replace(/\d{8}(\d{4})/, '********$1'), 'longueur', value.length);
  }
})().catch((e) => { console.error('Échec :', e.code || e.message); process.exit(1); });
```

### A3. `iam-add-survey-secrets.js` — ajoute (ou retire) exactement deux ARN
```js
// usage : node iam-add-survey-secrets.js [--remove] [--apply]   (sans --apply : simulation)
const AWS = require('aws-sdk'); const iam = new AWS.IAM(), sm = new AWS.SecretsManager({ region: 'us-east-1' });
const ROLE = 'sengp-apprunner-instance', POLICY = 'secrets-apprunner', NAMES = ['SURVEY_DATABASE_URL', 'SURVEY_JWT_SECRET'];
(async () => {
  const remove = process.argv.includes('--remove'), apply = process.argv.includes('--apply');
  const arns = []; for (const n of NAMES) arns.push((await sm.describeSecret({ SecretId: `sengp/apprunner/prod/${n}` }).promise()).ARN);
  const doc = JSON.parse(decodeURIComponent((await iam.getRolePolicy({ RoleName: ROLE, PolicyName: POLICY }).promise()).PolicyDocument));
  const st = doc.Statement.find((s) => [].concat(s.Action).includes('secretsmanager:GetSecretValue'));
  const before = [].concat(st.Resource);
  st.Resource = remove ? before.filter((a) => !arns.includes(a)) : [...new Set([...before, ...arns])];
  console.log(remove ? 'retrait' : 'ajout', 'ARN avant', before.length, 'après', st.Resource.length, apply ? '(appliqué)' : '(simulation)');
  if (st.Resource.some((r) => r.includes('*'))) throw new Error('joker interdit');
  if (apply) await iam.putRolePolicy({ RoleName: ROLE, PolicyName: POLICY, PolicyDocument: JSON.stringify(doc) }).promise();
})().catch((e) => { console.error('Échec :', e.code || e.message); process.exit(1); });
```

### A4. `update-apprunner-survey.js` — ajoute (ou retire) les deux références de secrets
```js
// usage : node update-apprunner-survey.js [--remove] [--apply]   (sans --apply : simulation)
const AWS = require('aws-sdk'); const ar = new AWS.AppRunner({ region: 'us-east-1' }), sm = new AWS.SecretsManager({ region: 'us-east-1' });
const NAMES = ['SURVEY_DATABASE_URL', 'SURVEY_JWT_SECRET'];
(async () => {
  const remove = process.argv.includes('--remove'), apply = process.argv.includes('--apply');
  const svc = (await ar.listServices().promise()).ServiceSummaryList.find((s) => s.ServiceName === 'sengp-backend');
  const cfg = (await ar.describeService({ ServiceArn: svc.ServiceArn }).promise()).Service.SourceConfiguration;
  const ic = cfg.ImageRepository.ImageConfiguration; ic.RuntimeEnvironmentSecrets = ic.RuntimeEnvironmentSecrets || {};
  const before = Object.keys(ic.RuntimeEnvironmentSecrets).length;
  for (const n of NAMES) {
    if (remove) delete ic.RuntimeEnvironmentSecrets[n];
    else ic.RuntimeEnvironmentSecrets[n] = (await sm.describeSecret({ SecretId: `sengp/apprunner/prod/${n}` }).promise()).ARN;
  }
  console.log('secrets référencés avant', before, 'après', Object.keys(ic.RuntimeEnvironmentSecrets).length, apply ? '(appliqué)' : '(simulation)');   // jamais de valeur
  if (apply) console.log('opération', (await ar.updateService({ ServiceArn: svc.ServiceArn, SourceConfiguration: cfg }).promise()).OperationId);
})().catch((e) => { console.error('Échec :', e.code || e.message); process.exit(1); });
```
Notes : la configuration renvoyée par `describeService` est ré-envoyée **telle quelle** avec seulement ces deux clés ajoutées ou retirées ; elle n'est ni écrite dans un fichier ni affichée (les variables en clair, hôtes et identifiants, ne sont pas consignées). Attendre ensuite l'état `RUNNING` (`scripts/wait-apprunner.sh`).
