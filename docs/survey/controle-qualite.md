# Contrôle qualité des entretiens (phase 3)

**Écrit pour :** les superviseurs, l'administrateur et l'équipe technique.
**Mis à jour :** 16 décembre 2026.

## Principe
Les réponses d'un entretien ne sont **jamais modifiées**. Le contrôle ajoute des **revues** dans un historique en **ajout seul** (aucune modification possible, même en SQL). Le statut d'un entretien est sa **dernière décision humaine**, à défaut un signalement automatique, à défaut « à contrôler ». Un entretien **rejeté** cesse d'être compté (avancement, objectifs, totaux de l'enquêteur) mais reste conservé ; la validation le rétablit. L'effacement d'une personne reste la procédure dédiée : ses revues disparaissent avec elle.

## Signalements automatiques (à chaque entretien enregistré)
Ils ne bloquent rien : l'entretien est enregistré, puis signalé pour examen.

| Code | Libellé affiché | Règle |
|---|---|---|
| `too_fast` | Entretien très court | durée (début → envoi) inférieure à **60 s** (réglable : `SURVEY_MIN_INTERVIEW_SECONDS`). L'heure de début vient de l'appareil : indicatif |
| `straight_lining` | Mêmes positions de réponse partout | au moins 6 questions à choix unique, toutes à la **même position** d'option |
| `many_skips` | Toutes les facultatives passées | au moins 3 questions facultatives affichées, aucune répondue |
| `probable_duplicate` | Doublon probable | même prénom et même nom (casse et accents ignorés) dans la même campagne sur 24 h |
| `odd_hours` | Envoyé la nuit | envoi entre 22 h et 5 h (heure de Dakar = UTC) ; désactivable : `SURVEY_ODD_HOURS_CHECK=off` |

Un signalement est un **indice**, pas un verdict : un entretien nocturne ou rapide peut être parfaitement légitime.

## Qui voit quoi
| Rôle | Périmètre |
|---|---|
| Superviseur | uniquement les entretiens des **enquêteurs rattachés à lui** ; il peut valider, signaler ou rejeter |
| Administrateur | tous les entretiens |
| Enquêteur | aucun accès au contrôle ; il voit seulement « Non retenu » sur un entretien rejeté |

Aucun nom, prénom ni contact de répondant n'apparaît dans les écrans de contrôle ni dans l'API de revue : le superviseur voit l'enquêteur, la campagne, la durée, les signalements et les **réponses aux questions** (libellés).

## Décisions
- **Valider** (motif implicite « contrôlé »).
- **Signaler** ou **Rejeter**, avec un motif d'une liste fermée : réponses incohérentes, entretien suspecté d'être inventé, doublon confirmé, doute sur le consentement, autre. Pas de texte libre (aucune donnée personnelle par accident).
- Toute décision est **auditée** (qui, quelle décision, quel motif) sans donnée de répondant. La dernière décision humaine l'emporte ; l'historique garde tout.

## Écran « Contrôle qualité » (`controle.html`)
- **Par enquêteur** : entretiens, retenus, à contrôler, signalés automatiquement, rejetés, durée moyenne, dernière activité.
- **File** : « À contrôler » (signalés en premier, puis du plus ancien au plus récent), « Déjà contrôlés », « Tous » ; filtre « signalés seulement ».
- **Détail** : réponses, signalements, historique, boutons Valider / Signaler / Rejeter.

## Conseils d'usage
1. Chaque matin : ouvrir « À contrôler », traiter d'abord les signalés.
2. Un enquêteur qui cumule les signalements : en parler **avant** de rejeter (formation, accompagnement).
3. Rejeter = l'entretien ne compte plus ; garder « Signaler » pour les cas à surveiller sans les écarter.
4. Les indicateurs par enquêteur servent à repérer un problème, pas à sanctionner sur un seul chiffre (durée moyenne et signalements dépendent aussi de la zone et du public).

## Limites
- Les signalements reposent sur des règles simples ; ils ne détectent pas une fraude habile.
- La durée dépend de l'horloge de l'appareil de l'enquêteur.
- Le doublon probable compare le nom (sans accent ni casse) : deux homonymes réels seront signalés, et deux saisies orthographiées différemment ne le seront pas.
- Pas encore de contrôle par échantillonnage ni de rappel automatique des entretiens non contrôlés depuis N jours (notifications : phase 5).
