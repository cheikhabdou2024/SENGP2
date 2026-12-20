# Pages et fonctions réellement disponibles (état du code, S1)

Objectif : `https://campagne.sengp.co` n'affiche que ce qui fonctionne réellement. Aucune donnée fictive, aucun compte de démonstration, aucun entretien simulé. Ce qui n'est pas opérationnel est masqué ou grisé avec une explication.

## Disponible (relié à l'API du service Survey)

| Page | Rôle | Fonctions réelles |
|---|---|---|
| `connexion.html` | tous | connexion, verrouillage temporaire après échecs (limiteur SQL) |
| `changer-mot-de-passe.html` | tous | changement du mot de passe (obligatoire à la première connexion) |
| `admin.html` | administrateur | « Entretiens soumis » et « Enquêteurs actifs » calculés par l'API, équipes, période |
| `campagnes.html`, `nouvelle-campagne.html`, `detail-campagne.html` | administrateur | liste, création **en brouillon**, détail, objectif d'entretiens |
| `comptes.html`, `nouvel-enqueteur.html`, `profil-enqueteur.html` | administrateur | liste, création, modification, suspension/réactivation, réinitialisation du mot de passe des enquêteurs |
| `superviseurs.html`, `nouveau-superviseur.html`, `profil-superviseur.html` | administrateur | idem pour les superviseurs |
| `supervision.html` | superviseur | liste de son équipe |
| `enqueteur.html` | enquêteur | compteurs et derniers entretiens (réels, vides tant qu'il n'y en a pas) |
| `entretien.html` | enquêteur | questionnaire, consentement, soumission, référence d'effacement (**uniquement si un questionnaire est publié**) |

| Pilotage d'une campagne (détail-campagne → Pilotage) | administrateur | activer, mettre en pause, reprendre, clôturer ; affecter/retirer des enquêteurs ; créer des zones ; avancement par enquêteur (phase 1) |
| Avancement de l'équipe (supervision) | superviseur | enquêteurs de son équipe : fait / objectif, dernière activité |
| Mes campagnes (tableau de bord) | enquêteur | campagnes affectées, objectif, avancement ; choix de la campagne s'il y en a plusieurs |
| Collecte hors ligne (phase 2) | enquêteur | brouillon repris, entretien conservé chiffré sans réseau puis envoyé automatiquement, questionnaire en cache (voir collecte-hors-ligne.md) |
| Contrôle qualité (controle.html) | superviseur (son équipe), administrateur | signalements automatiques, file à contrôler, valider / signaler / rejeter avec motif, indicateurs par enquêteur (phase 3) |
| Résultats (resultats.html, menus Statistiques et Exports) | administrateur (tout + export CSV), superviseur (son équipe) | répartitions par question, croisements, évolution, filtre de zone ; effectifs < 5 masqués ; export CSV pseudonymisé et audité (phase 4, voir resultats-et-exports.md) |
| Conformité (conformite.html) | administrateur | conservation des données (suppression automatique 24 mois après la clôture d'une campagne), dernières suppressions, registre des demandes d'effacement avec délai de 30 jours (phase 7, voir conformite-et-exploitation.md) |
| Questionnaires (questionnaires.html, editeur-questionnaire.html) | administrateur | édition, versions, publication (corps de requête jusqu'à 100 Ko depuis le passage de la règle de taille du pare-feu en comptage) |
| Inviter des comptes (import-comptes.html) | administrateur | import CSV avec aperçu, **40 lignes au plus** par fichier (au-delà, plusieurs fichiers) |
| Notifications (notifications.html) | tous les rôles | liste et cloche dans l'application ; pas de notification push (phase 8) |
| Tableau de bord administrateur (admin.html) | administrateur | entretiens retenus, à contrôler, évolution 30 jours, campagnes avec avancement (phase 4) |

## Désactivé ou masqué, avec explication

| Élément | État affiché | Raison |
|---|---|---|
| « Nouvel entretien » (tableau de bord enquêteur) | grisé + « Aucun questionnaire n'est ouvert pour le moment » tant que l'API répond 404, ou « La collecte n'est pas encore ouverte » tant que la clé d'effacement n'est pas configurée (503 `COLLECTION_DISABLED`, aucune écriture) | le questionnaire V1 n'est publié qu'après validation juridique du consentement et test de la procédure d'effacement (étape G9) |
| Menu Enquêtes et Paramètres | « Bientôt », non cliquable | pas de page ni d'API |
| Notifications push, application Android, intégrations externes | absents | phase 8 (optionnelle) |

## Ce qui n'existe pas et ne sera pas simulé
Aucune donnée d'exemple n'est insérée en base ou dans les pages. Les comptes sont créés par l'administrateur réel (commande `survey:create-admin`, étape G4) ; les entretiens n'existent que s'ils ont été saisis par un enquêteur réel après la publication du questionnaire.
