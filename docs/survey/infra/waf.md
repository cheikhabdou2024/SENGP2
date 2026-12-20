# AWS WAF — SEN GP Survey (préparé, NON créé : portes G5 et G7)

Une **seule** Web ACL (portée REGIONAL, us-east-1) est associée **directement** au service App Runner Survey ; un service ne peut être associé qu'à une Web ACL. Ses règles évoluent d'une étape à l'autre. Le service reste public en entrée (une règle WAF fondée sur l'adresse source ne fonctionne pas sur un service App Runner privé).

Journaux WAF : **métriques seulement** (CloudWatch). Aucun journal détaillé de requêtes (il pourrait contenir des en-têtes d'authentification ou des données de connexion) sans politique de masquage et accès distincts.

## G5 — diagnostics (image A) puis contrôle de l'API (image B), accès opérateur uniquement
- Action par défaut : **BLOCK**.
- Règle `allow-operators` (priorité 0) : adresses du jeu d'adresses `sengp-survey-operators` (IPv4/IPv6 des opérateurs, /32 ou /128) → ALLOW.
- Aucune route métier n'est servie par l'image A ; l'image B ne reçoit que du trafic opérateur.

## G6 — contrôle du frontend
Identique à G5 (accès opérateur uniquement). Le frontend de prévisualisation est servi par Vercel ; ses appels vers l'API sont refusés par CORS (origine unique `https://campagne.sengp.co`).

## G7 — politique publique (avant l'attachement du domaine)
La règle `allow-operators` est **retirée**. Action par défaut : ALLOW. Règles, **testées d'abord en mode Count** (relever les faux positifs sur le trafic de test) puis passées en Block :

| Priorité | Règle | Action |
|---|---|---|
| 10 | `AWSManagedRulesAmazonIpReputationList` | Block |
| 20 | `AWSManagedRulesKnownBadInputsRuleSet` | Block |
| 30 | `AWSManagedRulesCommonRuleSet` — **vérifier** que `SizeRestrictions_BODY` (8 Ko ; **le nom exact est avec un « s »**, la consigne « Count » écrite sans « s » ne faisait rien : constaté le 17/12/2026, corrigée sur la politique en attente d'accord) ne bloque pas un entretien réel ; sinon passer cette règle seule en Count, la taille étant déjà limitée à 100 Ko par le service | Block |
| 40 | `rate-login` : règle basée sur le taux, **200 requêtes / 5 min / IP**, restreinte à l'URI se terminant par `/api/v1/survey/auth/login` | Block |
| 50 | `rate-general` : **20 000 requêtes / 5 min / IP** | Block |

Ces règles sont des protections **volumétriques secondaires**. Le limiteur SQL du service reste l'autorité pour les limites exactes (5 échecs par couple compte + adresse et 50 par compte au total, 150/300 par adresse, 600 lectures / 120 écritures par compte, fenêtre de 15 minutes).

La liste blanche des opérateurs ne doit **pas** subsister dans la politique publique.

## Contrôle de santé
App Runner utilise le contrôle **TCP** par défaut (port d'écoute) : il ne dépend pas d'une route HTTP que le WAF pourrait filtrer. Après l'association de la Web ACL, **vérifier** que le service reste « Running » et que le contrôle ne passe pas en échec.
