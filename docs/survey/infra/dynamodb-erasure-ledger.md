# Registre externe des effacements — DynamoDB `sengp-survey-erasure-ledger` (conçu, NON créé)

Création, permissions IAM et chiffrement : **autorisation AWS distincte** (porte dédiée avant G9). Rien n'est simulé en production.

## Contenu : aucune donnée personnelle
| Attribut | Type | Rôle |
|---|---|---|
| `request_hmac` | S (64 hex) — **clé de partition** | HMAC-SHA-256 de la référence ; clé de détection des doublons |
| `key_version` | N | version de la clé d'effacement utilisée |
| `operation_id` | S (UUID) | identifiant de l'opération (même valeur que `survey.erasure_log.operation_id`) |
| `outcome` | S | `erased` ou `not_found` |
| `erased_at` | S (ISO 8601) | date de l'opération |
| `schema_version` | N | 1 |

Jamais de nom, contact, réponse, référence en clair, identifiant d'entretien ou de répondant.

## Écriture et doublons
`PutItem` avec `ConditionExpression: attribute_not_exists(request_hmac)` : une seconde demande identique échoue la condition (doublon détecté, aucune écriture). Le code de référence (`erasureLedger.ts`) fournit la validation stricte des champs, la correspondance d'élément et la condition.

## Propriétés à réaliser à la création
- Table dédiée, mode à la demande, **chiffrement** par clé gérée, **récupération à un instant donné (PITR) activée**, protection contre la suppression.
- Rôle IAM **d'administration d'effacement** (poste d'opérateur, hors service HTTP) : `dynamodb:PutItem` (avec la condition ci-dessus), `dynamodb:GetItem`, `dynamodb:Scan` sur cette table **uniquement** ; aucun accès pour le rôle d'instance App Runner (le service n'écrit pas dans le registre).
- Export régulier (JSON Lines) vers un stockage chiffré distinct pour le rejeu `npm run survey:replay-erasures`.

## Rejeu
Après restauration RDS et **avant** de rouvrir les accès : lire toutes les entrées (HMAC + `key_version`), supprimer toute donnée correspondante, sans doublon. Idempotent.
