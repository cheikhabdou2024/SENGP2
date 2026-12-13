# Gestion des campagnes (phase 3, interface 02)

Référence visuelle (copie officielle unique) : `docs/survey/Design/phase3/campaigns-list-reference.png`.
Page : `survey/src/campagnes.html` (réservée à `survey_admin`). Code : `js/campagnes.js` (page), `js/campaigns.js` (fonctions pures), `js/shell.js` (menus communs avec le tableau de bord).

## Audit préalable : ce qui existait

| Élément | Constat |
|---|---|
| Table `survey.campaigns` | `id`, `name`, `status` (draft/active/closed), `starts_on`, `ends_on`, `created_by`, `created_at`. **Aucune description, aucun objectif, aucune équipe.** |
| Relations | `responses.campaign_id` (entretiens), `questionnaires.campaign_id`. **Aucune relation campagne ↔ comptes** (ni superviseurs, ni enquêteurs affectés). |
| Intégrité | `responses.campaign_id` était `ON DELETE SET NULL` : supprimer une campagne détachait silencieusement ses entretiens. |
| API | Aucun point d'accès sur les campagnes (seulement `questionnaires/active`). |
| Droits | Aucune permission de campagne. |
| Audit | `surveyAudit` existe et sert aux comptes. |
| Collecte | `getActiveQuestionnaire` et `loadPublishedQuestionnaire` exigent `campaigns.status = 'active'` : terminer une campagne arrête déjà la collecte. |

## Données disponibles pour chaque élément de la maquette

| Maquette | Source réelle | Remarque |
|---|---|---|
| Nom | `campaigns.name` | |
| Sous-titre | `campaigns.description` (**colonne ajoutée**, facultative) | masqué si vide |
| Période | `starts_on` / `ends_on` | dates facultatives : « Dates non définies », « Dès le … », « Jusqu'au … » |
| Statut | `campaigns.status` | En cours / Brouillon / Terminée |
| Quatre cartes | `summary` renvoyé par l'API (toutes les campagnes) | indépendantes des filtres |
| **Superviseurs** | superviseurs des enquêteurs **ayant soumis** des entretiens dans la campagne | **observé, pas affecté** |
| **Enquêteurs** | enquêteurs **ayant soumis** au moins un entretien dans la campagne | **observé, pas affecté** |
| Entretiens | entretiens soumis (envoyé, validé, à vérifier ; ni brouillon, ni rejeté, ni supprimé) | même règle que le tableau de bord |
| **Barre « 1 248 / 2 000 » et pourcentage** | **indisponible** : il n'existe pas d'objectif de campagne | aucune barre n'est affichée |
| Cloche, « Vue tableau » | cloche désactivée ; une seule vue | |

### Manques et modification minimale proposée
1. **Équipes affectées** (colonnes Superviseurs / Enquêteurs telles que la maquette les montre) : il faudrait une table `survey.campaign_assignments (campaign_id, account_id)` et l'écran d'affectation. Non créée : sans écran validé pour la remplir, elle afficherait des zéros trompeurs. En attendant, la page affiche des effectifs **observés**, intitulés « ayant collecté ».
2. **Objectif** : une colonne `target_interviews INTEGER` (nullable) et son champ dans le formulaire de campagne feraient apparaître la progression. Non créée.
3. ~~Plusieurs campagnes « en cours »~~ : résolu, une seule campagne peut être en cours (voir « Consolidation du modèle métier » plus bas).

## Migration 003 (`003_campaign_management.sql`)
- `description VARCHAR(300)` (facultative) ;
- contrainte `campaigns_dates_check` (fin >= début) ;
- `responses.campaign_id` passe de `ON DELETE SET NULL` à `ON DELETE RESTRICT` : **la base refuse** de supprimer une campagne qui a des entretiens ;
- index sur `campaigns.status`.
Rien dans le schéma `public`. Les entretiens existants ne sont pas modifiés. À lancer par `npm run survey:migrate` (non lancé en production).

## API (module Survey, `/api/v1/survey`)

| Méthode | Chemin | Droit | Effet |
|---|---|---|---|
| GET | `/campaigns` | `campaigns:read` | liste filtrée + `summary` |
| POST | `/campaigns` | `campaigns:write` | crée un **brouillon** |
| PATCH | `/campaigns/:id` | `campaigns:write` | nom, description, dates (refusé si terminée) |
| POST | `/campaigns/:id/status` | `campaigns:write` | transition de statut |
| DELETE | `/campaigns/:id` | `campaigns:write` | suppression d'un brouillon vide seulement |

Droits : `survey_admin` uniquement. Superviseurs et enquêteurs : 403. Chaque écriture est journalisée (`campaign.created`, `campaign.updated` avec la liste des champs, `campaign.status_changed` avec de/vers, `campaign.deleted`).
La page n'utilise **que** `GET /campaigns`. Les quatre autres points d'accès préparent les écrans à venir et ne sont appelés par aucune interface.

### Paramètres de `GET /campaigns`
`q` (nom, recherche littérale insensible à la casse, 100 caractères au plus), `status`, `from` / `to` (dates `YYYY-MM-DD`), `sort` (`created`, `name`, `period`), `dir`, `limit` (1 à 50, défaut 10), `offset`.
- **Période** : la campagne chevauche la fenêtre ; une campagne sans fin est « ouverte » ; une campagne sans aucune date est exclue de tout filtre de période (mais présente dans « Toutes les périodes »).
- Fenêtres calculées côté page en jours calendaires de **Dakar** (aujourd'hui inclus) : 30 jours, 90 jours, 12 mois (365 jours), année en cours.
- Les cartes comptent **toutes** les campagnes, quels que soient la recherche et les filtres ; `total` suit les filtres.
- La recherche est insensible à la casse **et aux accents** (voir « D. Recherche » plus bas).

## Transitions de statut

```
brouillon --> en cours --> terminée
```
- Autorisées : brouillon → en cours (exige un questionnaire publié **associé** à la campagne, et qu'aucune autre campagne ne soit en cours), en cours → terminée.
- Refusées (409) : tout retour en arrière, la réouverture d'une campagne terminée, la répétition d'un statut, brouillon → terminée.
- Une campagne terminée n'est plus modifiable (409).
- Le changement est atomique (`UPDATE ... WHERE status = <ancien>`) : deux administrateurs simultanés ne peuvent pas l'appliquer deux fois.
- Terminer une campagne arrête la collecte (comportement existant) sans toucher aux entretiens enregistrés.

## Suppression
Uniquement un **brouillon** sans aucun entretien (même rejeté ou supprimé logiquement) ni questionnaire publié. Une campagne en cours, terminée ou ayant des entretiens répond 409 ; la base l'interdit aussi (`ON DELETE RESTRICT`, code 23001).

## Actions non branchées
« Nouvelle campagne », « Voir » et « ⋮ » conservent leur apparence, portent `data-action` (`create`, `view`, `more`) et `data-id`, et n'affichent qu'un message « pas encore disponible ». Aucun formulaire, aucune fiche, aucune affectation n'a été conçu.

## Limites restantes
- Effectifs observés, pas affectés (voir plus haut) ; pas d'objectif, donc pas de progression.
- Réouverture d'une campagne terminée : volontairement impossible (décision à confirmer).
- `GET /campaigns` calcule les effectifs par sous-requête latérale : adapté à quelques dizaines de campagnes, à revoir avec des milliers.

---

# Consolidation du modèle métier (migration 004)

## A. Une seule campagne en cours
- L'application enquêteur ne choisit pas de campagne : elle sert le questionnaire de la campagne en cours. Il ne peut donc y en avoir qu'une.
- **Service** : activer une campagne alors qu'une autre est en cours répond **409** `ACTIVE_CAMPAIGN_EXISTS`.
- **Base** : index unique partiel `campaigns_single_active` (au plus une ligne `status = 'active'`). Deux activations simultanées passent toutes deux la vérification du service ; l'index n'en laisse passer qu'une, l'autre reçoit aussi 409.
- Le script de publication du questionnaire (`survey:seed-questionnaire`) :
  - crée la campagne en **brouillon**, lui associe la version publiée, puis ne la démarre **que si cette exécution l'a créée** et qu'aucune autre campagne n'est en cours ;
  - une campagne **déjà existante** (même nom, casse et accents ignorés), par exemple créée par un administrateur, reçoit son questionnaire mais **garde son statut** : jamais d'activation imprévue ; aucune campagne n'est dupliquée ;
  - une seconde exécution identique ne change rien (« already published (unchanged) ») et ne réactive pas une campagne terminée ;
  - publier une version 2 ajoute le questionnaire sans toucher à la campagne (statut, questionnaire et version associés inchangés) ;
  - deux exécutions simultanées aboutissent à une seule campagne et un seul questionnaire (la seconde recommence une fois et retrouve le résultat de la première) ;
  - une version déjà publiée au contenu différent est refusée (immuabilité).
- Aucune logique multi-campagnes côté enquêteur.
- **Avant d'appliquer la migration en production** : s'il y a déjà plusieurs campagnes en cours, la migration s'arrête avec le message « Plusieurs campagnes sont « en cours » » (transaction annulée, rien n'est modifié). Il faut alors en terminer ou repasser en brouillon avant de relancer.

## B. Questionnaire exact lié à la campagne
- Avant : la campagne n'avait **aucune référence** ; on servait la version publiée la plus récente de toute campagne active. Publier une version 2 aurait donc changé silencieusement ce que voyaient les enquêteurs.
- Maintenant : `campaigns.questionnaire_id` + `questionnaire_version`, par **clé étrangère composite** `(questionnaire_id, id, questionnaire_version) -> questionnaires(id, campaign_id, version)` : la base garantit que le questionnaire appartient à CETTE campagne et que la version correspond. Les deux colonnes vont ensemble (contrainte).
- **Association** : `PATCH /campaigns/:id { "questionnaire_id": "<uuid>" }`, uniquement vers une version **publiée de cette campagne** (sinon 400 `INVALID_QUESTIONNAIRE`), uniquement en **brouillon**. `null` retire l'association.
- **Exigée pour activer** : sinon 409 `NO_QUESTIONNAIRE`. La base refuse aussi une campagne en cours sans questionnaire (déclencheur `campaigns_rules`, y compris en SQL direct).
- **Verrou** : une fois la campagne en cours ou terminée, changer ou retirer l'association répond 409 `QUESTIONNAIRE_LOCKED` ; la base le refuse aussi (23000). Renvoyer la même valeur est sans effet.
- **Entretiens** : le questionnaire servi (`GET /questionnaires/active`) et celui accepté pour un nouvel entretien sont exactement ceux de la campagne en cours. Une version publiée plus tard n'est ni servie, ni acceptée. Le déclencheur `responses_match_campaign` impose à tout nouvel entretien le questionnaire et la version de sa campagne, et interdit de modifier ensuite sa campagne, son questionnaire ou sa version.
- **Passer à une nouvelle version** : on ne modifie pas une campagne commencée ; on crée une **nouvelle campagne** associée à la version 2 (le script `survey:seed-questionnaire` avec un autre `campaign_name`), on termine l'ancienne, puis on démarre la nouvelle. Décision à confirmer lors de la conception de l'écran de création.
- **Reprise de l'existant** : à la migration, chaque campagne **en cours ou terminée** reçoit la version publiée la plus récente (celle qui lui était réellement servie). Les brouillons ne sont liés que explicitement. Aucune réponse n'est modifiée (y compris celles de versions plus anciennes).
- La liste renvoie `questionnaire_id` et `questionnaire_version` ; la page ne les affiche pas encore.

## C. Effectifs observés : formules
Toutes les valeurs portent sur les entretiens **soumis** de la campagne (envoyé, validé, à vérifier ; ni brouillon, rejeté ou supprimé).

| Colonne | Formule |
|---|---|
| **Entretiens** | nombre d'entretiens soumis de la campagne (tous collecteurs) |
| **Enquêteurs** | nombre de comptes **de rôle enquêteur**, distincts, ayant soumis au moins un entretien dans la campagne. Un compte suspendu qui a collecté reste compté ; un compte actif sans entretien n'est jamais compté ; un superviseur ou un administrateur qui aurait un entretien n'est pas un enquêteur. |
| **Superviseurs** | nombre de comptes **de rôle superviseur**, distincts, vers lesquels pointe le rattachement (`accounts.supervisor_id`) **des enquêteurs comptés ci-dessus**. Un superviseur sans lien avec ces enquêteurs n'est jamais compté ; un collecteur n'est pas un superviseur. |
| Aucun entretien | 0 enquêteur, 0 superviseur (affichés « — ») |

**Fiabilité des superviseurs.** Le rattachement n'a pas d'historique : il indique le superviseur *actuel*. Le calcul est déclaré **indisponible** (`null`, affiché « N/D » avec explication) lorsque :
- le journal d'audit contient, **après le premier entretien de la campagne**, une modification de compte (`account.updated`) touchant `supervisor_id` ou `role` d'un des enquêteurs comptés ; ou
- le superviseur actuel d'un de ces enquêteurs n'est plus un superviseur (compte rétrogradé).

Une modification avant le premier entretien ne rend rien indisponible. Limites : une modification faite hors de l'API (SQL direct) n'est pas détectable ; un champ « re-saisi » à l'identique est traité par prudence comme modifié.
Enquêteurs et entretiens ne sont jamais indisponibles. **Affectés ≠ actifs ≠ collecteurs** : la page n'affiche que des collecteurs.

## D. Recherche
- Fonction SQL `survey.fold_text(text)` créée par la migration : minuscules, suppression des accents français (À Â Ä Á Ã Å Ç É È Ê Ë Í Ì Î Ï Ñ Ó Ò Ô Ö Õ Ú Ù Û Ü Ý Ÿ, majuscules et minuscules), ligatures œ/æ, apostrophe typographique, et accents « décomposés » (lettre + accent combiné).
- **Aucune extension PostgreSQL** (ni `unaccent`, ni `pg_trgm`) : rien à vérifier côté RDS. Un test confirme que la recherche fonctionne alors que `unaccent` n'est pas installée. Fonction `IMMUTABLE` de langage SQL, exécutable par le rôle restreint.
- Recherche **littérale** (`strpos`, aucun joker), les deux côtés étant pliés de la même façon. La même fonction sert à l'unicité des noms : « Réseau diaspora » et « RESEAU DIASPORA » sont le même nom (409).
- Résultat indépendant de la collation de la base (le pliage ne passe pas par la locale).
- **Unicité garantie par la base** : index unique `campaigns_name_folded_key` sur `survey.fold_text(name)`. Défaut constaté puis corrigé : avant l'index, cinq créations simultanées de noms équivalents produisaient trois campagnes ; la vérification du service seule ne suffit pas face à des demandes concurrentes. Une violation de l'index est traduite en 409 `NAME_TAKEN`.
- **Migration et doublons existants** : avant toute modification, la migration vérifie qu'aucune paire de campagnes n'a des noms identiques une fois pliés ; sinon elle s'arrête avec un message qui liste chaque groupe (« Des campagnes ont des noms identiques une fois la casse et les accents ignorés : [« A », « a »] ; … »). La migration étant exécutée dans une transaction, rien n'est appliqué (ni colonne, ni fonction, ni index, ni ligne d'historique). Après renommage, elle s'applique normalement.
- Pas d'index : à revoir si le nombre de campagnes dépassait quelques milliers.

## Migration 004 (`004_campaign_model.sql`)
Contrôle préalable (une seule campagne en cours) ; index `campaigns_single_active` ; clé candidate `questionnaires_id_campaign_version_key` ; colonnes `questionnaire_id` / `questionnaire_version`, clé composite et contrainte de paire ; reprise des campagnes en cours ou terminées ; déclencheurs `campaigns_rules` et `responses_match_campaign` ; fonction `survey.fold_text`. Rien dans le schéma `public`, aucune réponse modifiée, non appliquée en production.

---

# Création d'une campagne (interface 03, migration 005)

Référence visuelle : `docs/survey/Design/phase3/new-campaign-reference.png`. Page : `survey/src/nouvelle-campagne.html` (réservée à `survey_admin`), script `js/nouvelle-campagne.js`, aides de validation dans `js/campaigns.js`, menus communs `js/shell.js`.

## Audit préalable (ce qui existait, ce qui manquait)
| Élément | Constat |
|---|---|
| Création | `POST /campaigns` existait, mais **en deux temps** (création puis `PATCH` pour associer le questionnaire), avec dates et questionnaire facultatifs : non atomique, et pas les règles du formulaire. |
| Liste des versions publiées | **Aucune API** réservée à l'administrateur (seul `questionnaires/active` existait, pour l'enquêteur). |
| Objectif de collecte | **Aucun champ** dans le modèle. |
| Noms, dates, audit, rôles, une seule campagne en cours, verrou du questionnaire | Existants : réutilisés sans changement. |
| **Appartenance du questionnaire** | **Défaut démontré** : la clé composite de la migration 004 imposait que le questionnaire appartienne à la campagne qui le porte. Une NOUVELLE campagne ne pouvait donc jamais être associée à une version déjà publiée (le test « n'accepte qu'une version publiée de cette campagne » établissait ce refus). Incompatible avec « sélectionner une version publiée » à la création. |

## Migration 005 (incrémentale ; 001 à 004 non modifiées)
- `campaigns.target_interviews INTEGER` (NULL = non renseigné, jamais de valeur par défaut) + contrainte `> 0`.
- `UNIQUE (id, version)` sur `questionnaires`, et la clé étrangère de la campagne devient `(questionnaire_id, questionnaire_version) -> questionnaires(id, version)` : **identifiant et version exacts garantis par la base**, sans exiger que la campagne soit l'origine de la version. `questionnaires.campaign_id` reste la campagne d'origine (historique).
- Conséquence côté serveur : `GET /questionnaires/active` et l'acceptation d'un entretien partent désormais de la **campagne en cours** (son identifiant est celui des nouveaux entretiens), et non de la campagne d'origine du questionnaire. Verrou du questionnaire, déclencheur `responses_match_campaign` et règle « une seule campagne en cours » : inchangés.

## API
| Méthode | Chemin | Droit | Effet |
|---|---|---|---|
| GET | `/questionnaires/published` | `campaigns:write` (administrateur) | versions **publiées** uniquement : `id`, `version`, `title`, `key`, `published_at`, `origin_campaign` ; **sans le contenu** du questionnaire |
| POST | `/campaigns` | `campaigns:write` | création **en brouillon**, une transaction |

`POST /campaigns` exige désormais : `name` (3 à 160), `starts_on`, `ends_on` (dates `AAAA-MM-JJ` valides, fin >= début), `questionnaire_id` (version publiée existante). Facultatifs : `description` (300 au plus), `target_interviews` (entier de 1 à 2 147 483 647). Un `status` ou une `questionnaire_version` envoyés par le client sont **ignorés** : la campagne est toujours créée en brouillon et la version vient de la base.
Erreurs : 400 `INVALID_DATES`, `INVALID_QUESTIONNAIRE`, validation (champ par champ) ; 409 `NAME_TAKEN` (règle `survey.fold_text`, y compris deux envois simultanés) ; 401 ; 403 (enquêteur, superviseur).
Atomicité : verrou `FOR SHARE` sur la version, puis **une seule** insertion portant l'association et l'objectif ; en cas d'échec, aucune campagne, aucun audit. Audit `campaign.created` avec `status`, `questionnaire_id`, `questionnaire_version`, `target_interviews` (aucune donnée personnelle).
Les autres écritures (modification, changement de statut, suppression) sont inchangées, et la page n'utilise que ces deux points d'accès.

## Comportement de la page
- Cartes : Informations générales, Période de collecte, Questionnaire, Objectif de collecte (facultatif) ; pied avec « La campagne sera créée en brouillon. Son activation sera une action séparée. », « Annuler » et « Enregistrer comme brouillon ».
- Versions : liste des versions publiées (« Titre — Version N », badge « VN »). **Aucune n'est présélectionnée quand il y en a plusieurs** ; s'il n'y en a qu'une, elle est sélectionnée de façon visible. Jamais remplacée par la plus récente. Aucune version : état explicite, liste et enregistrement désactivés. Échec de chargement : message et « Réessayer ».
- Validation navigateur (aide seulement, le serveur revalide tout) : nom, dates, version, objectif entier positif ; messages en français, champs `aria-invalid`, focus sur le premier champ en erreur.
- Envoi : un seul envoi à la fois (bouton désactivé, « Enregistrement… », `aria-busy`), puis confirmation avec lien vers la liste et « Créer une autre campagne ». Nom déjà pris : message sous le champ, saisie conservée. Réseau coupé : message qui invite à vérifier la liste avant de réessayer. Session expirée : retour à la connexion.
- « Annuler » et le fil d'Ariane ramènent à la liste ; « Nouvelle campagne » dans la liste mène au formulaire.
- Aucune activation, aucune affectation d'équipe, aucun changement de statut.

## Décisions à confirmer
- Création **stricte** : dates et version obligatoires côté serveur (une campagne sans dates ni version ne peut plus être créée par l'API ; celles qui existent déjà restent valides).
- L'objectif est enregistré mais **pas encore modifiable** ni affiché dans la liste (le message de la maquette « Vous pourrez le définir ou le modifier selon les règles de la campagne » annonce une évolution à concevoir).
- Si le réseau est coupé juste après l'envoi, la réponse peut se perdre alors que la campagne existe ; un nouvel essai donne alors « nom déjà utilisé ». Une clé d'idempotence n'a pas été ajoutée.

## Limites connues (clôture de l'interface 03)

1. **Pas de clé d'idempotence à la création.** Si la connexion est coupée après l'envoi de `POST /campaigns`, le serveur peut avoir créé la campagne sans que le navigateur reçoive la réponse. Un nouvel essai avec le même nom reçoit alors `409 NAME_TAKEN` (aucun doublon n'est créé : la règle `survey.fold_text` et l'index unique l'empêchent). La page affiche un message invitant à vérifier la liste avant de réessayer. Une clé d'idempotence (identifiant client conservé côté serveur) serait la solution complète ; elle n'est pas implémentée.
2. **(Traitée par l'interface 04, voir « Détail d'une campagne » ci-dessus.) Objectif de collecte non visible ni modifiable.** `target_interviews` est enregistré à la création (entier positif, ou NULL si non renseigné) et tracé dans l'audit `campaign.created`, mais aucune interface de gestion ne l'affiche ni ne permet de le modifier : ni la liste des campagnes, ni `PATCH /campaigns/:id`, ni la page de création après enregistrement. Le texte de la maquette « Vous pourrez le définir ou le modifier selon les règles de la campagne » annonce une évolution qui reste à concevoir.


# Détail d'une campagne (interface 04, phase 3.4)

Référence visuelle : `docs/survey/Design/phase3/campaign-detail.png`. Page `survey/src/detail-campagne.html?id=<identifiant>` (script `js/detail-campagne.js`, fonctions pures dans `js/campaigns.js`). Maquette validée par le responsable ; ses valeurs fictives (« Collecte Dakar et régions », 800, V1, « Admin Enquête », bandeau « MAQUETTE ») ne figurent nulle part dans le code : tout vient de l'API.

## Ce qui existait, ce qui a été ajouté
- Existait : `GET /campaigns` (liste avec effectifs), `PATCH /campaigns/:id` (nom, description, dates, questionnaire), `POST /campaigns/:id/status`, la colonne `target_interviews` (migration 005, entier positif ou NULL), l'audit `survey.audit_log`, la définition d'un « entretien soumis » (`SUBMITTED` dans `campaigns.service.ts`).
- Manquait : lire UNE campagne avec son questionnaire exact et ses agrégats ; modifier l'objectif avec règle de verrouillage et audit. **Aucune migration** (la colonne et ses contraintes existent), aucun doublon d'endpoint.

## Navigation
« Voir » dans la liste est un lien `detail-campagne.html?id=<uuid de la ligne>` (identifiant encodé). La page refuse tout identifiant qui n'est pas un UUID (aucun appel réseau) et affiche quatre états : chargement, campagne introuvable (404 ou identifiant invalide, sans nouvel essai), erreur serveur / réseau (avec « Réessayer »), données. Accès réservé au rôle `survey_admin` (garde `data-roles`, comme les autres pages d'administration).

## API ajoutée
| Méthode et chemin | Droit | Rôle |
|---|---|---|
| `GET /api/v1/survey/campaigns/:id` | `campaigns:read` | Vue détaillée : id, nom, description, statut, dates, `questionnaire { id, version, title, status }` ou null, `target_interviews`, `target_editable`, `interviews`, `progress_percent`. 404 si introuvable, 400 si l'identifiant n'est pas un UUID. Aucune identité, coordonnée ni réponse individuelle. |
| `PATCH /api/v1/survey/campaigns/:id/target` | `campaigns:write` | Corps `{ "target_interviews": <entier ≥ 1 ou null> }` (champ obligatoire). Renvoie le détail à jour. 400 valeur invalide (0, négatif, décimal, texte, > 2 147 483 647, champ absent), 404 introuvable, **409 `TARGET_LOCKED`** si la campagne n'est plus un brouillon. |

Superviseurs et enquêteurs : 403 ; sans jeton : 401. Les requêtes SQL sont paramétrées.

## Règles de calcul
- **Entretiens soumis** : `COUNT(*)` PostgreSQL sur `survey.responses` de la campagne avec `deleted_at IS NULL`, `status IN ('submitted','valid','flagged')` et `questionnaire_version IS NOT NULL` — exactement la définition du tableau de bord et de la liste. Les brouillons (`draft`), les rejetés (`rejected`), les supprimés logiquement et les entretiens d'autres campagnes sont exclus. Aucune liste paginée ni limite de 2 000 lignes n'intervient. Collecte vide : 0.
- **Progression** (`progress_percent`) : `round(entretiens × 100 / objectif)`, **non plafonnée** (125 = objectif dépassé) ; `null` sans objectif (l'interface affiche alors « Objectif non défini », jamais un pourcentage). La barre visuelle est plafonnée à 100 %, mais le texte « N sur M entretiens » donne toujours la valeur réelle.
- **Questionnaire** : celui que la campagne référence (`questionnaire_id` + `questionnaire_version`, imposés par la clé étrangère et verrouillés après démarrage par le trigger `campaign_rules`). La jointure se fait sur l'identifiant ET la version : jamais « la dernière version publiée ». La page ne permet pas de le changer et n'ajoute aucun éditeur.

## Objectif de collecte
- **Brouillon** : l'objectif s'affiche et « Modifier l'objectif » ouvre un formulaire (entier positif, ou champ vide pour retirer l'objectif). Validation côté page (aide à la saisie) puis revalidation côté serveur. Bouton désactivé et champ figé pendant l'envoi (pas de double soumission), message de succès, indicateurs recalculés par le serveur, erreurs de validation / réseau / serveur affichées ; « Échap » ferme le formulaire.
- **Active ou terminée** : lecture seule, aucun bouton, message « L'objectif est verrouillé : la campagne a été activée ». **Aucune exception** : le serveur refuse (409) même le retrait de l'objectif. Si la campagne est activée pendant la saisie, la réponse 409 fait recharger l'état réel et la page passe en lecture seule.
- **Atomicité** : une transaction verrouille la ligne (`SELECT … FOR UPDATE`), vérifie `status = 'draft'` puis écrit ; une activation simultanée ne peut donc pas laisser un objectif modifié sur une campagne active.
- **Audit** : action `campaign.target_changed`, `actor_id`/`actor_role` = administrateur, `target_type = 'campaign'`, `target_id` = campagne, `metadata = { from, to }` (ancienne et nouvelle valeur, null = non défini). Comme les autres actions de campagne, la trace est écrite après l'enregistrement et une panne du journal ne bloque pas l'action (elle est signalée dans les logs).

## Bouton « Modifier la campagne » de la maquette : non intégré
Aucun écran de modification générale n'existe (`PATCH /campaigns/:id` n'est appelé par aucune interface) et en créer un sort de cette mission. Pour ne livrer aucun bouton sans action, il n'apparaît pas. À brancher quand l'écran de modification aura été conçu : il ne devra être proposé que pour un brouillon (le serveur refuse déjà les campagnes terminées, et le questionnaire est verrouillé après activation).

## Permissions
Voir tableau de l'API. L'objectif n'est modifiable que par `survey_admin`, et seulement en brouillon.

## Tests
- Backend (`backend/tests/integration/survey-campaign-detail.test.ts`, base PostgreSQL de test `*_test` uniquement) : détail, 404/400, agrégation (statuts, supprimés, autres campagnes, 2 105 entretiens), objectif absent, version exacte malgré une version plus récente, authentification et rôles, modification (valeur, ajout, retrait), valeurs invalides, refus actif et terminé, audit, concurrence avec l'activation.
- Frontend (`survey/tests/campaign-detail.test.js`, `npm test` dans `survey/`) : fonctions pures, structure de la page, absence de données de la maquette, et exécution réelle du script de la page avec un DOM simulé (chargement, introuvable, erreur + nouvel essai, lecture seule, modification, double soumission, refus 409, Échap, échappement des données). Tests de `campaigns.test.js` mis à jour : « Voir » n'est plus inerte, « ⋮ » l'est toujours.
- E2E navigateur (`survey/e2e/campaign-detail.e2e.js`, hors `npm test`, **API locale de démonstration uniquement**) : ouverture depuis la liste, contenu, modification et persistance après rechargement, retrait, verrouillage après activation puis clôture, introuvable, trois largeurs, accès sans session / enquêteur / superviseur, nettoyage des brouillons créés.


# Idempotence de la création des campagnes (phase 4.1, migration 006)

Problème résolu : la campagne est créée par PostgreSQL, la réponse HTTP est perdue avant d'arriver au navigateur, l'administrateur réessaie. Avant : le serveur répondait `409 NAME_TAKEN` (contrôle de nom avant la transaction, puis index unique `campaigns_name_folded_key`) et la page l'affichait comme « Ce nom est déjà utilisé par une autre campagne », alors que c'était la sienne. Après : le même envoi restitue le résultat initial, sans seconde campagne ni seconde trace d'audit.

## Principe
Le navigateur génère une **clé d'idempotence** (UUID v4) pour chaque *intention* de création et l'envoie dans l'en-tête `Idempotency-Key`. Le serveur l'associe au compte du jeton et à l'opération `campaign.create`, calcule lui-même une **empreinte SHA-256** du contenu normalisé, et traite tout dans **une seule transaction PostgreSQL** :

1. validation et normalisation des données ;
2. purge opportuniste (voir ci-dessous) ;
3. réservation ou lecture de la clé (`INSERT … ON CONFLICT DO NOTHING`, puis `SELECT … FOR UPDATE`) ;
4. contrôle de l'empreinte ;
5. unicité du nom, version publiée du questionnaire (`FOR SHARE`), insertion de la campagne ;
6. trace d'audit `campaign.created` **dans la même transaction** (`surveyAuditTx`) : elle n'est plus écrite après coup pour cette opération ;
7. enregistrement du statut (201) et du corps à rejouer ;
8. `COMMIT`. Si une étape échoue, tout est annulé : ni campagne, ni trace, ni clé consommée.

## Comportement de `POST /campaigns`
| Cas | Réponse |
|---|---|
| Sans en-tête | Comportement d'origine : pas de protection contre le rejeu (compatibilité). L'audit est tout de même transactionnel. |
| En-tête invalide (pas un UUID v4) | `400 INVALID_IDEMPOTENCY_KEY`, rien d'enregistré. |
| Clé nouvelle, contenu valide | `201`, campagne créée, clé enregistrée (72 h). |
| **Même clé, même contenu** | **Même statut 201, même corps (identique octet pour octet), même identifiant**, en-tête `Idempotency-Replayed: true`. Aucune campagne ni trace d'audit supplémentaire. |
| **Même clé, contenu différent** | `409 IDEMPOTENCY_KEY_REUSED`. Ni la campagne ni la clé ne sont modifiées. Distinct de `NAME_TAKEN`. |
| **Nouvelle clé, nom déjà utilisé** | `409 NAME_TAKEN` conservé : c'est une autre intention, jamais convertie en succès. La clé d'un refus n'est pas consommée. |
| Requêtes simultanées, même clé | Une seule campagne et une seule trace ; les autres attendent la première (clé primaire) puis restituent son résultat. |

Rien n'est revalidé lors d'un rejeu : un succès déjà acquis est restitué même si, entre-temps, la version du questionnaire a été retirée.

## Empreinte (calculée par le serveur)
JSON déterministe (clés triées) de : nom (espaces retirés), description (vide = `null`), dates, identifiant du questionnaire (en minuscules) et objectif (`null` explicite), plus un numéro de version du format. La version du questionnaire n'y figure pas séparément : elle est entièrement déterminée par son identifiant (version publiée immuable, clé unique identifiant + version). Une empreinte envoyée par le client n'est jamais utilisée. Le nom n'est pas « plié » (casse, accents) : « Réseau » et « reseau » ont deux empreintes différentes avec la même clé.

## Table `survey.idempotency_keys` (migration `006_idempotency_keys.sql`, non appliquée en production)
Clé primaire `(account_id, scope, idem_key)` : une clé n'a de sens que pour l'administrateur qui l'a émise (la même clé employée par un autre compte ne restitue jamais la campagne du premier) et pour une seule opération. Colonnes : `request_hash` (octets, 32), `response_status` (2xx), `response_body` (type `JSON` : l'ordre des clés est conservé), `resource_id` (campagne, `ON DELETE CASCADE`), `created_at`, `expires_at`. Contraintes : longueur de l'empreinte, format de l'opération, statut 2xx, échéance postérieure à la création, et résultat « tout ou rien » (statut, corps et campagne renseignés ensemble). Aucun secret, aucune donnée de répondant.

- **Cohérence** : la réservation et le résultat sont validés dans la même transaction ; un enregistrement validé est donc toujours complet.
- **Campagne supprimée** (brouillon sans entretien) : sa clé disparaît avec elle, un nouvel essai crée une campagne au lieu de restituer une campagne inexistante.
- **Compte supprimé** : ses clés sont supprimées.

## Rétention, expiration, purge
- Durée : **72 heures** (`IDEMPOTENCY_TTL_HOURS`).
- **Clé expirée** : elle peut être renouvelée. La réclamation se fait sous verrou de ligne : deux requêtes concurrentes ne peuvent pas toutes deux la réclamer (la seconde relit la ligne renouvelée et restitue le résultat de la première). Une ancienne campagne reste soumise à l'unicité de son nom : une clé expirée avec le même contenu donne donc `NAME_TAKEN` ; avec un contenu nouveau, une nouvelle campagne est créée.
- **Purge opportuniste et bornée** : à chaque création avec clé, au plus 20 entrées expirées sont supprimées (`FOR UPDATE SKIP LOCKED`, sans attente). Aucun cron, aucun service externe. **Purger une clé ne supprime jamais la campagne.**

## Côté navigateur (`nouvelle-campagne.js`, `api.js`, `campaigns.js`)
- Une clé par intention, créée à l'ouverture du formulaire (`crypto.randomUUID`, sinon `getRandomValues`) et conservée dans `sessionStorage` (propre à l'onglet, uniquement la clé) : un rechargement de la page garde la même clé.
- **Conservée** après une panne réseau, une erreur serveur, une erreur de validation et un vrai `NAME_TAKEN` (le serveur n'a rien enregistré).
- **Renouvelée** après un succès, après « Créer une autre campagne », et après `IDEMPOTENCY_KEY_REUSED` / `INVALID_IDEMPOTENCY_KEY`.
- Messages : après un réseau perdu, « la campagne a peut-être déjà été créée ; vous pouvez réessayer sans risque : votre demande est protégée contre les doublons » ; `IDEMPOTENCY_KEY_REUSED` n'est jamais présenté comme un conflit de nom (message global renvoyant à la liste des campagnes).
- Cas limite assumé : si l'administrateur modifie le formulaire après une réponse perdue, la même clé avec un autre contenu donne `IDEMPOTENCY_KEY_REUSED` ; la page l'explique et prépare une nouvelle clé. Si la clé est perdue (autre onglet), `NAME_TAKEN` continue de protéger contre le doublon.

## Limites connues
- Seule la création de campagne est protégée (`POST /campaigns`). Les autres opérations de campagne et la création de comptes n'utilisent pas de clé.
- Sans en-tête, la création n'est pas protégée contre le rejeu (compatibilité avec les clients existants) ; l'application l'envoie toujours.
- Le corps rejoué est celui de la création initiale (ex. `created_at`, effectifs au moment de la création), pas l'état courant de la campagne.
- La migration 006 n'est pas appliquée en production : elle doit l'être explicitement (`npm run survey:migrate`), avec l'autorisation de la direction, avant le déploiement du code qui l'utilise.

## Tests (phase 4.1)
- Backend (`backend/tests/integration/survey-campaign-idempotency.test.ts`, base de test `*_test` uniquement) : rejeu à l'identique (texte de la réponse comparé), une seule trace d'audit, clé enregistrée (compte, opération, empreinte, 72 h), normalisation, rejeu même après retrait du questionnaire, suppression de la campagne ; `IDEMPOTENCY_KEY_REUSED` pour chaque champ (et casse du nom, autre questionnaire) sans rien modifier ; `NAME_TAKEN` conservé (nouvelle clé, nom équivalent, sans clé) ; format de la clé (7 cas invalides, majuscules) ; portée par compte et droits ; 10 requêtes simultanées, contenus concurrents, 5 clés pour un même nom ; expiration (même contenu, nouveau contenu, 6 réclamations simultanées), purge bornée (20 par création, clés valides et campagnes intactes) ; atomicité par injection de pannes (audit, après l'insertion, enregistrement du résultat) ; migration (colonnes, clé primaire, contraintes, cascades, droits du rôle applicatif).
- Frontend (`survey/tests/campaign-idempotency.test.js`, `npm test` dans `survey/`) : génération de la clé, en-tête envoyé par `api.js`, conservation aux nouveaux essais et au rechargement, renouvellement, messages, double soumission, absence de donnée personnelle stockée. `campaign-form.test.js` : signature de l'appel mise à jour.
- E2E navigateur (`survey/e2e/campaign-idempotency.e2e.js`, hors `npm test`, **API locale uniquement**) : la requête atteint réellement le serveur puis la connexion est coupée côté navigateur ; nouvel essai ; même clé ; rejeu signalé ; une seule campagne ; rechargement entre les deux ; vrai conflit de nom ; `IDEMPOTENCY_KEY_REUSED` ; 8 envois simultanés.
- `survey-campaign-model.test.ts` : les listes de migrations appliquées attendent désormais aussi `006_idempotency_keys.sql`.
