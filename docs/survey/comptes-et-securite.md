# Comptes, invitations, double authentification et notifications (phase 5)

## 1. Ce qui change pour les utilisateurs

| Besoin | Avant | Maintenant |
|---|---|---|
| Créer un compte | l'administrateur choisit et **communique** un mot de passe provisoire | l'administrateur **invite** (une personne ou un fichier CSV) : la personne reçoit un e-mail avec un lien et choisit elle-même son mot de passe |
| Mot de passe oublié | demander à l'administrateur | « Mot de passe oublié ? » sur la page de connexion : lien valable 1 heure par e-mail |
| Sécurité d'un compte administrateur | mot de passe seul | mot de passe **et** code à 6 chiffres (application d'authentification) — **obligatoire** |
| Alertes | aucune (cloche inactive) | cloche active : page Notifications |

La création classique avec mot de passe provisoire reste possible (formulaires existants) ; l'invitation est la voie recommandée.

## 2. Invitations (72 h) et réinitialisation (1 h)

- **Lien à usage unique** : 32 octets aléatoires ; la base ne conserve que l'**empreinte SHA-256**. Un nouveau lien annule les précédents du même type. Expiré, utilisé ou inventé : message identique (« lien invalide ou expiré »).
- Le jeton est placé dans le **fragment** de l'adresse (`…/activer.html#t=…`) : il n'est pas envoyé au serveur web, pas transmis en en-tête `Referer`, retiré de la barre d'adresse à l'ouverture.
- Le mot de passe choisi est contrôlé (10 caractères au moins) **avant** de consommer le lien : un mot de passe trop faible ne « brûle » pas l'invitation.
- **Aucune énumération** : « mot de passe oublié » répond toujours la même chose (compte connu, inconnu ou suspendu). Un message par minute et par compte au plus. Les routes publiques sont limitées par adresse.
- Après réinitialisation, **toutes les sessions** du compte sont fermées.
- Le lien n'est **jamais** renvoyé à l'administrateur par l'API : seul le destinataire de l'e-mail le voit.

## 3. Double authentification (TOTP, RFC 6238)

- Application d'authentification quelconque (Google/Microsoft Authenticator, FreeOTP…). Activation depuis **Sécurité du compte** : clé secrète à saisir (ou lien « ajouter dans mon application » sur le téléphone), confirmation par un premier code, puis **10 codes de secours** affichés **une seule fois** (à noter hors de l'appareil).
- **Administrateurs : obligatoire.** Un administrateur sans second facteur peut se connecter mais **toutes les routes lui répondent « activation requise »** sauf celles d'activation ; l'interface le renvoie directement vers la page de sécurité. Il ne peut pas le désactiver. Superviseurs et enquêteurs : facultatif (recommandé pour les superviseurs).
- Connexion en deux temps : le mot de passe donne un jeton **intermédiaire** de 5 minutes qui n'ouvre aucune route ; seul le code (ou un code de secours) donne la session.
- **Anti-force-brute** : 5 codes faux de suite verrouillent la vérification 15 minutes (compteur en base) ; un code déjà utilisé est refusé (rejeu) ; chaque code de secours ne sert qu'une fois.
- Le secret est **chiffré** (AES-256-GCM, clé dérivée par HKDF de `SURVEY_JWT_SECRET`) : jamais en clair en base.
- **Perte du téléphone** : (1) code de secours ; (2) un **autre administrateur** réinitialise le second facteur (`POST /accounts/:id/reset-2fa`, jamais le sien) ; (3) dernier recours exploitation : `npm run survey:reset-2fa -- <e-mail>` (compte maître, audité).
- Réglage : `SURVEY_REQUIRE_ADMIN_2FA=off` désactive l'exigence (tests, dépannage) ; absent = exigé.

## 4. Import CSV de comptes (administrateur)

Page **Inviter des comptes** : une personne ou un fichier (40 lignes au plus : le chiffrement des mots de passe prend environ 1 s par compte sur l'instance actuelle et 100 lignes dépassent le délai de 120 s ; au-delà, plusieurs fichiers). Colonnes `email;full_name;role;supervisor_email;zone` (séparateur `;` ou `,`). **Aperçu** ligne par ligne (aucune écriture : adresse invalide, déjà utilisée, doublon, rôle inconnu, superviseur introuvable), puis **création en bloc refusée s'il reste une erreur** ; superviseurs créés avant les enquêteurs qui leur sont rattachés ; chaque compte reçoit une invitation et un mot de passe aléatoire inconnu de tous. Les noms commençant par `=`, `+`, `-`, `@` sont neutralisés (rapport rouvert dans un tableur).

## 5. Notifications internes

| Type | Destinataire | Quand |
|---|---|---|
| Affectation | l'enquêteur | affecté à une campagne |
| Objectif atteint | administrateurs | le nombre d'entretiens retenus atteint l'objectif (une fois par campagne) |
| À contrôler | superviseur de l'enquêteur ; chaque lecteur à la consultation | entretien signalé automatiquement, ou entretiens signalés sans décision |
| Enquêteur inactif | administrateur, superviseur (son équipe) | aucun entretien depuis `SURVEY_INACTIVITY_DAYS` jours (3 par défaut), une fois par semaine et par enquêteur |

Aucune donnée de répondant. L'envoi des notifications **par e-mail** n'est pas activé (seuls les liens d'invitation et de réinitialisation partent par e-mail).

## 6. E-mails : Amazon SES

- Adresse expéditrice : **no-reply@sengp.co** (domaine `sengp.co` vérifié par DKIM : trois enregistrements CNAME `…_domainkey` ajoutés à la zone DNS, sans toucher aux enregistrements Google Workspace existants).
- Envoi par SMTP (TLS, port 465) avec un utilisateur IAM dédié `sengp-survey-ses-smtp`, **limité** à `ses:SendRawEmail` depuis cette seule adresse ; identifiants dans Secrets Manager (`sengp/survey/SURVEY_SMTP_URL`), jamais dans le dépôt.
- Variables : `SURVEY_MAIL_TRANSPORT=smtp`, `SURVEY_SMTP_URL` (secret), `SURVEY_MAIL_FROM=no-reply@sengp.co`, `SURVEY_APP_URL` (facultatif, sinon l'origine du site).
- **Compte SES en « bac à sable »** tant que l'accès production n'est pas accordé : 200 messages par jour et **seulement vers des adresses vérifiées**. Une demande d'accès production a été déposée ; en attendant, vérifier l'adresse de chaque destinataire de test ou communiquer les accès autrement.
- Un échec d'envoi ne bloque jamais l'action (le compte est créé, « e-mail non envoyé » est signalé, l'invitation peut être renvoyée).

## 7. Limites connues

- Pas de code QR (la clé se saisit à la main ou via le lien `otpauth://`) : évite une bibliothèque supplémentaire dans l'image.
- Les notifications ne sont pas poussées (pas de notification système du téléphone) ; elles s'affichent à l'ouverture de la page.
- La première activation du second facteur d'un administrateur repose sur son mot de passe (il n'existe pas encore de second facteur à demander) : le mot de passe d'un administrateur doit rester secret jusqu'à cette activation.
- Les formulaires de création unitaires gardent le mot de passe provisoire ; l'invitation passe par la page « Inviter des comptes » (ou `invite: true` côté API).
