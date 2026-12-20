# Exécution G1b à G7 — 15 décembre 2026

État réel après exécution (aucun secret, aucune adresse IP d'opérateur).

## G1b — images
- Premier essai CodeBuild : **échec voulu du garde-fou** avant toute poussée. `git archive` convertissait les fins de ligne en CRLF (`core.autocrlf=true` du poste) ; `set -euo pipefail\r` a fait échouer `survey-image-checks.sh`. Correction : `git -c core.autocrlf=false -c core.eol=lf archive` dans `scripts/make-survey-archive.js`.
- Second essai : commit `88f9f8f9a76e…`, archive SHA-256 `5d281ab0…94dd0`, « ALL IMAGE CHECKS PASSED », deux poussées après les contrôles.
- Image B (finale) : tag `88f9f8f9a76e`, digest `sha256:16a6751a…493192`. Image A (diagnostic) : tag `88f9f8f9a76e-diag`, digest `sha256:06b984fd…3c7d3`.

## G3/G4 — base
- Instantané RDS `sengp-survey-pre-migration-20261215` avant toute migration.
- Accès temporaire : règle 5432 depuis le relais SSM + tunnel SSM, **retirés** ensuite ; il ne reste que la règle depuis `sengp-survey-apprunner`.
- Le bootstrap a échoué une première fois sur RDS (`permission denied to alter role` : le compte maître RDS ne peut pas repositionner SUPERUSER/REPLICATION/BYPASSRLS, même vers NO). Transaction annulée, rien créé. Correction dans `migrate.ts` (commit `5dfc327`) : `ALTER ROLE` ne touche que CREATEDB/CREATEROLE ; vérification explicite qu'aucun rôle Survey n'a de privilège élevé.
- Migrations 001 à 011 appliquées ; `survey:check-isolation` : tous les contrôles passent, en TLS `verify-full`.
- **Restant :** désactiver `survey_migrator` (NOLOGIN ; expire de toute façon le 17 décembre) et créer le premier administrateur réel (G4c) — nécessite l'identité réelle de l'administrateur.

## G5 — service
- Service App Runner `sengp-survey` (image A puis image B), 0,25 vCPU / 512 Mo, 1 à 3 instances, contrôle TCP, déploiement automatique désactivé, VPC connecteur dédié, 2 secrets.
- Web ACL associée dès la création. L'adresse IPv4 d'opérateur avait changé (adresse dynamique) : l'adresse courante a été ajoutée au jeu d'IP.
- Mesure du nombre de sauts : **1 saut** (`match_1` vrai ; l'adresse falsifiée n'apparaît qu'au rang 2). **Faite depuis un seul réseau**, pas deux comme prévu au runbook.
- Image B déployée avec `SURVEY_TRUST_PROXY_HOPS=1`, sans jeton de diagnostic (jeton consommé ; route diagnostic = 404).
- Vérifications : santé 200, `/ready` 200, routes métier 401, route inconnue 404, CORS seulement pour `https://campagne.sengp.co`. Rétention des journaux : 30 jours.
- **Non fait :** alarme de pulvérisation CloudWatch (aucune cible de notification définie).

## G6/G7 — frontend et domaine
- Projet Vercel `sengp-survey` (équipe `nii-peur-s-projects`, sans lien Git), déployé depuis un dossier autonome (58 fichiers, `tree_sha256` `ead1d95d…f63e1`).
- Politique WAF publique : défaut Allow, IpReputation, KnownBadInputs, Common (SizeRestriction_BODY en Count), `rate-login` 200/5 min, `rate-general` 20 000/5 min ; essai en Count puis Block ; la liste blanche opérateur n'existe plus.
- `campagne.sengp.co` attaché au seul projet `sengp-survey` ; certificat `*.sengp.co` (Let's Encrypt) ; pages en 200.

## Reste fermé volontairement
Collecte : réponse 503 `COLLECTION_DISABLED` ; aucune clé HMAC, aucun registre DynamoDB, aucun questionnaire publié, aucune donnée ni compte fictif.

## Préparation de G9 (15 décembre 2026) — sans publication
- Premier administrateur réel créé (G4c) ; `survey_publisher_operator` et `survey_migrator` remis en NOLOGIN ; accès temporaire à la base retiré.
- Alarmes CloudWatch (5) et liste SNS `sengp-survey-alerts` (abonnement e-mail à confirmer par l'opérateur).
- Registre DynamoDB `sengp-survey-erasure-ledger` : à la demande, PITR activé, protection contre la suppression, chiffrement par défaut de DynamoDB (la clé gérée `aws/dynamodb` est introuvable dans le compte ; aucune clé personnalisée créée). Adaptateur validé contre une table jetable (début idempotent, lecture cohérente, marquage appliqué, rejeu) puis table jetable supprimée. Aucune donnée écrite dans la vraie table.
- Secret `sengp/survey/prod/SURVEY_ERASURE_HMAC_KEY` créé (généré en mémoire), ARN ajouté au rôle d'instance, service redéployé (image B inchangée), démarrage sain.
- **Non fait, à autoriser :** publication du questionnaire V1 (`SURVEY_CONFIRM_PUBLISH_V1=legal-consent-validated`, exige la validation juridique du consentement V1) ; essai d'effacement de bout en bout sur la base réelle impossible sans donnée réelle (essais faits localement).

## Publication du questionnaire V1 (15 décembre 2026)
- Consentement V1 déclaré validé juridiquement par l'opérateur ; `survey:seed-questionnaire` exécuté avec `SURVEY_CONFIRM_PUBLISH_V1=legal-consent-validated`, la clé d'effacement valide et `--ledger-table sengp-survey-erasure-ledger` : « Questionnaire v1 published » (la campagne est activée par la même commande).
- Rôle `survey_publisher_operator` activé le temps de l'opération puis remis en NOLOGIN ; accès temporaire à la base (règle de groupe de sécurité, tunnel SSM) retiré.
- Après publication : `/ready` 200, `campagne.sengp.co` 200, registre DynamoDB vide (0 entrée). Aucune donnée ni compte fictif.
- Reste : création des comptes réels, ouverture progressive, essai d'effacement réel dès qu'une donnée réelle existe.

## Phases 0 et 1 (16 décembre 2026)
- **Phase 1 en production** : migration 012 appliquée après instantané `sengp-survey-pre-phase1-20261216` ; image `126e5da2326c` ; frontend redéployé (tree_sha256 `9b7128fc…21e5`). Cycle de vie des campagnes, zones, affectations, objectifs par zone, avancement. La campagne V1 n'a **aucune affectation** : l'administrateur doit affecter les enquêteurs avant tout entretien.
- **Phase 0** : environnement de formation séparé (RDS `sengp-survey-formation-db`, service `sengp-survey-formation`, secrets `sengp/survey/formation/*`, rôle d'instance dédié, connecteur et groupes de sécurité dédiés, projet Vercel `sengp-survey-formation`, domaine `formation.sengp.co`). Garde `SURVEY_ENV` : refus de démarrer si le nom de la base ne correspond pas. Données synthétiques par `survey/scripts/seed-formation.js`.
- Incidents : `ALTER ROLE ... VALID UNTIL` ne prend pas d'expression (première tentative sans effet) ; le script de données avait réutilisé le mot de passe de l'administrateur pour les enquêteurs (formation réinitialisée avec `survey:reset-formation`, puis rechargée) ; le CORS n'autorisait pas `PUT` (corrigé avant le déploiement).
- Coût ajouté ≈ 25 USD/mois (RDS de formation, service App Runner de formation).

## Phase 2 et phase 3 (16 décembre 2026)
- **Phase 2** (collecte hors ligne) : frontend seul, déployé en formation et en production (image inchangée `126e5da2326c`). Voir `collecte-hors-ligne.md`.
- **Phase 3** (contrôle qualité) : instantané `sengp-survey-pre-phase3-20261216`, migration 013 appliquée en production (0 entretien à ce jour), image `adce75d241fe`, frontend redéployé. Voir `controle-qualite.md`. Formation : migrée, réinitialisée et rechargée avec des cas de contrôle (3 entretiens très courts, 2 en ligne droite, 1 doublon) ; `SURVEY_ODD_HOURS_CHECK=off` y est positionné (production : actif).
- Les mots de passe de formation des deux superviseurs ont été changés lors des vérifications (premier changement déjà fait).

## Phase 4 (16 décembre 2026)
- **Résultats, tableaux de bord, exports** (voir `resultats-et-exports.md`). Aucune nouvelle table ni colonne : un rôle SQL de lecture seule `survey_reporting` (NOLOGIN, droits par colonne) créé par `survey:ensure-reporting-role` (compte maître, idempotent, sans toucher aux mots de passe) puis droits appliqués par `survey:migrate` ; `survey:check-isolation` passe de 28 à 35 contrôles (tous réussis, formation et production).
- Image `f5c3e09d479a` (CodeBuild, « ALL IMAGE CHECKS PASSED »). Formation : rôle, droits, service, frontend ; production : instantané `sengp-survey-pre-phase4-20261216`, rôle, droits, service, frontend. Accès temporaires (règles de groupe de sécurité, tunnels SSM) fermés ; migrateur remis en NOLOGIN.
- Vérifications formation : 27/27 contrôles en navigateur réel (administrateur, superviseur, enquêteur), 132 effectifs de l'API recoupés avec le comptage direct de l'export CSV (3 bases), 0 écart. Production : `/ready` 200, nouvelles routes 401 sans jeton, en-têtes CORS exposés, aucun message d'erreur dans les journaux.
- Tests : 222 unitaires Survey, 36 intégration (résultats + schéma) puis suite complète, 260 frontend.

## Phase 5 (16 décembre 2026)
- **Comptes, invitations, double authentification, notifications** (voir `comptes-et-securite.md`). Migration 014 (jetons à empreinte, TOTP chiffré, codes de secours, notifications), image `5dcae2d87025`, routes 46 → 59.
- Formation : migration, service (`SURVEY_REQUIRE_ADMIN_2FA=off`, e-mail désactivé), frontend ; 12/12 contrôles en navigateur réel (cloche, import avec erreurs, activation du second facteur, connexion en deux temps, remise à zéro). Production : instantané `sengp-survey-pre-phase5-20261216`, migration, isolation (35 contrôles) réussie, service avec second facteur administrateur EXIGÉ et e-mail SES, frontend. Accès temporaires fermés, migrateur NOLOGIN.
- SES : domaine `sengp.co` vérifié (DKIM, 3 CNAME ajoutés dans la zone DNS de Vercel, enregistrements Google existants intacts) ; utilisateur IAM `sengp-survey-ses-smtp` limité à `ses:SendRawEmail` depuis `no-reply@sengp.co` ; secret `sengp/survey/SURVEY_SMTP_URL` ; politique du rôle d'instance étendue à ce seul secret. Compte SES en bac à sable : demande d'accès production déposée ; adresse de l'administrateur soumise à vérification.
- Tests : suite d'intégration complète verte (436 réussis, 6 ignorés), 36 tests unitaires de sécurité des comptes, 269 tests frontend.

## Phase 6 (16 décembre 2026)
- **Éditeur de questionnaires** (voir `editeur-de-questionnaires.md`) : migration 015 (famille, validation du consentement enregistrée, déclencheur de garde ; la V1 reçoit sa famille `sengp-voyageurs-gp`), 6 routes (65 au total), image `717ccddaf05f`.
- Formation : migration, isolation, service, frontend ; 15/15 contrôles en navigateur réel (création, modèle, condition vers la question précédente, enregistrement, aperçu, problème signalé en français, publication avec attestation, verrouillage, nouvelle version). Production : instantané `sengp-survey-pre-phase6-20261216`, migration, isolation, service, frontend. Accès temporaires fermés, migrateur NOLOGIN.
- Tests : suite d'intégration complète verte (dont 10 tests de l'éditeur), 250 unitaires, 277 frontend.

## Phase 7 (17 décembre 2026)
- **Conformité et exploitation** (voir conformite-et-exploitation.md) : conservation de **24 mois après la clôture** (décision du propriétaire), suppression automatique toutes les 6 h, écran Conformité, registre des demandes d'effacement (30 jours), notification 30 jours avant l'échéance. Migration 016, image 7f6d8b0303dd, routes 65 → 69.
- **Défaut corrigé** : 195 refus sur 200 envois simultanés (connexion du pool gardée pendant une seconde demande). Régression testée.
- **Essai de restauration** (formation) : 28 min 2 s, contenu identique, isolation réussie ; RPO observé ≈ 3 min. Instance de test supprimée.
- **Surveillance** : tableau de bord CloudWatch sengp-survey, alarmes RDS (processeur, stockage, connexions, mémoire) et App Runner (5xx), alarme de la tâche de conservation, abonnement aux événements RDS (sauvegardes) sur le sujet SNS sengp-survey-alerts — **abonnement e-mail toujours « en attente de confirmation »**.
- Formation : migration, isolation, service, frontend ; 10/10 contrôles en navigateur réel (conservation, registre complet, retard, identifiant invalide refusé, CSP). Production : instantané sengp-survey-pre-phase7-20261217, migration 016, isolation (35 contrôles) réussie, service, frontend ; /ready 200, nouvelles routes 401 sans jeton, aucune alarme, SEN GP principal inchangé. Accès temporaires fermés, migrateur NOLOGIN.
- Tests : suite d'intégration complète 455 réussis (6 ignorés), 257 unitaires, 281 frontend.

## Clôture des points ouverts de la phase 7 (17 décembre 2026)
- **Revue de sécurité indépendante** : aucun constat critique ni élevé ; 2 faibles corrigés (croisements, périmètre superviseur) ; verrouillage de comptes : corrigé par la migration 017 (blocage par couple e-mail + adresse, plafond global de 50 échecs par e-mail), appliquée le 20/12/2026 en formation puis en production (sauvegardes sengp-survey-formation-pre-017-20261220 et sengp-survey-pre-017-20261220, isolation validée, image 11edc23316c8) (voir conformite-et-exploitation.md §10).
- **Test de charge réel** (formation, 200 comptes) : 0 erreur en régime continu, rafale synchronisée limitée par la concurrence d'instance ; défauts trouvés : pare-feu 8 Ko, import lent (limite 100 lignes), métriques App Runner sans ServiceID (corrigées).
- **PostgreSQL 18.7** : formation puis production (instantané `sengp-survey-pre-pg18-20261217`), suite complète 458 tests réussis sur PostgreSQL 18. **SDK AWS v3** pour le registre DynamoDB.
