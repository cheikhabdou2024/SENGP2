# Gestion des enquêteurs (phase 3.5, interfaces 05 à 07)

Références visuelles validées : `docs/survey/Design/phase3/investigators-list.png` (Gestion des enquêteurs), `investigator-create.png` (Nouvel enquêteur) et `investigator-profile.png` (Profil de l'enquêteur). Les données des maquettes (noms, e-mails, zones, totaux, bandeau « MAQUETTE ») ne figurent nulle part dans le code : tout vient de l'API.

## Pages (réservées à `survey_admin`, garde `data-roles`)
| Page | Script | Rôle |
|---|---|---|
| `survey/src/comptes.html` | `js/enqueteurs.js` | Liste des enquêteurs (entrée « Enquêteurs » du menu). Remplace l'ancienne liste de tous les comptes en lecture seule ; l'adresse `comptes.html` est conservée pour ne casser aucun lien. |
| `survey/src/nouvel-enqueteur.html` | `js/nouvel-enqueteur.js` | Création d'un enquêteur. |
| `survey/src/profil-enqueteur.html?id=<uuid>` | `js/profil-enqueteur.js` | Fiche : informations, statut, mot de passe. |
| — | `js/investigators.js` | Fonctions pures partagées (validation, libellés, erreurs, pagination). |

`js/comptes.js` n'est plus utilisé par l'espace administrateur mais **reste** la liste d'équipe de `supervision.html` (superviseur). Dans le menu des pages d'administration, « Superviseurs » était un lien vers la liste des comptes : il était devenu « Bientôt » en phase 3.5, puis est devenu le lien de la gestion des superviseurs (phase 3.6, [supervisors.md](supervisors.md)).

## API
Réutilisés sans changement : `GET /accounts` (liste des superviseurs actifs du formulaire), `POST /accounts/:id/reset-password` (réinitialisation). Les routes génériques `POST /accounts` et `PATCH /accounts/:id` sont inchangées (leurs autres usages et tests restent valides). Ajoutés, **au-dessus du même service de comptes** (`accounts.service.ts`) :

| Route | Droit | Comportement |
|---|---|---|
| `GET /investigators?q&status&zone&limit&offset` | `accounts:read` | Enquêteurs uniquement (`role = 'investigator'`), recherche littérale sur nom et e-mail sans casse ni accents (`survey.fold_text`), filtres statut et zone, pagination (1 à 50). Renvoie `items`, `total`, **`summary { total, active, suspended, disabled }`** et **`zones`** (zones réellement utilisées) : agrégats PostgreSQL sur **tous** les enquêteurs, pas sur la page. Jamais de `password_hash`. |
| `GET /investigators/:id` | `accounts:read` | Fiche + `supervisor { id, full_name, status }`. Un compte qui n'est pas un enquêteur (administrateur, superviseur) donne **404**. |
| `POST /investigators` | `accounts:write` | Corps : `email`, `full_name`, `password`, `zone?`, `supervisor_id?`. Le **rôle est imposé à `investigator` par le serveur** ; un champ `role` ou `status` est refusé (400). Mot de passe 10 caractères au moins et 72 octets au plus (bcrypt), e-mail unique sans casse (409), superviseur obligatoirement **actif** et de rôle `supervisor` (400). `must_change_password = TRUE` (défaut de la table). |
| `PATCH /investigators/:id` | `accounts:write` | `email`, `full_name`, `zone`, `supervisor_id` (null pour détacher). Refuse `role`, `status` et `phone` (400) et un corps sans champ modifiable (400). E-mail pris par un autre compte : 409. Un rattachement **inchangé** à un superviseur devenu inactif reste possible ; seul un **nouveau** rattachement exige un superviseur actif. |
| `POST /investigators/:id/status` | `accounts:write` | `{ status: 'active' \| 'suspended' }`. Écriture atomique ; `token_version` incrémenté : les sessions ouvertes sont coupées. Un compte `disabled` n'est ni suspendu ni réactivé (409 `ACCOUNT_DISABLED`) ; même statut : 409 `ALREADY_IN_STATUS`. Aucune suppression de compte n'existe. |

Superviseurs et enquêteurs : 403 ; sans jeton : 401. Les requêtes SQL sont paramétrées. L'utilisateur ne peut pas changer son propre rôle ni son statut (règle existante de `updateAccount`) ; le dernier administrateur actif reste protégé (garde-fou existant `assertNotLastAdmin`).

## Règles métier
- **Statuts** (modèle réel) : `active` « Actif », `suspended` « Suspendu », `disabled` « Désactivé ». Les quatre cartes de la liste sont les agrégats serveur.
- **Nom** : le modèle stocke un seul `full_name`. L'écran affiche prénom et nom, séparés au **premier espace** (« Marie Claire Ndiaye » → prénom « Marie », nom « Claire Ndiaye ») et recollés par un espace : le nom complet enregistré est identique à l'aller-retour. Aucun changement de schéma.
- **Zone** : texte libre facultatif (colonne `zone`, 120 caractères). Il n'existe pas de liste officielle : le filtre de la liste ne propose que les zones présentes en base, et les formulaires proposent ces zones en suggestion tout en permettant d'en saisir une nouvelle. La maquette de la fiche marque la zone « obligatoire » ; elle reste facultative car le serveur ne l'exige pas.
- **Superviseur** : facultatif. Le formulaire ne propose que `role = supervisor` et `status = active`. Le serveur revérifie.
- **Mot de passe** : le contrat de `reset-password` est que **l'administrateur saisit** le mot de passe provisoire (le serveur ne génère ni ne renvoie rien). La fiche présente donc un champ avec contrôle de visibilité. Le serveur impose `must_change_password`, remet à zéro les échecs et le verrouillage, et coupe les sessions. **Aucun e-mail ni SMS n'est envoyé** (aucun service d'envoi n'existe) : l'interface le dit et demande de communiquer le mot de passe par un canal sûr. Le mot de passe est effacé du champ après envoi, jamais affiché ni journalisé.
- **Confirmations** : toute suspension ou réactivation demande une confirmation (liste et fiche) ; la réinitialisation exige la saisie et l'envoi explicites du formulaire. Boutons désactivés pendant l'envoi (pas de double soumission).

## Audit (`survey.audit_log`)
- Création : `account.created`, `metadata { role }`.
- Modification : `account.updated`, `metadata { fields: [...] }` (champs présents dans la requête, comme pour les autres comptes ; le calcul des effectifs observés de la liste des campagnes lit `supervisor_id` dans ces traces).
- Suspension / réactivation : `account.updated`, `metadata { fields: ['status'], from, to }`.
- Réinitialisation : `account.password_reset` (aucun secret dans la trace).

## Permissions
`accounts:read` et `accounts:write` ne sont détenues que par `survey_admin` (voir `permissions.ts`). Contrôles faits côté serveur ; la page ne fait que rediriger les autres rôles vers leur accueil.

## Tests
- Backend (`backend/tests/integration/survey-investigators.test.ts`, base PostgreSQL de test `*_test` uniquement) : liste réservée aux enquêteurs, agrégats sur tous les enquêteurs, recherche (casse, accents, `%` et `_` littéraux), filtres, pagination, zones, droits ; création (rôle imposé, doublon d'e-mail, mot de passe, superviseur actif / suspendu / désactivé / non-superviseur / inconnu, `must_change_password`) ; fiche et 404 pour un non-enquêteur ; modification (champs autorisés, détachement, refus du rôle et du statut, e-mail pris) ; suspension / réactivation (sessions coupées, audit de/vers, compte désactivé, dernier administrateur) ; réinitialisation (contrat existant, audit sans secret).
- Frontend (`survey/tests/investigators.test.js` et `survey/tests/fake-dom.js`, `npm test` dans `survey/`) : fonctions pures, structure et absence de données de maquette, et exécution réelle des trois scripts de page avec un DOM simulé.
- E2E navigateur (`survey/e2e/investigators.e2e.js`, hors `npm test`, **API locale de démonstration uniquement**) : parcours liste → recherche → fiche → modification → retour → création → suspension → liste → réinitialisation, états d'erreur et de liste vide, trois largeurs, accès refusés. Il crée des comptes dans la base locale (la suppression de compte n'existe pas).
