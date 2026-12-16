# Éditeur de questionnaires (phase 6)

Objectif : lancer une **autre enquête** (ou corriger une enquête) **sans toucher au code ni lancer de commande d'exploitation**.

## 1. Cycle de vie d'une version

```
 créer ──► BROUILLON ──publier──► PUBLIÉ (immuable) ──retirer──► RETIRÉ (immuable)
              │  ▲                    │
              │  └─ enregistrer       └─ « nouvelle version » = copie en brouillon (version + 1)
```

- **Brouillon** : modifiable, peut être incomplet (le serveur renvoie la liste des problèmes à chaque enregistrement).
- **Publié** : **ne change plus jamais** (contenu, version, famille, validation du consentement) — garanti aussi par la base (déclencheurs), même pour un accès SQL direct du rôle applicatif. Pour corriger : « Créer une nouvelle version ».
- **Retiré** : n'est plus proposé aux nouvelles campagnes ; les campagnes qui l'utilisent déjà et leurs entretiens continuent normalement. Un retiré ne redevient jamais publié.
- Un **seul brouillon** à la fois par enquête (évite deux versions concurrentes).
- Une **enquête** = une « famille » (nom technique dérivé du titre) ; chaque version publiée en est une révision numérotée (V1, V2…). La V1 existante est rattachée automatiquement à sa famille.

## 2. Ce que l'on peut définir

- **Titre**, **langue de l'entretien** (français, wolof, anglais, portugais, arabe) : la langue est enregistrée avec chaque entretien (`language`) et reprise dans les résultats et l'export. Une enquête dans une autre langue est un questionnaire distinct (aucune traduction automatique).
- **Sections** (≤ 20) et **questions** (≤ 60 au total) : **choix unique** ou **choix multiple** (≤ 15 réponses, ≥ 2), obligatoire ou facultative, **sensible** (protégée dans les résultats), « **Autre, précisez** » facultatif sur une réponse.
- **Logique conditionnelle** : une question peut dépendre d'une réponse d'une question **précédente** (jamais d'une suivante). Les conditions devenues invalides (question déplacée, réponse supprimée) sont retirées par l'éditeur ; le serveur les refuse de toute façon.
- **Consentement** : identifiant de version, titre, consigne à l'enquêteur, paragraphes, libellé de confirmation. Les champs prénom/nom du répondant sont fixes.
- **Aperçu** avant publication.
- Types **texte court / nombre** : non proposés dans cette phase (le moteur d'entretien, l'export et les résultats reposent sur des réponses fermées, ce qui protège les répondants : pas de texte libre non maîtrisé).

## 3. Consentement versionné et validation juridique

- **Un identifiant de version = un seul texte.** Réutiliser l'identifiant d'un autre questionnaire avec un texte différent **bloque la publication** (« changez l'identifiant »). Un nouveau questionnaire reçoit un identifiant propre (`consent-<enquête>-1`).
- **Publier exige une case** « J'atteste que le texte de consentement a été validé juridiquement » **et** une confirmation. Sont enregistrés dans le questionnaire : **qui** et **quand** ; une ligne d'audit `questionnaire.published` (famille, version, version du consentement). Sans cette validation enregistrée, la base refuse la publication.
- Chaque entretien conserve la version de consentement lue (`consent_text_version`) et la version exacte du questionnaire.

## 4. Utiliser une version publiée

1. Créer une **campagne** : la liste « questionnaire » propose les versions **publiées** (les retirées n'y figurent plus).
2. Affecter des enquêteurs, **activer** (confirmation du consentement, comme avant).
3. Plusieurs campagnes **en parallèle avec des questionnaires différents** : chaque enquêteur reçoit celui de **sa** campagne ; une réponse n'est acceptée que contre le questionnaire de sa campagne (testé : aucune interférence).

## 5. Sécurité

- Réservé à l'**administrateur** (6 routes), validation de schéma **côté serveur** (l'écran n'est qu'un confort), taille limitée (200 Ko), identifiants contrôlés (aucune injection dans les noms de réponses).
- Le rôle applicatif ne peut **qu'**: créer un brouillon, l'enregistrer, le publier (avec validation enregistrée), le retirer. Il ne peut ni supprimer, ni modifier un publié, ni ressusciter un retiré (déclencheur migration 015 + droits `SELECT, INSERT, UPDATE` seulement).
- Toute action est journalisée (`questionnaire.created`, `saved`, `published`, `retired`).

## 6. Exploitation

- Migration **015** (additive : colonnes `family_key`, `created_by`, `updated_at`, `consent_validated_*`, `campaign_id` devenu facultatif pour les questionnaires créés dans l'éditeur). Instantané RDS avant production. **Retour arrière** : image précédente (les colonnes ajoutées sont ignorées).
- La publication de la V1 par commande (`survey:seed-questionnaire`) reste possible et renseigne la famille.
- L'envoi des **réponses** reste conditionné par la clé d'effacement et le registre (collecte ouverte), indépendamment de l'éditeur.

## 7. Limites connues

- Pas de types « texte court » ni « nombre » (voir ci-dessus).
- Pas de bibliothèque de modèles de questions (copier une version existante en tient lieu).
- Pas de traduction assistée : une enquête multilingue = plusieurs questionnaires.
- Pas de suppression de brouillon (un brouillon inutile reste, sans effet).
