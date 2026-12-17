# SEN GP Enquête — Feuille de route : architecture, design et phases pour de vraies campagnes

**État de référence :** 16 décembre 2026, branche `integration/sengp-survey-isolated-s1`, service `sengp-survey` en production, questionnaire V1 publié.
**Objectif :** passer d'un outil qui saisit un questionnaire à une **plateforme de campagnes de terrain** : de vraies campagnes planifiées, des enquêteurs affectés, des superviseurs qui pilotent et contrôlent, des résultats exploitables — sans jamais mettre de fausses données dans l'environnement réel.

> Les durées sont des **estimations de ma part** (1 développeur + moi, hors délais de validation légale ou d'achat). Elles servent à ordonner, pas à s'engager.

---

## 1. Constat : où nous en sommes réellement

### 1.1 Ce qui existe (et marche)
| Domaine | État |
|---|---|
| Comptes | 3 rôles (admin, superviseur, enquêteur), création, suspension, réinitialisation, rattachement enquêteur → superviseur, zone en texte libre |
| Sécurité | TLS vérifié, limiteur de connexions en base, WAF, journal d'audit, séparation des rôles SQL, effacement contrôlé avec registre externe |
| Campagnes | création **en brouillon**, liste, détail, objectif global d'entretiens, dates, nom unique |
| Questionnaire | V1 publié, versionné, consentement versionné, logique conditionnelle simple (Q5 → Q6-Q8) |
| Collecte | écran d'entretien (consentement, identité, 14 questions, récapitulatif, envoi idempotent par `client_uuid`, référence d'effacement) |
| Tableaux de bord | compteurs réels (entretiens soumis, enquêteurs actifs) ; le reste affiche « Données indisponibles » |

### 1.2 Ce qui manque pour de « vraies campagnes »
| # | Manque | Conséquence aujourd'hui |
|---|---|---|
| M1 | **Cycle de vie des campagnes** (activer, mettre en pause, clôturer) | seule la campagne V1, activée par une commande d'exploitation ; aucune autre possible |
| M2 | **Affectation** enquêteur ↔ campagne, **zones** structurées, **objectifs** par enquêteur/zone | tout enquêteur actif peut répondre à l'unique campagne ; aucun suivi d'avancement par personne |
| M3 | **Pilotage superviseur** : avancement, relances, qualité | le superviseur voit une liste, rien d'autre |
| M4 | **Contrôle qualité** (valider / signaler / rejeter) | les statuts `valid`, `flagged`, `rejected` existent en base mais **aucune fonction ne les utilise** |
| M5 | **Résultats** : tableaux, distributions, croisements, **exports** | aucun chiffre analytique ; pas d'export |
| M6 | **Collecte hors ligne** réelle (file d'attente locale, brouillons, reprise) | un entretien interrompu par une coupure réseau peut être perdu si l'écran est fermé |
| M7 | **Gestion des questionnaires** (créer une V2, une autre enquête) | le questionnaire est un fichier de code publié par une commande d'exploitation |
| M8 | **Onboarding des comptes** : invitation par e-mail, mot de passe oublié en libre-service, import en masse | l'administrateur invente et transmet chaque mot de passe provisoire |
| M9 | **Notifications** (nouvelle affectation, enquêteur inactif, objectif atteint) | cloche désactivée |
| M10 | **Environnement de formation** | impossible de former sans polluer les vraies données (c'est le blocage que vous venez de constater) |
| M11 | **Conformité d'exploitation** : conservation/purge automatique, registre des demandes d'effacement, analyse d'impact, tests de restauration | procédures écrites, pas encore outillées |
| M12 | **Automatisation des déploiements** | chaque mise en production est manuelle (archive, S3, CodeBuild, App Runner) |

---

## 2. Principes directeurs (non négociables)

1. **Aucune donnée fictive dans l'environnement réel.** Les données de démonstration n'existent que dans un **environnement de formation séparé** (Phase 0), clairement marqué, jamais relié à la production.
2. **Chaque phase se termine par une mise en production utilisable** : on livre des fonctions réelles, pas des écrans vides. Ce qui n'est pas prêt reste masqué.
3. **Séparation des privilèges conservée.** L'application web n'a **jamais** le droit de modifier ou supprimer les données des répondants. Toute nouvelle fonction qui doit « changer un statut » passe par des tables **en ajout seul** (append-only), jamais par un `UPDATE` sur les réponses.
4. **Minimisation des données personnelles.** Identité et contact restent séparés des réponses ; les résultats agrégés appliquent un **seuil minimal d'effectif** (pas de cellule de moins de 5 personnes) ; les exports ne contiennent **ni identité ni contact** par défaut.
5. **Chaque migration est précédée d'un instantané** et testée d'abord en formation puis en local sur PostgreSQL 16.
6. **Compatibilité ascendante** : une version de questionnaire publiée est **immuable** ; une V2 est une nouvelle version, jamais une modification.
7. **Chaque action sensible est auditée** (qui, quoi, quand, sans donnée personnelle dans le journal).

---

## 3. Architecture cible

### 3.1 Vue d'ensemble
```
                         Vercel (frontend statique, PWA)
   Enquêteur ─────┐      campagne.sengp.co         formation.sengp.co (Phase 0)
   Superviseur ───┼──►  ┌───────────────────┐       ┌────────────────────┐
   Administrateur ┘     │ HTML/JS + SW      │       │ idem, données      │
                        │ file d'attente    │       │ SYNTHÉTIQUES       │
                        │ locale (IndexedDB)│       └─────────┬──────────┘
                        └─────────┬─────────┘                 │
                                  │ HTTPS (WAF AWS)           │
                        ┌─────────▼─────────┐       ┌─────────▼──────────┐
                        │ App Runner        │       │ App Runner         │
                        │ sengp-survey      │       │ sengp-survey-      │
                        │ (API Express)     │       │ formation          │
                        └───┬─────┬─────────┘       └─────────┬──────────┘
        e-mail (SES) ◄──────┘     │ VPC privé                  │
        Phase 5                   ▼                            ▼
                        ┌───────────────────┐       ┌────────────────────┐
                        │ RDS PostgreSQL 16 │       │ base SÉPARÉE       │
                        │ sengp_survey      │       │ sengp_survey_      │
                        └───────────────────┘       │ formation (même    │
                        DynamoDB : registre         │ instance RDS, rôles│
                        d'effacement (prod seul)    │ distincts)         │
                                                    └────────────────────┘
```

### 3.2 Modules applicatifs (backend `backend/src/survey/`)
| Module | Responsabilité | État |
|---|---|---|
| `accounts` | comptes, rôles, rattachements | existe → étendu (invitations, zones) |
| `campaigns` | cycle de vie, dates, objectifs | existe (brouillon) → **cycle de vie complet** |
| `assignments` (nouveau) | enquêteur ↔ campagne ↔ zone, quotas | **Phase 1** |
| `zones` (nouveau) | référentiel des zones (hiérarchique) | **Phase 1** |
| `responses` | collecte idempotente | existe → brouillons/synchronisation |
| `reviews` (nouveau) | validation/signalement, en ajout seul | **Phase 3** |
| `quality` (nouveau) | contrôles automatiques à la soumission | **Phase 3** |
| `reporting` (nouveau) | agrégats, seuils, exports | **Phase 4** |
| `notifications` (nouveau) | in-app puis e-mail | **Phase 5** |
| `questionnaires` | stockage, publication, versions | existe (lecture) → **éditeur** (Phase 6) |
| `audit` | journal | existe |
| `erasure` | effacement | existe → registre des demandes (Phase 7) |

### 3.3 Cycle de vie d'une campagne
```
          créer              activer                 clôturer
 (aucune) ─────► BROUILLON ─────────► EN COURS ─────────────► CLÔTURÉE
                    │  ▲                │  ▲                     │
                    │  └── modifier ────┘  │ reprendre           │ (lecture seule,
                    │                      │                     │  exports figés)
                    └─ supprimer           ▼
                       (si aucune         EN PAUSE
                        réponse)          (collecte refusée,
                                           données conservées)
```
**Règles :**
- On **active** seulement si : questionnaire publié rattaché, dates cohérentes, ≥ 1 enquêteur affecté, objectif défini, consentement validé (case de confirmation administrateur, journalisée).
- **Pause** : l'API refuse les nouvelles réponses avec un message clair ; rien n'est perdu côté appareil (la file d'attente garde l'entretien en attente).
- **Clôture** : irréversible ; après clôture, plus d'affectation ni de réponse ; les exports sont figés et datés.
- Aujourd'hui l'index `campaigns_single_active` n'autorise qu'**une** campagne « en cours » : la Phase 1 le remplace par la règle « un enquêteur ne peut être affecté qu'à une campagne en cours *à la fois par zone* » (voir 4.2) afin de permettre plusieurs campagnes parallèles.

### 3.4 Cycle de vie d'une réponse (qualité)
```
 appareil ─ envoi ─► SOUMISE ─ contrôles auto ─► (ok)      ─► À CONTRÔLER ─ superviseur ─► VALIDE
                        │                          └ (alerte) ─► SIGNALÉE ─────────────────► REJETÉE
                        └─ doublon (client_uuid) ─► ignoré (idempotence)
```
Le statut courant d'une réponse n'est **pas** une colonne modifiée : c'est le **dernier événement** de `response_reviews` (en ajout seul). La réponse brute reste intacte et infalsifiable ; l'historique complet de qui a validé/rejeté et pourquoi est conservé.

### 3.5 Modèle de données — ajouts (esquisse)
```sql
-- Référentiel de zones (hiérarchique : région > département > commune/quartier)
CREATE TABLE survey.zones (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id UUID REFERENCES survey.zones(id),
  name VARCHAR(120) NOT NULL, level SMALLINT NOT NULL,
  UNIQUE (parent_id, name));

-- Affectations (qui travaille sur quelle campagne, dans quelle zone, avec quel objectif)
CREATE TABLE survey.campaign_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id UUID NOT NULL REFERENCES survey.campaigns(id),
  investigator_id UUID NOT NULL REFERENCES survey.accounts(id),
  zone_id UUID REFERENCES survey.zones(id),
  target_interviews INTEGER CHECK (target_interviews > 0),
  starts_on DATE, ends_on DATE,
  status VARCHAR(12) NOT NULL DEFAULT 'active' CHECK (status IN ('active','ended')),
  UNIQUE (campaign_id, investigator_id, zone_id));

-- Objectifs par zone (quotas)
CREATE TABLE survey.campaign_quotas (
  campaign_id UUID NOT NULL REFERENCES survey.campaigns(id),
  zone_id UUID NOT NULL REFERENCES survey.zones(id),
  target_interviews INTEGER NOT NULL CHECK (target_interviews > 0),
  PRIMARY KEY (campaign_id, zone_id));

-- Revues de qualité en AJOUT SEUL (jamais d'UPDATE/DELETE pour survey_app)
CREATE TABLE survey.response_reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  response_id UUID NOT NULL REFERENCES survey.responses(id),
  reviewer_id UUID REFERENCES survey.accounts(id), -- NULL = contrôle automatique
  decision VARCHAR(12) NOT NULL CHECK (decision IN ('flagged','valid','rejected')),
  reason_code VARCHAR(40) NOT NULL,                 -- liste fermée (ex. trop_rapide, doublon_probable)
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());

-- Événements de campagne (activation, pause, clôture)
CREATE TABLE survey.campaign_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id UUID NOT NULL REFERENCES survey.campaigns(id),
  actor_id UUID REFERENCES survey.accounts(id),
  event VARCHAR(20) NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());

-- Notifications internes
CREATE TABLE survey.notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES survey.accounts(id),
  kind VARCHAR(40) NOT NULL, payload JSONB NOT NULL DEFAULT '{}',
  read_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());

-- Invitations (jeton à usage unique, stocké sous forme de hachage)
CREATE TABLE survey.invitations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES survey.accounts(id),
  token_hash BYTEA NOT NULL UNIQUE, expires_at TIMESTAMPTZ NOT NULL, used_at TIMESTAMPTZ);
```
Le changement de statut d'une campagne (`campaigns.status`) reste une mise à jour **de l'administrateur** via un rôle SQL dédié (`survey_owner` sous contrôle de l'application, comme aujourd'hui pour les comptes) ; les revues utilisent une table en ajout seul accessible en `INSERT` à `survey_app`.

### 3.6 API — ajouts (préfixe `/api/v1/survey`)
| Phase | Route | Rôle | Fonction |
|---|---|---|---|
| 1 | `POST /campaigns/:id/activate` `/pause` `/resume` `/close` | admin | cycle de vie |
| 1 | `GET/POST /zones`, `PATCH /zones/:id` | admin | référentiel |
| 1 | `GET/POST /campaigns/:id/assignments`, `DELETE …/:aid` | admin | affectations |
| 1 | `GET /campaigns/:id/progress` | admin, superviseur (son équipe) | avancement par enquêteur/zone |
| 1 | `GET /me/campaigns` | enquêteur | ses campagnes et objectifs |
| 2 | `POST /responses/drafts` (idempotent) | enquêteur | brouillons synchronisés |
| 3 | `GET /reviews/queue` · `POST /responses/:id/review` | superviseur, admin | file de contrôle, décision |
| 4 | `GET /campaigns/:id/results` · `GET /campaigns/:id/export` | admin (superviseur : son équipe, agrégé) | résultats, export |
| 5 | `POST /auth/invite/accept` · `POST /auth/forgot` · `POST /auth/reset` | public (jeton) | onboarding, oubli |
| 5 | `GET /notifications` · `PATCH /notifications/:id/read` | tous | notifications |
| 6 | `POST /questionnaires` · `PUT /questionnaires/:id` (brouillon) · `POST /questionnaires/:id/publish` | admin | éditeur |

Toutes les routes réutilisent les garde-fous existants : authentification, permissions par rôle lues dans le code, limiteur, journal d'audit.

---

## 4. Conception (UX) par rôle

### 4.1 Principes
- **Mobile d'abord** (les enquêteurs travaillent sur téléphone, parfois avec un réseau faible) ; tableaux de bord lisibles sur ordinateur pour superviseurs et administrateur.
- **Un seul chemin évident** par écran ; textes en français simple ; statut de synchronisation toujours visible (« 2 entretiens en attente d'envoi »).
- **Rien d'inventé** : un chiffre sans source affiche « Données indisponibles ».

### 4.2 Écrans clés (maquettes textuelles)

**Enquêteur — accueil (Phase 1-2)**
```
┌ Bonjour Moussa ─────────────── ◉ en ligne ┐
│ Campagne : Voyageurs et GP — Dakar-Plateau │
│ Objectif : 20 entretiens   Faits : 12  ▓▓▓▓▓▓░░░░ 60 % │
│ Période : 20 déc. → 10 jan.   Reste : 8   │
│ [ ＋ Nouvel entretien ]                    │
│ ⏳ 1 entretien en attente d'envoi  [Envoyer] │
│ Derniers entretiens : 14:32 ✓  14:10 ✓ … │
└────────────────────────────────────────────┘
```
**Superviseur — équipe (Phase 1, 3)**
```
┌ Équipe Awa Ndiaye — Campagne X ─────────────────┐
│ Enquêteur     Zone      Fait/Obj.   Dernière act. │
│ Moussa Diop   Plateau   12/20  60%  il y a 10 min │
│ Fatou Sow     Médina     3/20  15%  hier  ⚠ relance │
│ À contrôler : 5 entretiens   [Ouvrir la file]     │
│ Signalés auto : 2 (trop rapides)                   │
└────────────────────────────────────────────────────┘
```
**Superviseur — file de contrôle (Phase 3)** : une réponse à la fois, résumé sans identité (âge, durée, destination…), boutons **Valider · Signaler · Rejeter** (+ motif de la liste fermée).
**Administrateur — campagne (Phase 1, 4)** : en-tête d'état (Brouillon/En cours/Pause/Clôturée) avec **le seul bouton d'étape suivante** actif et ses prérequis listés ; onglets *Général · Affectations · Zones/objectifs · Avancement · Qualité · Résultats · Export*.
**Administrateur — comptes (Phase 5)** : import CSV, boutons « Inviter », statut d'invitation (envoyée/acceptée/expirée).

---

## 5. Phases d'implémentation

Chaque phase suit le même **cycle de livraison** : développement et tests en local → migration testée sur PostgreSQL 16 → déploiement et essai en **formation** (dès la Phase 0) → instantané RDS → déploiement production (votre autorisation) → vérification → mise à jour du guide.

### Phase 0 — Environnement de formation et automatisation (≈ 1 à 1,5 semaine)
**But :** pouvoir former, tester et démontrer **sans toucher aux vraies données** ; fiabiliser les livraisons.
- Base `sengp_survey_formation` sur la **même instance RDS** (rôles et mots de passe distincts) — coût marginal quasi nul — ; second service App Runner `sengp-survey-formation` ; projet Vercel `sengp-survey-formation` sur un domaine dédié (par ex. `formation.sengp.co`).
- Bandeau permanent « **ENVIRONNEMENT DE FORMATION — DONNÉES FICTIVES** » ; refus technique d'activer cet environnement avec les secrets de production ; domaine non indexable.
- Jeu de données **synthétique** généré par script (comptes `*@formation.invalid`, entretiens simulés étiquetés), rejouable, rechargeable en un clic avant chaque session.
- Pipeline de déploiement automatisé (CodeBuild/script) : archive vérifiée → images A/B → déploiement formation → déploiement production **sur approbation**. Fin de la procédure manuelle.
- Alerte budgétaire AWS.
**Critères d'acceptation :** une session de formation complète (création de comptes, entretiens, supervision) se déroule en formation sans aucune écriture en production ; un déploiement formation se fait en une commande.
**Coût indicatif :** service App Runner supplémentaire (petit gabarit) ≈ 5 à 15 USD/mois ; Vercel gratuit/inclus.
**Décision requise :** accord explicite pour ce **jeu de données fictif en formation uniquement** (cela ne contredit pas la règle « aucune donnée fictive en production »).

### Phase 1 — Campagnes réelles : cycle de vie, zones, affectations, objectifs (≈ 2 semaines)
**But :** M1, M2 et la moitié de M3. C'est la phase qui rend une « vraie campagne » possible.
- Migrations : `zones`, `campaign_assignments`, `campaign_quotas`, `campaign_events` ; remplacement de l'index « une seule campagne active » ; contrôles en base (dates, objectifs positifs).
- API : activer / mettre en pause / reprendre / clôturer avec prérequis vérifiés et événements audités ; CRUD zones ; affectations ; `progress` ; `GET /me/campaigns`.
- Collecte : un enquêteur ne peut répondre **que** pour une campagne **en cours** à laquelle il est affecté ; sinon message explicite (« Aucune campagne ne vous est affectée »).
- UI admin : détail de campagne avec onglets Général/Affectations/Objectifs/Avancement et bouton d'étape unique ; UI enquêteur : accueil avec campagne, objectif, progression ; UI superviseur : tableau d'avancement de l'équipe.
- Remplacement de la zone « texte libre » par une liste du référentiel (migration des zones saisies).
**Critères d'acceptation :** créer une campagne, affecter 3 enquêteurs avec objectifs, l'activer, saisir des entretiens (en formation), voir l'avancement correct côté superviseur, mettre en pause (la collecte est refusée proprement), clôturer ; tests d'intégration couvrant les transitions interdites et l'isolation entre équipes.

### Phase 2 — Collecte terrain robuste, hors ligne (≈ 2 à 3 semaines)
**But :** M6. Aucun entretien perdu, même sans réseau.
- File d'attente locale (IndexedDB) : chaque entretien terminé est écrit **localement avant** l'envoi ; envoi automatique dès le retour du réseau ; reprise après fermeture de l'application ; reprise idempotente (déjà garantie côté serveur par `client_uuid`).
- Brouillon en cours d'entretien (reprise si l'application est rechargée).
- Indicateur de synchronisation permanent ; écran « entretiens en attente » avec renvoi manuel.
- Mise en cache du questionnaire et du consentement pour l'usage hors ligne (service worker déjà en place, à étendre) ; contrôle de version du questionnaire à la reconnexion.
- Gestion des conflits : questionnaire changé de version pendant l'attente → l'entretien est envoyé avec la version d'origine.
- Sécurité locale : pas de stockage de mot de passe ; données locales supprimées après confirmation serveur ; verrouillage à la déconnexion.
**Critères d'acceptation :** tests manuels en mode avion (10 entretiens hors ligne puis synchronisation) ; tests automatisés du client (file d'attente, reprise, doublons) ; zéro doublon ni perte constatés.

### Phase 3 — Qualité des données et revue par les superviseurs (≈ 2 semaines)
**But :** M4 et la fin de M3.
- Contrôles automatiques à la soumission (écrits dans `response_reviews`) : durée trop courte (< seuil configurable), réponses « en ligne droite », tous « Passer », doublon probable (même identité + même campagne sur 24 h, comparé par empreinte, sans exposer l'identité), horaires improbables.
- File de contrôle du superviseur (son équipe seulement) ; décision Valider/Signaler/Rejeter + motif ; l'administrateur peut contrôler toute l'équipe.
- Indicateurs par enquêteur : taux de signalement, durée moyenne, taux de « Passer ».
- Les statuts `valid/flagged/rejected` deviennent le **dernier événement** de revue (lecture), sans modifier `responses`.
- Accord du consentement : un rejet n'efface pas la donnée (l'effacement reste la procédure dédiée).
**Critères d'acceptation :** un entretien « trop rapide » est signalé automatiquement ; un superviseur ne peut pas voir ni contrôler l'équipe d'un autre ; l'historique d'une réponse montre qui a décidé quoi ; tests d'autorisation.

### Phase 4 — Résultats, tableaux de bord et exports (≈ 2 semaines)
**But :** M5. Les « Données indisponibles » deviennent de vrais chiffres.
- Rôle SQL de **lecture seule** `survey_reporting` (aucun accès à l'identité ni aux contacts).
- Agrégats par question (répartitions), croisements prévus (âge × intérêt, destination × fréquence…), évolution dans le temps, avancement par zone ; **seuil de confidentialité** (cellules < 5 masquées).
- Distinction **réponses valides** (revues) / toutes soumises.
- Export CSV de la campagne (pseudonymisé : identifiant de réponse interne, pas de nom ni contact), horodaté, **audité** ; accès administrateur seulement ; export figé à la clôture.
- Tableaux de bord admin et superviseur (équipe) avec graphiques réels.
**Critères d'acceptation :** les chiffres d'un jeu de formation recalculés à la main correspondent ; aucune cellule < 5 n'est exposée ; l'export ne contient aucune donnée d'identité (test automatisé sur le schéma de sortie) ; chaque export laisse une ligne d'audit.

### Phase 5 — Comptes, onboarding et notifications (≈ 2 semaines)
**But :** M8 et M9.
- Amazon SES (domaine vérifié, SPF/DKIM) ; invitations par lien à usage unique (expiration 72 h) : l'utilisateur **choisit lui-même** son mot de passe — fin des mots de passe provisoires communiqués à la main.
- Mot de passe oublié en libre-service ; limitation et messages neutres (pas d'énumération de comptes).
- **Authentification à deux facteurs (TOTP)** obligatoire pour les administrateurs ; recommandée pour les superviseurs.
- Import CSV de comptes (aperçu, validation, rapport d'erreurs).
- Notifications internes (nouvelle affectation, objectif atteint, enquêteur inactif depuis N jours, entretiens à contrôler) puis e-mail optionnel ; la cloche s'active.
**Critères d'acceptation :** inviter 10 comptes par import, tous acceptent sans intervention ; reprise d'accès sans administrateur ; un administrateur sans second facteur ne peut pas se connecter ; aucune énumération d'e-mails possible.
**Coût indicatif :** SES quasi nul à ce volume.

### Phase 6 — Gestion des questionnaires et campagnes multiples (≈ 2 semaines)
**But :** M7. Pouvoir lancer une **autre** enquête sans passer par une commande d'exploitation.
- Éditeur de questionnaire (brouillon → publié → retiré) : sections, types (choix unique/multiple, texte court, nombre), obligatoire/facultatif/sensible, logique conditionnelle, aperçu, **validation de schéma** ; publication = version **immuable**.
- Gestion des **versions de consentement** (texte versionné, case de validation juridique obligatoire pour publier, journalisée).
- Multilingue (français ; wolof et autres en option) : langue de l'entretien enregistrée (`language` existe déjà).
- Réutilisation d'un questionnaire publié pour une nouvelle campagne (déjà supporté par la migration 005).
- Bibliothèque de modèles de questions.
**Critères d'acceptation :** créer, publier et utiliser une V2 sans toucher au code ; une version publiée ne peut plus être modifiée ; deux campagnes parallèles avec des questionnaires différents fonctionnent sans interférence.

### Phase 7 — Conformité, exploitation et passage à l'échelle (≈ 1,5 à 2 semaines)
**But :** M11 et robustesse.
- **Conservation automatique** : tâche planifiée supprimant (par la procédure d'effacement) ce qui dépasse `retention_until`.
- **Registre des demandes d'effacement** dans l'interface administrateur (réception, vérification d'identité, exécution, confirmation) en lien avec la procédure contrôlée.
- Analyse d'impact (AIPD/DPIA) et registre de traitement rédigés ; mentions d'information.
- **Test de restauration** documenté (instantané → base de test) ; objectifs RPO/RTO écrits ; alerte sur sauvegarde manquante.
- Test de charge (jeu synthétique en formation) : 200 enquêteurs simultanés ; réglage des tailles d'instance et des limites.
- Test d'intrusion externe ou revue de sécurité indépendante ; correction des constats.
- Tableaux de bord CloudWatch (erreurs, latence, connexions, files de synchronisation) et astreinte légère.
- Migration du SDK AWS v2 → v3 (adaptateur DynamoDB), mise à niveau PostgreSQL 16 → 18 testée en formation avant tout changement.
**Critères d'acceptation :** restauration réussie et chronométrée ; test de charge dans les objectifs ; aucun constat critique ouvert.

### Phase 8 — Option : application mobile et extensions (à cadrer)
Enveloppe Android (Trusted Web Activity) pour le Play Store si la PWA ne suffit pas (notifications push, installation) ; synchronisation d'arrière-plan ; mode kiosque ; cartes de zones (sans position précise individuelle) ; intégrations (export vers l'outil d'analyse de votre choix). À décider après la Phase 4 selon les retours du terrain.

---

## 6. Calendrier proposé

| Semaines | Phase | Résultat visible |
|---|---|---|
| 1–1,5 | **0** Formation + déploiement automatisé | on peut former sans risque |
| 2,5–4,5 | **1** Campagnes, zones, affectations | **première vraie campagne pilotable** |
| 4,5–7,5 | **2** Collecte hors ligne | plus aucun entretien perdu |
| 7,5–9,5 | **3** Qualité et revue | données fiables, superviseurs utiles |
| 9,5–11,5 | **4** Résultats et exports | de vrais chiffres |
| 11,5–13,5 | **5** Onboarding et notifications | déploiement à 50+ comptes sans friction |
| 13,5–15,5 | **6** Questionnaires | nouvelles enquêtes en autonomie |
| 15,5–17,5 | **7** Conformité et échelle | prêt pour un volume important |
| après | **8** Options | selon les besoins |

**Jalon « première vraie campagne » = fin de la Phase 1 (~4,5 semaines)** ; **jalon « campagne de référence complète » = fin de la Phase 4 (~11,5 semaines)**. Phases 2 et 3 peuvent se chevaucher en partie (équipes distinctes du code) ; la Phase 5 peut démarrer en parallèle de la Phase 3 si l'accord SES est obtenu tôt.

---

## 7. Stratégie de test et de livraison
- **Tests automatisés** : unitaires et d'intégration PostgreSQL 16 (déjà ~560 tests Survey) ; chaque phase ajoute ses propres tests d'autorisation (isolation entre équipes, transitions interdites, absence de fuite d'identité).
- **Tests de non-régression de sécurité** : `survey:check-isolation` étendu aux nouvelles tables ; garde « aucun UPDATE/DELETE de `survey_app` sur les données de répondants » rendu permanent.
- **Essai en formation** avant toute production ; **instantané RDS** avant chaque migration ; **retour arrière** documenté par phase (images précédentes conservées, migrations additives uniquement — pas de suppression de colonne dans la même version).
- **Déploiement progressif** : 2 à 3 enquêteurs pilotes avant ouverture générale à chaque phase qui touche la collecte.
- **Mise à jour documentaire à chaque phase** : guide de prise en main, runbook, rapport de tests.

## 8. Risques principaux et réponses
| Risque | Réponse |
|---|---|
| Collecte perdue en zone sans réseau | Phase 2 prioritaire pour le terrain ; en attendant, consigne « terminer l'entretien puis envoyer dès que le réseau revient » |
| Fuite de données personnelles par un export ou un tableau | rôle de lecture sans identité, seuil de 5, export audité et pseudonymisé, tests automatiques sur le schéma d'export |
| Qualité insuffisante des entretiens | Phase 3 (contrôles + revue) avant toute exploitation statistique |
| Dérive des coûts AWS | alerte budgétaire (Phase 0), gabarits minimaux, arrêt possible de l'environnement de formation hors session |
| Complexité de l'éditeur de questionnaire | éditeur volontairement limité (types fermés) ; questionnaires complexes restent livrés par l'équipe technique |
| Surcharge de la base commune (formation + production) | instance RDS commune acceptable au départ ; séparation en instance dédiée si la charge de formation devient notable |
| Dépendance à une seule personne pour l'exploitation | Phase 7 : runbooks, astreinte, tests de restauration, accès d'urgence documenté |

## 9. Décisions dont j'ai besoin de vous
1. **Environnement de formation avec données fictives** (Phase 0), strictement séparé : oui/non ? *(recommandé : oui)*
2. **Plusieurs campagnes en parallèle** dès la Phase 1, ou une seule à la fois au début ? *(recommandé : plusieurs, avec affectations, car le coût supplémentaire est faible)*
3. **Hiérarchie des zones** : quelles régions/communes couvrez-vous au départ ? (je peux proposer un référentiel Sénégal à valider)
4. **Seuils de qualité** : durée minimale d'un entretien (suggestion : 60 secondes) et seuil d'inactivité (suggestion : 3 jours).
5. **E-mails d'invitation** : domaine d'envoi et adresse expéditrice (par ex. `no-reply@sengp.co`) à configurer sur SES (Phase 5).
6. **Langues** d'entretien au-delà du français (wolof ?) pour la Phase 6.
7. **Application mobile native** : utile ou la PWA suffit-elle ? (à trancher après la Phase 4).

## 10. Ce que je fais dès maintenant (sans attendre)
- Phase 1, partie code **locale** : migrations, API de cycle de vie, zones, affectations, avancement, avec tests PostgreSQL 16 — aucun impact sur la production tant que rien n'est déployé.
- Préparation de la Phase 0 (scripts de données synthétiques, bandeau de formation, pipeline).
- Aucune ressource AWS nouvelle ni déploiement sans votre feu vert explicite sur la décision 1 (formation) et sur chaque mise en production.
