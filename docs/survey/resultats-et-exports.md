# Résultats, tableaux de bord et exports (phase 4)

Ce document décrit **ce que l'on peut lire des entretiens collectés**, **qui peut le lire**, et **comment la confidentialité des répondants est protégée**.

## 1. Qui voit quoi

| Rôle | Résultats par question, croisements, vue d'ensemble | Export CSV |
|---|---|---|
| Administrateur | toutes les campagnes, tous les enquêteurs | oui |
| Superviseur | uniquement les enquêteurs rattachés à lui, et seulement les campagnes où l'un d'eux est (ou a été) affecté | non |
| Enquêteur | non | non |

Les écrans : **Statistiques** et **Exports** du menu administrateur (page `resultats.html`), « Résultats de mon équipe » sur la page Supervision, et le tableau de bord administrateur (indicateurs réels à la place des anciens « Données indisponibles »).

## 2. Quels entretiens sont comptés

Trois bases de calcul, au choix sur l'écran :

- **Retenus** (défaut) : entretiens soumis, avec questionnaire, non supprimés, **non rejetés** par un humain au contrôle qualité.
- **Validés seulement** : dernière décision humaine = « valide ».
- **Tous** : tous les entretiens soumis, rejetés compris (dans l'export, la colonne `review_status` les distingue).

Les « populations » affichées en tête (soumis, retenus, validés, rejetés, à contrôler) sont des **décomptes opérationnels** : mêmes nombres que l'avancement des campagnes, sans seuil.

Un entretien n'est jamais compté deux fois par personne distincte : le système ne sait pas si deux entretiens concernent la même personne (voir « Limites »).

## 3. Protection des répondants

1. **Rôle SQL de lecture seule `survey_reporting`** (NOLOGIN). L'application l'endosse (`SET LOCAL ROLE`) pour **toutes** les requêtes de résultats, dans une transaction en lecture seule. Ce rôle n'a **aucun** accès à : identité des répondants, contacts, journal d'audit, journal d'effacement, clés d'idempotence, limiteur. Sur `accounts` il ne lit que `id, full_name, role, status, supervisor_id, zone` (pas d'e-mail, téléphone, mot de passe) ; sur `responses` il ne lit ni `client_uuid`, ni les empreintes d'effacement ou de soumission. Même une erreur de programmation dans une requête de résultats ne peut donc pas atteindre l'identité (testé : chaque lecture interdite échoue en `42501`).
2. **Seuil de confidentialité : 5.** Toute case dont l'effectif est de 1 à 4 est **masquée** (jamais affichée) ; un zéro est exact et reste affiché. Pour une question à choix unique dont le total est affiché, une seule case masquée se déduirait du total : la plus petite autre case non nulle est alors masquée aussi (**suppression complémentaire**). Moins de 5 répondants à une question : tout est masqué, y compris le nombre de répondants.
3. **Croisements** : cases < 5 masquées ; total de ligne affiché seulement si aucune case de la ligne n'est masquée ; pas de total de colonne ; si moins de 5 personnes ont répondu aux deux questions, tout est masqué.
4. **Textes libres** (« Autre, précisez ») : jamais lus ni exposés (ni dans les résultats, ni dans l'export).
5. Aucun nom, contact ni référence d'effacement dans aucune réponse de ces API (testé).

## 4. Export CSV pseudonymisé (administrateur)

- Deux fichiers : **données** et **dictionnaire** (question, section, libellé, type, sensible, valeur et libellé de chaque option).
- Séparateur au choix : `;` (défaut, Excel en français) ou `,` (R, Python). Encodage UTF-8 avec marque d'ordre des octets.
- Colonnes des données (schéma figé, vérifié par test) : `response_id, campaign_id, investigator_id, zone, submitted_date, duration_seconds, language, questionnaire_version, review_status, auto_flags`, puis une colonne par question (`q1`…) contenant les **codes** choisis (plusieurs choix séparés par `|`).
- **Pas** de nom, contact, référence d'effacement, texte libre ni identifiant d'appareil. L'identifiant d'enquêteur est un identifiant interne (pas son nom).
- Protection contre l'injection de formule : toute cellule commençant par `=`, `+`, `-`, `@`, tabulation ou retour chariot est préfixée par une apostrophe.
- Limite : 50 000 entretiens par export.
- **Audit avant livraison** : chaque export écrit une ligne `campaign.exported` (qui, quelle campagne, quel fichier, quelle base, nombre de lignes, **empreinte SHA-256**, date, statut de la campagne). Sans ligne d'audit écrite, rien n'est livré (testé). L'empreinte (hors marque d'ordre des octets) est aussi affichée à l'écran et renvoyée dans l'en-tête `X-Export-Sha256`.
- Un export d'une campagne **terminée** est daté et hashé : il est reproductible tant qu'aucune décision de contrôle qualité n'est ajoutée ; l'empreinte permet de prouver qu'un fichier correspond à un export enregistré.

## 5. Interface

- **Vue d'ensemble** : populations, évolution par jour, une répartition par question (barres + effectifs + pourcentages ; « masqué » quand nécessaire).
- **Croiser deux questions** : tout couple de questions du questionnaire (âge × intérêt, destination × fréquence…).
- **Filtre de zone** (administrateur) : seuls les enquêteurs affectés à la zone.
- Aucun style en ligne ni HTML injecté (politique de sécurité du contenu stricte) ; barres par éléments `meter`, évolution en SVG.

## 6. API

| Route | Rôles | Rôle |
|---|---|---|
| `GET /reporting/overview` | administrateur, superviseur | campagnes, populations, évolution sur 30 jours |
| `GET /campaigns/:id/results?basis=&zone_id=` | idem | répartitions par question |
| `GET /campaigns/:id/crosstab?row=&col=&basis=&zone_id=` | idem | croisement |
| `GET /campaigns/:id/export?file=data\|codebook&basis=&sep=` | administrateur | CSV audité |

## 7. Exploitation

Avant de migrer une base existante : `npm run survey:ensure-reporting-role` (compte maître ; idempotent ; ne touche à aucun mot de passe) crée le rôle `survey_reporting` et le rend endossable par `survey_app` **sans héritage**. Les droits sont ensuite appliqués par la migration habituelle (`survey:migrate`, qui réapplique la matrice de privilèges à chaque exécution). `survey:check-isolation` vérifie que le rôle ne lit ni l'identité, ni les contacts, ni le journal, ni les e-mails, et n'écrit rien. **Aucune nouvelle table ni colonne** : retour arrière = image précédente (les droits supplémentaires n'ont pas d'effet sur l'ancienne version).

## 8. Limites connues

- Le nombre d'entretiens n'est pas un nombre de personnes distinctes.
- Les durées reposent sur l'horloge de l'appareil de l'enquêteur.
- Le seuil de 5 protège contre la lecture directe de petites cases ; il ne remplace pas une analyse de risque de ré-identification pour une publication externe (croisements multiples de variables sensibles sur de petits groupes).
- L'export n'est pas « figé » techniquement : une décision de contrôle qualité ajoutée après coup change le contenu d'un export suivant (d'où la date et l'empreinte par export).
- Pas encore de graphiques avancés (cartes, séries par zone) ni d'export programmé (phase 8).
