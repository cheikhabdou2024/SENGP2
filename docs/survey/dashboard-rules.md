# Tableau de bord administrateur : règles de calcul

Code : `survey/src/js/dashboard.js` (tests : `survey/tests/dashboard.test.js`). Sources : `GET /accounts` et `GET /responses` uniquement.

## Entretiens soumis (ex-« Répondants », puis « Entretiens finalisés »)
- Compte les **entretiens**, pas des personnes distinctes. Une même personne interrogée deux fois compte deux fois. Aucune déduplication n'existe : le prénom, le nom et le contact sont stockés à part et l'API ne les renvoie jamais.
- Un entretien est soumis si son statut est `submitted`, `valid` ou `flagged` **et** s'il porte une version de questionnaire. Exclus : `draft` (consentement seul) et `rejected`.
- Daté par `submitted_at` (à défaut `created_at`).
- Les graphiques d'âge et d'intérêt, qui concerneront des personnes, restent « Données indisponibles ».

## Enquêteurs actifs
Deux nombres distincts, affichés ensemble :
1. **Comptes activés / total** (grand chiffre) : comptes de rôle `investigator` au statut `active`, sur tous les comptes de rôle `investigator` (actifs, suspendus, désactivés). Les superviseurs et administrateurs ne sont pas comptés.
2. **Ayant réalisé des entretiens** (ligne dessous) : parmi les comptes **activés**, ceux qui ont au moins un entretien soumis sur la période. Un compte suspendu n'est jamais compté, même s'il a des entretiens. Si les entretiens ne se chargent pas, la ligne affiche « Entretiens indisponibles » (jamais 0).
Le terme « opérationnels » et son pourcentage ont été supprimés : ils laissaient croire que le premier nombre mesurait l'activité.

## Périodes
- Fuseau : **Africa/Dakar** (UTC+0, sans changement d'heure), appliqué quel que soit le fuseau de l'appareil (calcul par `Intl`, testé avec Paris, Auckland, Los Angeles et UTC).
- « N derniers jours » = N **jours calendaires entiers**, aujourd'hui inclus : du jour J-N+1 à 00:00:00 au jour J à 23:59:59.999. Bornes incluses.
- Période précédente = les N jours calendaires qui précèdent immédiatement (sans trou ni chevauchement).
- Variation = `(courant - précédent) / précédent`, arrondie à l'entier, **seulement si la précédente compte au moins un entretien** ; sinon une mention (« Aucun entretien la période précédente »). Jamais de pourcentage inventé. Pas de variation pour « Toutes les dates ».
- Une date illisible n'entre dans aucune période.
- La fenêtre affichée sous le sélecteur est écrite en toutes lettres (« Du 24/06/2026 au 30/06/2026 (heure de Dakar) »).

## Limites connues
- Lecture de 100 entretiens par page, 20 pages au plus (2 000) : au-delà, le total est affiché avec « + » et les calculs de période portent sur les 2 000 plus récents. Une API d'agrégats serait la bonne solution (phase 5), non créée ici.
- Il n'existe pas d'objectif de campagne : aucune progression en pourcentage.

## Sécurité des points d'accès
`GET /accounts` : 403 pour un enquêteur ; superviseur = son équipe ; administrateur = tous. `GET /responses` : enquêteur = ses entretiens ; superviseur = son équipe ; administrateur = tous ; pagination bornée (limite 1 à 100). Champs renvoyés figés par test, sans secret, identité, contact ni réponses. Tests : `backend/tests/integration/survey-dashboard-api.test.ts`.

## Mise à jour : libellé et données partielles
- **« Entretiens soumis »** remplace « Entretiens finalisés » : le compteur inclut les statuts envoyé (`submitted`), validé (`valid`) et à vérifier (`flagged`). Brouillons et rejetés restent exclus.
- **Limite de lecture** : 20 pages de 100 entretiens (2 000 les plus récents). Dès que la 20e page est pleine, les données sont déclarées **partielles** (y compris pour 2 000 exactement, car on ne peut pas savoir s'il en reste).
- **Ce qui change quand les données sont partielles** :
  - un bandeau orange l'annonce, avec la date du plus ancien entretien lu, et précise que les indicateurs sont des **minimums** qui ne couvrent pas nécessairement toute la période ;
  - **aucune variation** par rapport à la période précédente n'est affichée (« Données partielles : variation non calculée ») ;
  - entretiens soumis et progression : « ≥ 2 000 » ;
  - enquêteurs : « Au moins N ont réalisé un entretien sur la période (données partielles) » ;
  - équipes : colonne Entretiens en « ≥ N ».
- Les comptes (enquêteurs activés / total) ne dépendent pas des entretiens et restent exacts.
- Aucune API d'agrégation n'est créée : elle relève de la phase 5.
