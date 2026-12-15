# Registre externe des effacements — DynamoDB `sengp-survey-erasure-ledger` (conçu, NON créé)

Création, permissions IAM et chiffrement : **autorisation AWS distincte**. Rien n'est simulé en production.

## Schéma de la table

Table dédiée avec `request_hmac` (S, clé de partition, 64 caractères hexadécimaux). Aucun attribut personnel, nom, contact, réponse, référence en clair ni identifiant d'entretien/répondant n'est enregistré.

| Attribut | Type | Rôle |
|---|---|---|
| `request_hmac` | S | HMAC-SHA-256 de la référence ; clé de partition et détection des doublons |
| `key_version` | N | version de la clé d'effacement utilisée |
| `operation_id` | S | UUID canonique partagé avec `survey.erasure_log.operation_id` |
| `status` | S | `pending` puis `applied` |
| `outcome` | S | `pending`, `erased` ou `not_found` |
| `rows_removed` | N | nombre de lignes supprimées, initialisé à 0 puis confirmé par RDS |
| `erased_at` | S | date de préparation (ISO 8601) |
| `applied_at` | S | date de confirmation après commit RDS |
| `schema_version` | N | `2` |

## Protocole transactionnel

DynamoDB et RDS ne partagent pas de transaction distribuée. Le protocole est donc une saga récupérable :

1. `PutItem` conditionnel (`attribute_not_exists(request_hmac)`) crée l'entrée `PENDING` **avant** toute suppression RDS. Une demande concurrente retrouve l'opération canonique par `GetItem` fortement cohérent.
2. La transaction RDS prend un verrou par HMAC, supprime les données, écrit `erasure_log` et `audit_log`, puis commit.
3. `UpdateItem` conditionnel (même `operation_id`, état absent/`pending`/`applied`) passe le registre à `APPLIED`, écrit le résultat, le nombre de lignes et `applied_at`.
4. Si l'étape 3 échoue après le commit RDS, le registre reste `PENDING`. `survey:replay-erasures` relit toutes les entrées avec `Scan` fortement cohérent, rebalaye RDS, répare les données réapparues après restauration, puis confirme `APPLIED`. Une répétition est idempotente.

Les demandes concurrentes pour un même HMAC sont sérialisées dans RDS. Le `operation_id` du registre doit toujours correspondre à celui de `survey.erasure_log` ; une divergence bloque le rejeu au lieu de créer une seconde opération.

## Propriétés à réaliser à la création

- Table dédiée, mode à la demande, **chiffrement** (clé gérée ou CMK approuvée), **PITR activé** et protection contre la suppression.
- Politique IAM du poste d'administration d'effacement : `dynamodb:PutItem`, `dynamodb:GetItem`, `dynamodb:UpdateItem` et `dynamodb:Scan` sur cette table **uniquement**. Restreindre les ressources et conditions au maximum ; aucun accès pour le rôle d'instance App Runner (le serveur HTTP n'écrit pas dans ce registre).
- `GetItem` doit utiliser `ConsistentRead=true` pour résoudre une création dont la réponse a été perdue. `Scan` utilise `ConsistentRead=true` et gère `LastEvaluatedKey` jusqu'à la dernière page.
- Export régulier chiffré vers un stockage distinct pour le rejeu, avec accès contrôlé et test périodique de restauration.

## État de validation

L'adaptateur de code et son client simulé n'établissent pas que la table existe, que l'IAM est correct, que le chiffrement/PITR est activé ou que les écritures réelles fonctionnent. Ces contrôles exigent un environnement AWS de test et une autorisation distincte avant toute mise en production.
