# Environnement de formation et pilotage des campagnes (phases 0 et 1)

**Écrit pour :** la personne qui forme les équipes et administre la plateforme.
**Mis à jour :** 16 décembre 2026.

## 1. L'environnement de formation
| | Production | Formation |
|---|---|---|
| Site | https://campagne.sengp.co | https://formation.sengp.co (bandeau rouge « ENVIRONNEMENT DE FORMATION — DONNÉES FICTIVES ») |
| Base de données | `sengp_survey` (instance `sengp-survey-db`) | `sengp_survey_formation` (instance **séparée** `sengp-survey-formation-db`) |
| Service | `sengp-survey` | `sengp-survey-formation` |
| Secrets | `sengp/survey/prod/*` | `sengp/survey/formation/*` (le rôle du service de formation n'a **aucun** droit sur les secrets de production) |
| Données | réelles uniquement | **synthétiques** uniquement |

Gardes techniques : le service refuse de démarrer si le nom de la base ne correspond pas à son environnement (`SURVEY_ENV`) ; l'origine autorisée par CORS dépend de l'environnement (`formation.sengp.co` ne peut pas appeler la production et inversement) ; le script de données ne se connecte qu'avec `admin@formation.invalid`, adresse inexistante en production.

### Comptes de formation (fictifs)
Les **mots de passe ne sont pas consignés dans le dépôt** : ils sont communiqués directement à la personne qui anime la formation.

| Rôle | Identifiant | État du mot de passe |
|---|---|---|
| Administrateur | `admin@formation.invalid` | définitif |
| Superviseurs (2) | `superviseur1@formation.invalid`, `superviseur2@formation.invalid` | **provisoire** : changement exigé à la première connexion (sert d'exercice) |
| Enquêteurs (6) | `enqueteur1@formation.invalid` … `enqueteur6@formation.invalid` | définitif |

Contenu préchargé : 5 zones (Dakar > Plateau, Médina, Parcelles Assainies ; Thiès), une campagne « Formation — Enquête voyageurs (simulation) » **en cours** avec 6 enquêteurs affectés, des objectifs par zone et **48 entretiens simulés** (noms suivis de « (formation) »), et une campagne « Formation — Campagne à piloter (exercice) » **en brouillon** pour s'exercer.

### Remettre la formation à zéro avant une session
Opérations d'exploitation (accès temporaire à la base de formation, comme en production) : `npm run survey:reset-formation` (refuse de s'exécuter hors formation), puis `survey:create-admin`, `survey:seed-questionnaire -- --ledger-table sengp-survey-erasure-ledger`, puis `node survey/scripts/seed-formation.js` (variables `FORMATION_API`, `FORMATION_ADMIN_PASSWORD`, `FORMATION_ADMIN_NEW_PASSWORD`, `FORMATION_USER_PASSWORD`, `FORMATION_USER_FINAL_PASSWORD`). Durée ≈ 5 minutes.

### Exercices proposés
1. **Enquêteur** : se connecter, lire « Mes campagnes » (objectif, avancement), faire un entretien complet et noter la référence d'effacement (données fictives : l'entraînement est autorisé ici).
2. **Superviseur** : première connexion (mot de passe à changer), page Supervision : avancement de l'équipe par enquêteur, dernière activité.
3. **Administrateur** : ouvrir la campagne « à piloter » → **Affecter** deux enquêteurs avec un objectif → **Activer** (la liste des prérequis manquants s'affiche tant que ce n'est pas prêt) → **Mettre en pause** (un enquêteur voit alors « campagne en pause ») → **Reprendre** → **Clôturer**.
4. Créer un nouvel enquêteur, le rattacher à un superviseur, l'affecter à la campagne en cours.
5. **Contrôle qualité** (superviseur 1 ou 2, ou administrateur) : ouvrir « Contrôle qualité » ; les entretiens signalés d'office (trop courts, réponses en ligne droite, doublon) sont en tête de file. Ouvrir un entretien, le **valider**, en **signaler** un autre, **rejeter** un troisième et constater que l'avancement de l'enquêteur baisse ; puis le rétablir en le validant. Voir `controle-qualité` : docs/survey/controle-qualite.md.

## 2. Pilotage des campagnes (production et formation)
Cycle de vie : **Brouillon → En cours ⇄ En pause → Terminée** (définitif). Les transitions sont aussi imposées par la base de données.

**Activer** exige : questionnaire publié associé, dates de début/fin valides (fin non passée), objectif d'entretiens, au moins un enquêteur actif affecté, confirmation que le consentement est validé (case à cocher, journalisée), collecte ouverte sur le service. La réponse liste tout ce qui manque.

**Affectations** : un enquêteur ne peut enregistrer d'entretien que dans une campagne **en cours** à laquelle il est **affecté** et **dans sa période**. Sinon : message clair, rien n'est écrit. Retirer une affectation coupe l'accès ; la rouvrir le rétablit.

**Plusieurs campagnes en parallèle** : un enquêteur affecté à plusieurs campagnes choisit celle de l'entretien depuis son tableau de bord.

**Avancement** : l'administrateur voit tous les enquêteurs et l'avancement par zone ; un superviseur ne voit que les enquêteurs rattachés à lui.

### Point d'attention à la mise en service (production)
La campagne V1 existante est « en cours » mais **personne n'y est affecté** : tant que l'administrateur n'a pas affecté les enquêteurs (page de détail de la campagne → *Pilotage*), aucun entretien ne peut être enregistré. C'est voulu.
