# Tableau d'avancement de SEN GP Survey

État au 20/12/2026. Légende : ✅ complet et en production · 🟡 fonctionne mais partiel · ⏳ pas encore fait · ✖ abandonné.

Aucune donnée fictive en production. La formation (`https://formation.sengp.co`) contient seulement des données synthétiques.

## 1. Avancement par page

| Page | Statut | Ce qui marche | Ce qui manque |
|---|---|---|---|
| `connexion`, `changer-mot-de-passe`, `mot-de-passe-oublie`, `activer`, `securite` | ✅ | connexion, blocage temporaire après échecs, activation de compte, mot de passe oublié, double authentification (2FA) administrateur | activer la 2FA à la prochaine connexion administrateur en production ; décision en attente sur la règle de verrouillage |
| `admin` (tableau de bord) | ✅ | entretiens retenus, à contrôler, évolution sur 30 jours, avancement des campagnes | rien |
| `campagnes`, `nouvelle-campagne`, `detail-campagne` | ✅ | création, activation, pause, reprise, clôture, zones, affectations, avancement par enquêteur | rien |
| `questionnaires`, `editeur-questionnaire` | ✅ | édition, versions, publication ; enregistrement d'un questionnaire de 16,7 Ko vérifié en formation le 20/12/2026 (200, pare-feu en comptage) | le questionnaire V1 n'est pas publié en production (attend la validation juridique du consentement) |
| `comptes`, `nouvel-enqueteur`, `profil-enqueteur`, `superviseurs`, `nouveau-superviseur`, `profil-superviseur` | ✅ | création, modification, suspension, réactivation, réinitialisation | rien |
| `import-comptes` | 🟡 | import CSV avec aperçu ligne par ligne | 40 lignes au plus par fichier (le chiffrement des mots de passe est lent sur l'instance actuelle) |
| `enqueteur` (tableau de bord enquêteur) | ✅ | mes campagnes, compteurs, derniers entretiens | enquêteurs à affecter à la campagne V1 |
| `entretien` | 🟡 | questionnaire, consentement, soumission, mode hors ligne chiffré, référence d'effacement | collecte réelle fermée tant que le consentement n'est pas validé juridiquement et que le questionnaire V1 n'est pas publié |
| `supervision` | ✅ | équipe et avancement | rien |
| `controle` | ✅ | signalements automatiques, validation, signalement, rejet avec motif | rien |
| `resultats` (Statistiques, Exports) | ✅ | répartitions, croisements, évolution, export CSV pseudonymisé et audité ; effectifs inférieurs à 5 masqués | rien |
| `notifications` | ✅ | liste et cloche dans l'application (affectation, objectif atteint, entretien signalé, conservation) | pas de notification push (non retenue) |
| `conformite` | 🟡 | suppression automatique 24 mois après la clôture, registre des demandes d'effacement (délai de 30 jours) | registre des traitements et AIPD à valider juridiquement ; transfert hors Sénégal à valider ; e-mail d'alerte à confirmer |
| Menu « Paramètres » | ✅ | mène à la page Sécurité (mot de passe, double authentification) | — |
| Menu « Enquêtes » | ✖ | retiré : une enquête se crée comme une **campagne** (avec son questionnaire) | — |
| Application Android | ✖ | — | non retenue (décision du 20/12/2026) |
| Notifications push, intégrations externes | ⏳ | — | optionnel, non planifié |

## 2. Avancement par phase de la feuille de route

| Phase | Contenu | Statut |
|---|---|---|
| 0 à 3 | base, pilotage des campagnes, collecte hors ligne, contrôle qualité | ✅ |
| 4 | résultats et exports | ✅ |
| 5 | comptes, invitations, mot de passe oublié, 2FA, notifications internes | ✅ |
| 6 | exploitation (alarmes, tableau de bord, journaux, pare-feu) | ✅ |
| 7 | conformité, conservation 24 mois, effacement, revue de sécurité, test de charge, PostgreSQL 18 | ✅ |
| 8 | Android, push, intégrations | ✖ / ⏳ (voir ci-dessus) |

## 3. Reste à faire

Actions de votre côté :
- confirmer l'abonnement e-mail aux alertes (`sengp-survey-alerts`) : nouvelle invitation envoyée le 20/12/2026 (l'ancienne avait expiré) ;
- (SES : rien à faire, accès production accordé et domaine vérifié, vérifié le 20/12/2026) ;
- activer la 2FA administrateur à la prochaine connexion en production ;
- affecter les enquêteurs à la campagne V1 ;
- faire valider juridiquement le consentement, le registre des traitements, l'AIPD et le transfert hors Sénégal.

Fait le 20/12/2026 : production à **2 instances minimum** (3 au plus ; configuration d'échelle révision 2). La formation reste à 1 instance.

Verrouillage des comptes : migration 017 (blocage par couple e-mail + adresse, plafond global de 50 échecs par e-mail) **déployée le 20/12/2026** en formation (6e échec = 429, connexion de l'administrateur toujours possible) et en production (17 migrations, isolation validée, aucune alarme).

Décisions en attente :

Côté technique, sans urgence :
- remettre la formation à zéro avant la prochaine formation (comptes de charge et d'import à supprimer) ;
- exécuter `ANALYZE` sur la base de production après PostgreSQL 18 quand elle contiendra des données.

## 4. Formation : ce qui est vérifié (20/12/2026)

La formation (`https://formation.sengp.co`, données fictives) a été remise à zéro et rechargée. Le cycle complet a été exécuté sur l'environnement réel, avec des comptes distincts, chacun avec son mot de passe provisoire :

- l'administrateur crée un superviseur et un enquêteur avec leurs propres identifiants ;
- il crée un questionnaire (copie du modèle), le modifie, le publie (consentement confirmé), crée une campagne, affecte l'enquêteur et l'active ;
- l'enquêteur change son mot de passe à la première connexion, reçoit le questionnaire de sa campagne, enregistre un entretien et reçoit sa notification ;
- le superviseur change son mot de passe, voit l'avancement et **seulement** les comptes de son équipe ; il ne peut pas créer de compte ;
- l'enquêteur ne peut pas créer de campagne ; l'administrateur voit les résultats ;
- en navigateur réel : 20 contrôles sur 20 (connexion et pages par rôle, changement de mot de passe imposé, redirection hors des pages interdites, aucune violation de sécurité de contenu).
