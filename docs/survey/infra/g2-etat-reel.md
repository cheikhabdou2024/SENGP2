# Porte G2 — état réel (exécutée le 15 décembre 2026)

Ressources créées (région us-east-1, étiquette `Project=sengp-survey`) ; aucune ressource de SEN GP n'a été modifiée.

| Ressource | Détail |
|---|---|
| Sous-réseaux privés `sengp-survey-a` / `-b` | 172.31.210.0/24 (1a) et 172.31.211.0/24 (1b), table de routage `sengp-survey-isolated` sans route Internet |
| Groupes de sécurité | `sengp-survey-rds`, `sengp-survey-apprunner` (voir `security-groups.md`) |
| RDS `sengp-survey-db` | PostgreSQL 16.16, db.t4g.micro, 20 Go gp3, **chiffrée au repos**, privée, mono-AZ, sauvegardes 7 jours, protection contre la suppression, TLS imposé (`rds.force_ssl`), base `sengp_survey`, compte maître `survey_master` dont le mot de passe est géré par AWS (secret créé et renouvelé par RDS) |
| Groupe de sous-réseaux RDS | `sengp-survey-db-subnet` |
| Connecteur VPC | `sengp-survey-vpc-connector` (sous-réseaux et groupe dédiés) |
| ECR | `sengp-survey` (tags immuables, analyse à l'envoi) — **vide** |
| IAM | `sengp-survey-apprunner-access` (lecture du seul dépôt ECR), `sengp-survey-apprunner-instance` (lecture de 2 secrets), `sengp-survey-codebuild` (archive `survey/*`, envoi vers `sengp-survey`, journaux de son projet) |
| Secrets | `sengp/survey/prod/SURVEY_JWT_SECRET`, `sengp/survey/prod/SURVEY_DATABASE_URL` (rôle `survey_app`, `sslmode=verify-full`) — le rôle SQL `survey_app` n'existe pas encore : il est créé à G4a avec le mot de passe de ce secret |
| WAF `sengp-survey-waf` (REGIONAL) | action par défaut **Block**, règle `allow-operators` (priorité 0, action **Allow**) sur le jeu d'IP `sengp-survey-operators` ; métriques seulement ; **non associée** (le service n'existe pas) |
| CodeBuild `sengp-survey-build` | source S3 `survey/survey-src.zip`, `standard:7.0`, mode privilégié, délai 30 min, jamais lancé |

**Non créés (reportés)** : service App Runner (exige l'image : G1b, puis G3/G4 pour la base, puis G5) ; table DynamoDB `sengp-survey-erasure-ledger`, secret et accès de la clé d'effacement (G9) ; clé KMS personnalisée (non justifiée).

## Limite connue du jeu d'IP des opérateurs
Il ne contient qu'**une adresse IPv4 en /32** (celle de la machine de travail au moment de G2) et aucune IPv6. La mesure du nombre de sauts de proxy (G5) exige **deux réseaux d'opérateurs distincts** (un appel d'un réseau, un appel falsifié de l'autre) : avant G5, ajouter au jeu d'IP l'adresse publique du second réseau (modification WAF soumise à autorisation distincte). Si un opérateur accède par IPv6, ajouter son adresse /128 (le jeu actuel est IPv4 seulement : un second jeu d'IP IPv6 serait à créer).
