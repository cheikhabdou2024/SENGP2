# Gestion des superviseurs (phase 3.6, interfaces 08 à 10)

Références visuelles validées : `docs/survey/Design/phase3/supervisors-list.png` (Gestion des superviseurs), `supervisor-create.png` (Nouveau superviseur) et `supervisor-profile.png` (Profil de superviseur). Les données des maquettes (noms, e-mails, zones, effectifs, totaux, bandeau « MAQUETTE ») ne figurent nulle part dans le code : tout vient de l'API.

L'organisation est celle de la phase 3.5 ([investigators.md](investigators.md)) : mêmes table et service de comptes, mêmes règles, routes dédiées restreintes au rôle `supervisor`. Aucun second système de comptes, aucune migration.

## Pages (réservées à `survey_admin`, garde `data-roles`)
| Page | Script | Rôle |
|---|---|---|
| `survey/src/superviseurs.html` | `js/superviseurs.js` | Liste, indicateurs, effectifs d'équipe, recherche, filtres, pagination, suspension / réactivation. |
| `survey/src/nouveau-superviseur.html` | `js/nouveau-superviseur.js` | Création. |
| `survey/src/profil-superviseur.html?id=<uuid>` | `js/profil-superviseur.js` | Fiche : informations, équipe rattachée (lecture seule), statut, mot de passe. |
| — | `js/supervisors.js` | Fonctions pures propres aux superviseurs (un seul champ de nom, effectifs, messages). Réutilise `js/investigators.js` pour les règles communes (statuts, pagination, mot de passe, paramètres de requête). |

Le menu « Superviseurs » (qui était « Bientôt ») est un lien actif sur toutes les pages d'administration. `supervision.html` (page d'équipe du **superviseur** lui-même, script `js/comptes.js`) est inchangée.

## API
Réutilisé sans changement : `POST /accounts/:id/reset-password`. Les routes génériques `/accounts` et celles des enquêteurs sont inchangées. Ajoutés, au-dessus de `accounts.service.ts` :

| Route | Droit | Comportement |
|---|---|---|
| `GET /supervisors?q&status&zone&limit&offset` | `accounts:read` | Superviseurs uniquement (`role = 'supervisor'`), recherche littérale sur nom et e-mail sans casse ni accents (`survey.fold_text`), filtres statut et zone, pagination (1 à 50). Chaque ligne porte `team { total, active, suspended, disabled }`. Renvoie aussi **`summary`** (tous les superviseurs) et **`zones`** (zones réellement utilisées **par des superviseurs**) : agrégats PostgreSQL, pas un décompte de la page. Jamais de `password_hash`. |
| `GET /supervisors/:id` | `accounts:read` | Fiche + `team { total, active, suspended, disabled, members[], truncated }`. `members` = 50 enquêteurs au plus, **nom, zone, statut seulement** (jamais d'e-mail, de réponse ni de donnée de collecte) ; `total` reste l'effectif réel. Un compte qui n'est pas un superviseur (administrateur, enquêteur) donne **404**. |
| `POST /supervisors` | `accounts:write` | Corps : `email`, `full_name`, `password`, `zone?`. Le **rôle est imposé à `supervisor` par le serveur** ; `role`, `status` et `supervisor_id` sont refusés (400). `supervisor_id` reste NULL. Mot de passe 10 caractères au moins et 72 octets au plus (bcrypt), e-mail unique sans casse (409, y compris face à un autre rôle), `must_change_password = TRUE`. |
| `PATCH /supervisors/:id` | `accounts:write` | `email`, `full_name`, `zone`. Refuse `role`, `status`, `phone`, `supervisor_id` et un corps sans champ modifiable (400). E-mail pris : 409. |
| `POST /supervisors/:id/status` | `accounts:write` | `{ status: 'active' \| 'suspended' }`. Règles identiques à celles des enquêteurs (fonction commune `switchStatus`) : jamais depuis `disabled` (409 `ACCOUNT_DISABLED`), même statut : 409 `ALREADY_IN_STATUS`. |

401 sans jeton, 403 pour superviseurs et enquêteurs. Requêtes SQL paramétrées.

## Rattachement et équipe
- Un enquêteur est rattaché à un superviseur actif par `supervisor_id` (écran des enquêteurs). Un superviseur n'a **jamais** de superviseur : le champ n'existe pas dans le formulaire, le serveur refuse `supervisor_id` et `updateAccount` force NULL pour tout compte qui n'est pas un enquêteur.
- **Effectifs** : comptés à partir des relations réelles `supervisor_id` (enquêteurs seulement), jamais codés en dur. La liste distingue le total et sa répartition (« dont 10 actifs, 2 suspendus ») ; la fiche affiche le total, la répartition et la liste (nom, zone, statut), vide avec un message explicite si l'équipe n'a pas d'enquêteur. Le nom mène à la fiche de l'enquêteur : la gestion individuelle (dont la réaffectation) reste dans la rubrique « Enquêteurs ». Aucun module d'affectation n'est créé.

## Suspension et réactivation : décision fondamentale
La suspension d'un superviseur :
- **met à jour une seule ligne** (`UPDATE … WHERE id = $1 AND role = 'supervisor' AND status = $from`), atomiquement ;
- incrémente `token_version` : ses sessions ouvertes sont coupées dès la requête suivante et sa connexion est refusée (403) ;
- **conserve les rattachements** de ses enquêteurs, **ne suspend aucun enquêteur** (leurs sessions restent valables), **ne réaffecte rien** et ne supprime aucune donnée de collecte.

La réactivation ne modifie pas non plus les rattachements. Un superviseur `disabled` n'est ni suspendu ni réactivé depuis ces écrans (aucun bouton, 409 côté serveur). La confirmation de la liste et de la fiche rappelle explicitement que l'équipe est conservée.

## Mot de passe
Contrat réellement implémenté (phase 3.5) : l'**administrateur saisit** le mot de passe provisoire dans la fiche ; le serveur vérifie la règle (10 caractères, 72 octets), enregistre le hash bcrypt, impose `must_change_password`, remet à zéro les échecs et le verrouillage, coupe les sessions et trace `account.password_reset` sans secret. **Aucun e-mail ni SMS n'est envoyé** (aucun service d'envoi n'existe) : l'interface le dit. Le champ est effacé après le traitement ; le mot de passe n'est ni affiché ni journalisé.

## Audit (`survey.audit_log`)
Convention existante, écrite après l'opération (comme pour les autres comptes ; elle n'est pas atomique avec la modification, et une panne du journal est seulement consignée) :
- création : `account.created`, `metadata { role: 'supervisor' }` ;
- modification : `account.updated`, `metadata { fields: [...] }` ;
- suspension / réactivation : `account.updated`, `metadata { fields: ['status'], from, to }` ;
- réinitialisation : `account.password_reset`.

## Permissions
`accounts:read` / `accounts:write` ne sont détenues que par `survey_admin` (`permissions.ts`). Contrôles faits côté serveur ; les pages ne font que rediriger les autres rôles vers leur accueil. Le rôle ciblé est revérifié à chaque opération (un identifiant d'enquêteur ou d'administrateur donne 404 sur les routes superviseurs, et inversement).

## Tests
- Backend (`backend/tests/integration/survey-supervisors.test.ts`, base PostgreSQL de test `*_test` uniquement) : liste réservée aux superviseurs, effectifs exacts par statut, effectif conservé pendant la suspension, agrégats sur tous les superviseurs, recherche, filtres, pagination, zones, droits ; création (rôle imposé, rôle / statut / rattachement refusés, doublon d'e-mail, mot de passe, `must_change_password`) ; fiche et équipe (liée, vide, tronquée à 50 avec effectif réel, champs limités à nom/zone/statut, 404 hors rôle) ; modification (champs permis, refus du rôle et du rattachement, e-mail pris) ; suspension / réactivation avec **instantané de tous les enquêteurs identique avant et après** (statuts, rattachements, jeton, sessions) ; réinitialisation (changement exigé, sessions coupées, audit sans secret) ; séparation des écrans enquêteurs et superviseurs.
- Frontend (`survey/tests/supervisors.test.js`, `npm test` dans `survey/`) : fonctions pures, structure, absence de données de maquette, et exécution réelle des trois scripts de page avec le DOM simulé `tests/fake-dom.js`.
- E2E navigateur (`survey/e2e/supervisors.e2e.js`, hors `npm test`, **API locale de démonstration uniquement**) : liste → recherche → filtres → fiche et équipe → modification → retour → création → fiche sans équipe → suspension (équipe conservée, enquêteurs toujours actifs et connectables) → réactivation → réinitialisation → changement de mot de passe exigé, états d'erreur et de liste vide, trois largeurs, accès refusés. Il crée des comptes `@e2e.invalide` qui restent dans la base locale (la suppression de compte n'existe pas).
