# Questionnaire v1 : schéma, interprétations et fonctionnement (phase 2)

Source de vérité : `Enquete_SEN_GP_Strategie_GP.pdf`, section 3 « Questionnaire proposé aux voyageurs ». Les 14 questions, leur ordre, les trois sections et tous les choix de réponse sont repris du PDF sans ajout. Un test (`backend/tests/surveyEngine.test.ts`) fige les libellés pour qu'une modification accidentelle soit détectée.

## Où vit le schéma

| Élément | Emplacement |
|---|---|
| Définition versionnée | `backend/src/survey/questionnaire/v1.json` (copiée en base dans `survey.questionnaires.definition`) |
| Moteur serveur (affichage conditionnel et validation) | `backend/src/survey/questionnaire/engine.ts` |
| Moteur de l'application de l'enquêteur | `survey/src/js/engine.js` (jumeau) |
| Cas de test partagés par les deux moteurs | `backend/tests/fixtures/survey-conformance.json` (27 cas) |
| Publication de la version | `npm run survey:seed-questionnaire` (idempotent) |
| Lecture par l'application | `GET /api/v1/survey/questionnaires/active` |

L'application de l'enquêteur n'a **aucune question écrite en dur** : elle affiche ce que le serveur renvoie (un test vérifie qu'aucun libellé du PDF n'apparaît dans ses fichiers).

## Versions

- Une version publiée est **immuable** : un déclencheur PostgreSQL refuse de modifier son contenu, et la commande de publication échoue si le fichier diffère de la base. Pour changer une question, on publie la version 2.
- Chaque réponse enregistre `questionnaire_id` et `questionnaire_version` (la version exacte utilisée pendant l'entretien), la version du texte de consentement et l'heure du consentement.

## Forme du schéma

```
schema_version, key, version, campaign_name, title, source, interpretation_notes[]
consent        { version, title, intro, text[], confirm_label }
respondent_fields[]   prénom, nom (champs distincts, hors des 14 questions)
sections[]     { id: A|B|C, title, questions[] }
question       { id, number, type: single|multiple, label, required, sensitive,
                 options[ { value, label, text?: { label, required, max } } ],
                 visible_if?: { question, equals },
                 contact_field?: { id, label, hint, visible_if, required, max } }
```

Forme d'une réponse enregistrée (`survey.answers.value`) : `{ "selected": ["autre"], "text": { "autre": "Mexique" } }`.

## Interprétations (le PDF ne tranche pas)

Tout ce qui suit se règle dans `v1.json`, question par question, et se publie en version 2 si la revue le demande.

1. **Choix unique ou multiple.** Le PDF ne le précise pas. Décision d'après le libellé :
   - **Multiple** : Q7 (« quel type de colis avez-vous déjà transporté »), Q8 (« comment avez-vous été mis en relation » : plusieurs expériences possibles), Q12 (« vos principales préoccupations », pluriel).
   - **Unique** : toutes les autres, y compris Q11 (« ce qui vous rassurerait **le plus** »).
   - Champ : `type` (`single` ou `multiple`).
2. **Questions obligatoires ou facultatives.** Le PDF dit seulement que « les questions sensibles doivent rester facultatives ». Décision :
   - **Facultatives (sensibles)** : Q1 âge, Q2 résidence, Q10 montant attendu, Q13 vérification d'identité. Le bouton propose « Passer ».
   - **Facultatif aussi** : le contact de Q14.
   - **Obligatoires** quand elles sont affichées : Q3, Q4, Q5, Q6, Q7, Q8, Q9, Q11, Q12 et le oui/non de Q14.
   - Champs : `required`, `sensitive`.
3. **Précision « Autre ».** Obligatoire pour Q2 (« préciser » est explicite dans le PDF). Offerte mais facultative pour Q3, Q7, Q10, Q12 (« Autre : ____ »). Q8 propose « Autre » **sans** zone de précision, comme dans le PDF.
4. **Tranches d'âge et montants** : libellés du PDF (« 18–24 », « 5 000–10 000 FCFA », etc.).

## Conditions d'affichage

- Q6, Q7, Q8 : affichées seulement si Q5 = Oui (`visible_if`). Si Q5 repasse à Non, leurs réponses sont retirées de l'envoi.
- Contact : affiché seulement si Q14 = Oui, facultatif, enregistré à part (`survey.respondent_contacts`).
- Le serveur **refuse** une réponse à une question non applicable (un client défaillant ou altéré est détecté) ; l'application les retire avant l'envoi.

## Consentement et données du répondant

- Étape de consentement obligatoire avant le questionnaire ; le texte (`consent-v1`) est lu à voix haute par l'enquêteur. **Texte de travail, à faire valider par un juriste.**
- Prénom et nom : table `survey.respondent_identity`. Contact : `survey.respondent_contacts`. Réponses : `survey.answers`. Les trois sont séparées ; aucune ne contient les données des autres (test).
- L'API ne renvoie **jamais** le prénom, le nom ni le contact (aucun droit de lecture n'existe encore pour eux ; il sera défini avec les exports).
- Pas de GPS : aucune position n'est demandée, et la politique du navigateur la désactive.
- L'enquêteur est celui du jeton ; aucun champ du corps ne peut le remplacer (test).

## Validation

Côté application (messages en français, bloquants à chaque « Suivant ») et côté serveur (400 avec la liste des champs en erreur, enregistrement tout ou rien en une transaction).

| Contrôle | Code |
|---|---|
| question obligatoire vide | `required` |
| option inconnue, doublon, plusieurs choix pour un choix unique | `invalid_option`, `duplicate`, `too_many` |
| question non applicable renseignée | `not_applicable` |
| précision sur une option sans zone, ou non cochée | `text_not_allowed`, `text_without_selection` |
| texte trop long (120 ou 80 caractères) ou caractères de contrôle | `too_long`, `invalid_characters` |
| prénom ou nom manquant | `required` sur `respondent.*` |
