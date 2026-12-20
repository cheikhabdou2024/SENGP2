# SEN GP Enquête — Guide de prise en main de la première semaine

**Pour :** la personne qui forme les enquêteurs, les superviseurs et l'administrateur.
**Site :** https://campagne.sengp.co (page de connexion : `/connexion.html`).
**Questionnaire en service :** « Enquête voyageurs et stratégie de mobilisation des GP » (version 1, 14 questions, 3 à 5 minutes, consentement V1).

---

## 0. À lire avant de former quiconque

> **Mise à jour du 16 décembre 2026 :** un environnement de **formation** existe (https://formation.sengp.co, bandeau rouge, données fictives). **Toute l'initiation (entretiens d'essai compris) se fait là-bas** : voir `formation-et-campagnes.md`. La règle ci-dessous reste valable pour le site réel campagne.sengp.co. Sur le site réel, un enquêteur ne peut d'ailleurs enregistrer d'entretien que dans une campagne **en cours** à laquelle l'administrateur l'a **affecté**.

### 0.1 La règle d'or : pas d'entretien d'essai sur le site réel
Le site est la **vraie** base de données. Un entretien saisi « pour s'entraîner » devient une vraie réponse : il fausse les chiffres, il contient un faux prénom/nom, et **personne ne peut le supprimer depuis l'application** (seule une procédure d'effacement contrôlée, réservée à l'exploitation, le permet).

Donc, pendant la formation :
- on s'entraîne sur **papier** (script de la section 3.4) et en **jeu de rôle oral** ;
- on explore l'application **sans valider d'entretien** : se connecter, ouvrir le tableau de bord, ouvrir l'écran d'entretien, lire le consentement, avancer dans les questions, puis **quitter sans envoyer** ;
- le premier **vrai** entretien se fait avec un **vrai** voyageur, avec le superviseur à côté.

> Ne cochez jamais « La personne interrogée accepte de participer… » pour tester, et n'allez jamais jusqu'à « Envoyer » sans une vraie personne en face de vous.

### 0.2 Ce que l'application fait… et ne fait pas (état réel)
| Disponible | Pas encore disponible (affiché grisé ou « Bientôt ») |
|---|---|
| Connexion, changement de mot de passe | Statistiques détaillées, graphiques par âge/intérêt (« Données indisponibles ») |
| Administrateur : créer/modifier/suspendre superviseurs et enquêteurs, réinitialiser un mot de passe, voir les compteurs | Exports de données |
| Administrateur : créer une campagne **en brouillon** | Activer ou clôturer une campagne depuis le site |
| Superviseur : voir son équipe | Notifications (cloche) |
| Enquêteur : passer l'entretien, voir ses compteurs et ses derniers entretiens | Menus Enquêtes, Questionnaires, Statistiques, Paramètres |

Ce qui est grisé n'est **pas en panne** : c'est volontairement masqué tant que la fonction n'existe pas. Ne promettez pas aux équipes des fonctions « Bientôt ».

### 0.3 Les trois rôles
| Rôle | Ce qu'il voit | Ce qu'il fait |
|---|---|---|
| **Enquêteur** | uniquement ses propres entretiens | réalise les entretiens |
| **Superviseur** | les enquêteurs rattachés à lui | suit son équipe, accompagne, contrôle la régularité |
| **Administrateur** | tout | crée les comptes, suit l'ensemble, traite les incidents d'accès |

### 0.4 Règles de sécurité à répéter à tout le monde
1. **Un compte = une personne.** Pas de partage d'identifiants, même entre collègues.
2. Mot de passe d'**au moins 10 caractères**. Il est **provisoire** à la première connexion : le site oblige à le changer.
3. Après **5 échecs de connexion depuis la même adresse**, la connexion est bloquée temporairement pour cette adresse (une autre adresse n'est pas bloquée) (message « Compte verrouillé temporairement. Réessayez dans quelques minutes. »). **Attendre** ; ne pas multiplier les essais.
4. La session dure **12 heures** ; ensuite il faut se reconnecter.
5. Se **déconnecter** sur un téléphone ou un ordinateur partagé (menu en haut à droite → Déconnexion).
6. On ne **photographie** pas et on ne **recopie** pas les données des personnes interrogées en dehors de l'application.

---

## 1. Plan de la semaine (proposition)

| Jour | Qui | Objectif | Durée |
|---|---|---|---|
| **J0 (veille)** | Administrateur | Créer les comptes (superviseurs d'abord, puis enquêteurs). Préparer les mots de passe provisoires. Imprimer le script papier et les fiches de la section 6. | 1 h |
| **J1** | Admin + superviseurs, puis enquêteurs | Formation (modules A, B, C ci-dessous). Première connexion de chacun. Jeu de rôle papier. | 2 h + 2 h |
| **J2** | 2 à 3 enquêteurs « pilotes » + leur superviseur | **Premiers vrais entretiens**, superviseur à côté. Objectif suggéré : 3 à 5 entretiens par pilote. | demi-journée |
| **J3** | Admin + superviseurs | Débrief du pilote : blocages, questions mal comprises, incidents. Contrôle technique (section 5.4). | 1 h |
| **J4** | Tous les enquêteurs | Ouverture à toute l'équipe, avec rappel des règles. | journée |
| **J5** | Admin + superviseurs | Bilan de semaine : compteurs, incidents, décisions pour la semaine 2. | 1 h |

> Les nombres d'entretiens sont des suggestions de départ, pas des obligations du système. Ajustez selon vos effectifs.

---

## 2. Module A — Administrateur (vous)

### 2.1 Première connexion et mot de passe
1. Ouvrez `https://campagne.sengp.co/connexion.html`, entrez votre e-mail et votre mot de passe.
2. Vous arrivez sur **changer-mot-de-passe** : choisissez un nouveau mot de passe (10 caractères au moins), différent du provisoire.
3. Vous accédez ensuite au **tableau de bord administrateur**.

**Exemple de mot de passe correct :** une phrase, par exemple `Dakar-Matin-2026!Thies` (longue, facile à retenir, pas un mot du dictionnaire seul). Évitez `12345678` ou le prénom.

### 2.2 Ce que montre le tableau de bord administrateur
- **Entretiens soumis** : nombre total d'entretiens enregistrés (vrai compteur calculé par le serveur).
- **Enquêteurs actifs** : comptes d'enquêteurs actifs.
- Équipes et période : filtres de lecture.
- **Entretiens retenus** et **À contrôler** : vrais compteurs (les entretiens rejetés au contrôle qualité ne sont pas retenus).
- **Évolution sur 30 jours** et **tableau des campagnes** (retenus / objectif) : calculés par le serveur ; le lien « Résultats » ouvre le détail par question.
- Les menus **Statistiques** et **Exports** ouvrent la page Résultats : répartitions par question, croisements, export CSV pseudonymisé (voir `resultats-et-exports.md`). Les cases de **moins de 5 personnes sont masquées** : c'est volontaire.

Au démarrage, tout est à **0** : c'est la preuve qu'il n'y a aucune donnée fictive.

### 2.3 Créer un superviseur (à faire avant les enquêteurs)
Menu **Superviseurs → Nouveau superviseur**. Renseignez : prénom, nom, e-mail, mot de passe provisoire (10 caractères au moins), zone (facultative).

**Exemple :**
| Champ | Valeur |
|---|---|
| Prénom / Nom | Awa / Ndiaye |
| E-mail | awa.ndiaye@votre-domaine.sn |
| Zone | Dakar-Plateau |
| Mot de passe provisoire | Provisoire-Awa-0412 |

> Aucun e-mail n'est envoyé automatiquement : **vous** communiquez le mot de passe provisoire à la personne, de vive voix ou par un canal privé (jamais dans un groupe).

### 2.4 Créer un enquêteur et le rattacher à un superviseur
Menu **Comptes → Nouvel enquêteur**. Champs : prénom, nom, e-mail, mot de passe provisoire, **superviseur** (liste déroulante), zone (facultative ; les zones déjà utilisées sont proposées).

**Exemple :**
| Champ | Valeur |
|---|---|
| Prénom / Nom | Moussa / Diop |
| E-mail | moussa.diop@votre-domaine.sn |
| Superviseur | Awa Ndiaye |
| Zone | Dakar-Plateau |

Le rattachement détermine **qui voit quoi** : Awa verra Moussa dans son équipe. Vérifiez-le à la création.

### 2.5 Gérer un compte (cas courants)
| Situation | Action |
|---|---|
| Un enquêteur a oublié son mot de passe | Profil de l'enquêteur → **Réinitialiser** : vous saisissez un nouveau mot de passe provisoire (10 caractères au moins), ses sessions sont fermées, il devra en définir un nouveau à sa prochaine connexion. Aucun message n'est envoyé : transmettez-le en privé. |
| Un enquêteur quitte l'équipe | Profil → **Suspendre**. Le compte ne peut plus se connecter ; ses entretiens passés restent. |
| Il revient | Profil → **Réactiver**. |
| Changer de superviseur / de zone | Profil → modifier → enregistrer. |
| Vous voulez retirer le dernier administrateur | **Impossible** : le système refuse de suspendre ou rétrograder le dernier administrateur actif (protection voulue). |

### 2.6 Campagnes (semaine 1 : ne rien changer)
La campagne du questionnaire V1 est **déjà active** : c'est elle qui alimente les entretiens. Le menu Campagnes sert à **lister** et à créer des campagnes **en brouillon**. L'activation depuis le site n'existe pas encore (« L'activation des campagnes n'est pas encore disponible »). **Ne créez pas de campagne en semaine 1** : cela n'apporte rien et prête à confusion.

### 2.7 Votre routine quotidienne (10 minutes)
1. Tableau de bord : **Entretiens soumis** progresse-t-il comme prévu ?
2. **Enquêteurs actifs** : tous ceux qui devraient travailler se sont-ils connectés ?
3. Messages d'incident des superviseurs (section 5).
4. Boîte e-mail : les **alertes automatiques** (limitation de connexions, erreurs base de données…) arrivent sur l'adresse que vous avez confirmée. Une alerte = vous me la transmettez (ou à l'exploitation) le jour même.

### 2.8 Demande d'effacement (une personne veut que ses données soient supprimées)
Chaque entretien enregistré affiche une **référence d'effacement** que l'enquêteur remet à la personne. Pour une demande :
1. La personne vous donne sa **référence** (ou vous la retrouvez avec l'enquêteur concerné).
2. **Vérifiez son identité** par un moyen indépendant de la référence (la référence localise, elle n'authentifie pas).
3. Transmettez-moi la demande : l'effacement est exécuté par une procédure contrôlée (registre externe + base), jamais depuis le site. Procédure complète : `docs/survey/data-erasure-procedure.md`.
4. Confirmez à la personne l'exécution.

> Rappelez-le en formation : sans la référence, retrouver une réponse précise est volontairement difficile.

---

## 3. Module B — Enquêteur

### 3.1 Première connexion (à faire ensemble, en salle)
1. Ouvrir `https://campagne.sengp.co/connexion.html` dans le navigateur du téléphone.
2. Saisir l'e-mail et le **mot de passe provisoire** donné par l'administrateur.
3. Choisir un **nouveau mot de passe personnel** (10 caractères au moins). Le noter dans un endroit sûr (pas dans un groupe de discussion).
4. Arrivée sur **Prêt pour un entretien ?** — c'est votre tableau de bord : compteurs et derniers entretiens (vides au début : « Aucun entretien pour l'instant »).

**Astuce :** ajouter le site à l'écran d'accueil du téléphone (menu du navigateur → « Ajouter à l'écran d'accueil ») pour l'ouvrir comme une application.

### 3.2 Déroulé d'un entretien, étape par étape
1. Touchez **Nouvel entretien** (si le bouton est grisé, voir 5.1).
2. **Consentement** : lisez à **voix haute** le texte affiché. Ne confirmez que si la personne est d'accord.
   > « SEN GP réalise une enquête de 3 à 5 minutes auprès des voyageurs… Répondre est volontaire. Vous pouvez ne pas répondre à une question et arrêter l'entretien à tout moment… Nous ne relevons pas votre position précise. Vous pouvez demander la suppression de vos informations… »
   Puis cochez : *« La personne interrogée accepte de participer à l'enquête dans ces conditions »*.
3. **Identité** : saisissez **prénom** et **nom** de la personne (obligatoires ; stockés à part des réponses).
4. **Questions Q1 à Q14** : posez chaque question **telle qu'elle est écrite**, ne suggérez pas la réponse, touchez le choix annoncé par la personne.
   - Questions facultatives (âge, résidence, montant, vérification d'identité) : si la personne ne veut pas répondre, touchez **Passer**.
   - Si à Q5 la réponse est « Non », les questions Q6, Q7 et Q8 **n'apparaissent pas** : c'est normal.
   - Si à Q14 la personne veut être contactée, un champ de contact apparaît (facultatif).
5. **Récapitulatif** : relisez avec la personne. **Modifier** permet de corriger une réponse.
6. **Envoyer**. L'écran « **Entretien enregistré** » s'affiche.
7. **Remettez la référence d'effacement** affichée (écrivez-la lisiblement sur un papier/une carte remise à la personne). Cette référence n'est plus affichée ensuite.
8. **Nouvel entretien** ou retour au tableau de bord.

### 3.3 Exemple complet (jeu de rôle — à faire à l'oral ou sur papier)
> **Situation :** un voyageur à la gare routière, pressé. Vous : « Bonjour, je suis Moussa de SEN GP, auriez-vous 5 minutes pour une enquête sur les voyageurs ? » Lecture du consentement, il accepte.

| Question | Réponse donnée | Remarque d'enquêteur |
|---|---|---|
| Q1 Âge | 35–44 | facultative, répondu |
| Q2 Résidence | Sénégal | |
| Q3 Destination la plus fréquente | France | |
| Q4 Fréquence | 2–3 fois/an | |
| Q5 A déjà transporté un colis pour autrui ? | **Oui** | → Q6, Q7, Q8 s'affichent |
| Q6 Fréquence | Parfois | |
| Q7 Type de colis (plusieurs choix) | Documents + Vêtements | choix multiple |
| Q8 Mise en relation (plusieurs choix) | Famille/amis | |
| Q9 Intéressé par le service ? | Peut-être | |
| Q10 Montant intéressant | *Passer* | il ne veut pas répondre : on passe |
| Q11 Ce qui rassurerait le plus (un seul choix) | Contenu déclaré et contrôlé | |
| Q12 Préoccupations (plusieurs choix) | Douanes/réglementation + Responsabilité en cas de perte | |
| Q13 Créer un profil GP / vérifier l'identité | *Passer* | |
| Q14 Souhaite être contacté pour tester | Oui → saisie du numéro | facultatif |

**Second exemple (cas « Non » à Q5) :** même début, mais « Non » à Q5 → on passe directement à Q9. L'entretien dure ~3 minutes.

**Troisième exemple (refus) :** la personne dit « non merci » avant le consentement → **aucun entretien n'est créé**, on remercie et on passe à la suivante. Un refus n'est pas saisi.

### 3.4 Script papier pour la formation (sans toucher au site)
Imprimez 14 lignes « question / choix » (reprendre le tableau ci-dessus vierge). Binômes : l'un lit, l'autre répond, l'observateur coche les erreurs de la liste de contrôle de la section 6.1. Chacun joue les trois cas (Oui, Non, refus).

### 3.5 Bonnes pratiques de terrain
- Se présenter, dire que c'est **volontaire** et **court**.
- Lire les questions **mot pour mot** ; ne pas reformuler en influençant.
- Ne jamais remplir à la place de la personne ; ne pas deviner un âge.
- Ne pas faire passer l'entretien devant des tiers si la personne semble gênée.
- Terminer en remerciant et en donnant la **référence d'effacement**.

### 3.6 Que faire en cas de problème
| Problème | Réaction |
|---|---|
| « La collecte n'est pas encore ouverte » ou bouton grisé | Ne pas insister. Prévenir le superviseur → administrateur. |
| Pas de réseau pendant ou après l'entretien | **Terminez l'entretien normalement et touchez Envoyer** : l'entretien est conservé chiffré sur le téléphone (écran « Entretien conservé sur cet appareil ») et part tout seul dès que le réseau revient (tableau de bord : « Entretiens en attente d'envoi »). Remettez la référence affichée. **Ne fermez pas l'onglet sans réseau, ne videz pas les données du navigateur.** Voir collecte-hors-ligne.md. |
| Entretien interrompu (écran fermé, batterie) | Rouvrez « Nouvel entretien » : l'application propose de **reprendre** l'entretien en cours. |
| Erreur à l'envoi | Touchez à nouveau **Envoyer** (une seule fois par essai). Si l'erreur persiste, noter l'heure et prévenir le superviseur. |
| Compte verrouillé | Attendre quelques minutes ; si besoin l'administrateur réinitialise le mot de passe. |
| Mot de passe oublié | Demander à l'administrateur. |
| Erreur de saisie après envoi | Ne pas refaire un second entretien. Prévenir le superviseur (une correction passe par l'administration). |

---

## 4. Module C — Superviseur

### 4.1 Première connexion
Identique à l'enquêteur (3.1), mais vous arrivez sur **Supervision** : la liste de **votre équipe**.

### 4.2 Votre rôle en semaine 1
- **J1 :** relire avec vos enquêteurs le consentement et les 14 questions ; faire faire le jeu de rôle.
- **J2 :** accompagner **physiquement** les premiers entretiens réels ; noter les questions incomprises, les hésitations, les sujets sensibles.
- **Chaque jour dès J2 :** ouvrir **Contrôle qualité** (bouton sur votre page Supervision) : traiter les entretiens « à contrôler », signalés en premier (trop courts, réponses en ligne droite, doublons probables). Valider, signaler ou rejeter avec un motif ; un entretien rejeté ne compte plus mais peut être rétabli. Voir controle-qualite.md.
- **J3 à J5 :** vérifier chaque matin que chaque enquêteur s'est connecté, rappeler les bonnes pratiques, remonter les incidents à l'administrateur.

### 4.3 Ce que vous voyez (et pas)
Vous voyez les enquêteurs **rattachés à vous**. Vous ne voyez pas les autres équipes, ni les comptes d'administration. Si un enquêteur manque dans votre liste, c'est un problème de **rattachement** : prévenez l'administrateur.

### 4.4 Fiche d'observation d'un entretien (à imprimer)
Voir 6.1. Après chaque entretien accompagné, remplissez-la en 1 minute et débriefez en 2 minutes.

---

## 5. Contrôle de la semaine et dépannage

### 5.1 Si « Nouvel entretien » est grisé
| Message | Signification | Action |
|---|---|---|
| « La collecte n'est pas encore ouverte… » | le service refuse volontairement la collecte | prévenir l'administrateur, **qui me prévient** |
| « Aucun questionnaire n'est ouvert pour le moment » | aucun questionnaire publié | idem |

Ces deux messages ne doivent **pas** apparaître : le questionnaire V1 est publié.

### 5.2 Compteurs : à quoi s'attendre
Après les premiers entretiens réels, **Entretiens soumis** augmente d'autant. Si un enquêteur affirme avoir fait 5 entretiens et que son tableau de bord n'en montre que 3, c'est un **signal** à investiguer (envoi non terminé ?), pas un bug à ignorer.

### 5.3 Qualité des données (superviseurs)
Indices à surveiller lors du débrief : entretiens trop rapides (moins d'1 minute), réponses toujours identiques, trop de « Passer ».

### 5.4 Contrôle technique du jour 3 (administrateur + exploitation)
À faire après les premiers entretiens réels :
1. Les alertes e-mail n'ont rien signalé d'anormal (sinon, transmettez-les).
2. Le nombre d'entretiens du tableau de bord correspond aux comptes rendus des superviseurs.
3. Aucun enquêteur n'est resté verrouillé.
4. **Demandez-moi de vérifier** les journaux du service, les alarmes et le registre d'effacement : une fois qu'une vraie donnée existe, je contrôle de bout en bout que la référence remise à la personne retrouve bien son entretien (sans afficher de donnée personnelle).

### 5.5 Qui contacter
| Problème | Contact |
|---|---|
| Question d'usage sur le terrain | le superviseur |
| Compte, mot de passe, rattachement | l'administrateur |
| Site inaccessible, erreur répétée, alerte | l'administrateur, qui me la transmet |
| Demande d'effacement | l'administrateur → procédure 2.8 |

---

## 6. Fiches à imprimer

### 6.1 Liste de contrôle d'un entretien (observation)
- [ ] L'enquêteur s'est présenté et a dit que c'est volontaire.
- [ ] Le consentement a été lu **en entier** à voix haute.
- [ ] La personne a **accepté** avant toute question.
- [ ] Questions lues telles qu'écrites, sans influencer.
- [ ] Questions facultatives : « Passer » proposé si refus.
- [ ] Récapitulatif relu avec la personne.
- [ ] **Référence d'effacement** remise à la personne.
- [ ] Remerciements.

### 6.2 Aide-mémoire enquêteur (une carte)
1. Bonjour, SEN GP, 3 à 5 minutes, volontaire.
2. Lire le **consentement**. Accord ? Sinon : remercier, **ne rien saisir**.
3. Prénom, nom.
4. Q1 → Q14, mot pour mot. Refus : **Passer**.
5. Relire, **Envoyer**.
6. Donner la **référence**. Merci.
Problème → superviseur. Jamais d'entretien « pour essayer ».

### 6.3 Check-list administrateur — veille du jour 2
- [ ] Superviseurs créés et testés (connexion + nouveau mot de passe).
- [ ] Enquêteurs créés **et rattachés** au bon superviseur.
- [ ] Mots de passe provisoires transmis en privé.
- [ ] Alertes e-mail confirmées (lien AWS cliqué).
- [ ] Tous savent : pas d'entretien d'essai sur le site réel.

---

## 7. Questions fréquentes
**Faut-il être connecté à Internet ?** Oui pour se connecter et envoyer. Si le réseau coupe en fin d'entretien, réessayer l'envoi.
**Peut-on revenir en arrière dans le questionnaire ?** Oui : « Modifier » dans le récapitulatif.
**Peut-on faire un entretien sans prénom/nom ?** Non, ces deux champs sont obligatoires ; ils sont stockés séparément des réponses.
**La personne refuse de donner son nom.** Pas d'entretien (le consentement et l'identification sont des conditions).
**Que devient mon mot de passe ?** Il n'est jamais lisible par l'administrateur ; en cas d'oubli, l'administrateur en génère un nouveau.
**Pourquoi tant de zéros au début ?** Parce qu'aucune donnée fictive n'a été ajoutée : les chiffres ne montent qu'avec de vrais entretiens.
