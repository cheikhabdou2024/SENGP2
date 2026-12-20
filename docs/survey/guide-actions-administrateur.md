# Guide des actions de l'administrateur avant l'ouverture

**Écrit pour :** l'administrateur de SEN GP Survey (non technicien).
**Mis à jour :** 20 décembre 2026.

Quatre actions restent de votre côté. Chacune est décrite pas à pas. Aucune ne demande d'outil technique.

## 1. Confirmer l'abonnement aux alertes par e-mail

**À quoi ça sert :** recevoir un e-mail si la base de données, le service ou la suppression automatique des données a un problème.

1. Ouvrez la boîte de réception de **lahat2024@gmail.com** (regardez aussi les courriers indésirables).
2. Cherchez un message d'Amazon Web Services intitulé **« AWS Notification - Subscription Confirmation »**, envoyé le 20/12/2026.
3. Cliquez sur **Confirm subscription**. Une page « Subscription confirmed! » s'affiche.
4. Si le message est introuvable ou si le lien a expiré (3 jours), dites-le-moi : je renvoie une invitation.

L'ancienne invitation avait expiré sans être confirmée ; celle-ci est nouvelle.

## 2. E-mails d'invitation (Amazon SES)

**Bonne nouvelle :** il n'y a plus rien à cliquer. Vérifié le 20/12/2026 :
- l'accès « production » d'Amazon SES est **accordé** (plus de bac à sable : les invitations partent vers n'importe quelle adresse) ;
- le domaine `sengp.co` est vérifié ;
- l'ancienne vérification de l'adresse personnelle est expirée, mais elle n'est plus nécessaire.

Test conseillé : créez un compte avec une adresse que vous contrôlez (page *Inviter des comptes*), puis vérifiez que l'e-mail d'invitation arrive. Si la personne ne le reçoit pas, vous pouvez toujours choisir son mot de passe provisoire à la création du compte et le lui transmettre vous-même.

## 3. Activer la double authentification (2FA) de l'administrateur

**À quoi ça sert :** en production, le compte administrateur exige un second facteur (un code à 6 chiffres) en plus du mot de passe.

Préparation : installez une application d'authentification sur votre téléphone (Google Authenticator, Microsoft Authenticator ou Aegis).

1. Allez sur https://campagne.sengp.co et connectez-vous avec **lahat2024@gmail.com**.
2. Le site vous amène sur la page **Sécurité** (« activation obligatoire »).
3. Dans l'application, ajoutez un compte en **scannant le QR code** (ou en saisissant la clé affichée).
4. Saisissez le **code à 6 chiffres** affiché par l'application, puis validez.
5. **Notez les codes de secours** affichés une seule fois : imprimez-les ou copiez-les dans un gestionnaire de mots de passe, jamais dans un e-mail. Ils servent si vous perdez le téléphone.
6. Déconnectez-vous, puis reconnectez-vous pour vérifier : mot de passe, puis code.

Si vous perdez votre téléphone sans codes de secours : un autre administrateur peut réinitialiser votre 2FA (page du compte) ; sinon, contactez-moi.
Conseil : créez dès que possible un **deuxième compte administrateur** (page *Superviseurs* ou *Enquêteurs* ne convient pas : demandez-moi de le créer), pour ne pas dépendre d'une seule personne.

## 4. Affecter les enquêteurs à la campagne V1

**Règle :** un enquêteur ne peut enregistrer un entretien que s'il est **affecté** à une campagne **en cours**.

### 4.1 Créer les comptes (une seule fois par personne)
1. Menu **Enquêteurs** → **Nouvel enquêteur**, ou menu **Inviter des comptes** pour un fichier CSV (**40 lignes au plus** par fichier).
2. Renseignez prénom, nom, adresse e-mail, zone, **superviseur de rattachement**.
3. Choisissez un **mot de passe provisoire propre à cette personne** (jamais le même pour tous). Elle devra le changer à sa première connexion.
4. Transmettez-lui son identifiant et son mot de passe provisoire **par un canal privé** (en main propre ou message direct), jamais dans un groupe.
5. Pour les superviseurs : menu **Superviseurs** → **Nouveau superviseur**, même principe.

### 4.2 Affecter à la campagne
1. Menu **Campagnes** → ouvrez la campagne V1.
2. Section **Pilotage** → **Affecter** : choisissez l'enquêteur, sa zone et son objectif d'entretiens.
3. Répétez pour chaque enquêteur. L'enquêteur reçoit une notification.
4. Vérifiez la colonne d'avancement : chacun apparaît avec « 0 / objectif ».

### 4.3 Vérifier avec un enquêteur
Demandez à un enquêteur de se connecter, de changer son mot de passe et de voir **sa campagne** sur son tableau de bord. Le bouton « Nouvel entretien » doit être actif.

**Entraînement :** tout cela peut être répété sans risque sur https://formation.sengp.co (données fictives).

## 5. Validation juridique (registre des traitements, AIPD, transfert hors Sénégal)

**À quoi ça sert :** la collecte de données personnelles doit être déclarée et justifiée. Je ne peux pas valider ces documents ; il faut un **juriste ou un délégué à la protection des données**.

Documents à lui remettre (déjà rédigés en projet, section 5 de `docs/survey/conformite-et-exploitation.md`) :
1. **Registre des traitements** : finalités, données collectées, destinataires, durée de conservation (24 mois après la clôture d'une campagne), mesures de sécurité.
2. **Analyse d'impact (AIPD)** : risques pour les personnes interrogées et mesures.
3. **Transfert hors Sénégal** : les données sont hébergées chez Amazon Web Services, en Virginie (États-Unis). Le juriste doit confirmer les formalités auprès de l'autorité sénégalaise de protection des données (CDP) : déclaration ou autorisation, et clauses applicables.
4. **Texte de consentement** (déjà validé selon votre déclaration du 15/12/2026) : à confirmer par écrit dans le dossier.

Questions à poser au juriste :
- Une déclaration ou une autorisation préalable de la CDP est-elle requise avant la première collecte ?
- Le transfert vers les États-Unis est-il couvert, et par quel mécanisme ?
- La durée de 24 mois après clôture et le registre des demandes d'effacement (délai de 30 jours) conviennent-ils ?
- Qui est le responsable du traitement et qui répond aux demandes des personnes ?

Quand ces points sont validés, notez la date et la personne dans le dossier de conformité ; je mettrai à jour la documentation.
