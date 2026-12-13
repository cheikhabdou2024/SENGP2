# Conception : collecte hors-ligne et vie privée (à implémenter en phase 4, non codé en phase 1)

Cette note fixe les décisions à respecter pour la collecte hors-ligne et les données personnelles. Elle est soumise à la revue d'architecture avant toute implémentation.

## Stockage local (IndexedDB)

- Les réponses saisies hors-ligne sont stockées dans **IndexedDB**, jamais dans `localStorage`.
- Chaque réponse porte un `client_uuid` (UUID v4 généré sur l'appareil), la version du questionnaire, l'identifiant de l'enquêteur et l'heure de saisie.
- Demander `navigator.storage.persist()` pour limiter la suppression automatique par le navigateur.

## Chiffrement des données personnelles locales

- Chiffrement **AES-256-GCM** via l'API Web Crypto (`crypto.subtle`), un vecteur d'initialisation aléatoire par enregistrement.
- La clé de chiffrement **n'est jamais stockée en clair**. Elle est dérivée du **code PIN** de l'enquêteur (PBKDF2-SHA-256, sel aléatoire par appareil, au moins 310 000 itérations) combiné à un secret distribué par le serveur à la connexion (clé de données par session, révoquée avec le jeton). Sans le PIN et sans connexion préalable, les données locales sont illisibles.
- Les contacts des répondants (facultatifs) sont chiffrés séparément des réponses, avec une clé distincte.
- Limite à documenter : un appareil dont le navigateur est compromis ou rooté peut exposer la clé en mémoire pendant que l'application est déverrouillée. Le chiffrement protège contre la perte ou le vol d'un téléphone verrouillé, pas contre un appareil déjà piraté.

## Code PIN et verrouillage

- PIN de 6 chiffres minimum, créé à la première connexion sur l'appareil ; jamais envoyé au serveur.
- **Verrouillage automatique** après 2 minutes d'inactivité et à chaque mise en arrière-plan de l'application ; la clé en mémoire est effacée au verrouillage.
- Après 5 PIN erronés : les données locales **non synchronisées restent chiffrées**, l'appareil exige une reconnexion en ligne ; après 10 échecs, effacement local (les réponses non synchronisées sont alors perdues : l'enquêteur doit être prévenu avant).
- Durée de session hors-ligne dédiée à l'enquête (plus longue que 12 h), renouvelée dès le retour du réseau ; un administrateur peut révoquer un compte, ce qui coupe la synchronisation.

## Synchronisation idempotente

- Envoi par lots (`POST /api/v1/survey/responses/batch`) ; le serveur insère avec `ON CONFLICT (client_uuid) DO NOTHING` et renvoie, pour chaque `client_uuid`, un accusé (créé ou déjà reçu). La phase 1 a déjà cette garantie sur la création unitaire (testée).
- **Purge locale uniquement après confirmation du serveur**, enregistrement par enregistrement. Une réponse sans accusé reste en place et chiffrée.
- **Pas de synchronisation en arrière-plan sur iOS Safari** (non prise en charge de façon fiable) : la synchronisation se lance à l'ouverture de l'application, au retour du réseau, au déverrouillage et par un bouton « Synchroniser » visible, avec le nombre de réponses en attente.

## Vie privée

- **Contacts séparés** des réponses : table `survey.respondent_contacts`, droit d'accès distinct (`contacts:read`, réservé à un rôle restreint), chaque lecture et chaque export journalisés dans `survey.audit_log`. En phase 2, chiffrer la colonne au niveau applicatif (clé hors base).
- **Consentement explicite** enregistré avec chaque réponse (`consent_given`, `consent_text_version`, `consent_at`) : la base refuse une réponse sans consentement (contrainte `responses_consent_required`).
- **Version du questionnaire** enregistrée avec chaque réponse.
- **Pas de position GPS précise par défaut** : seule une zone approximative facultative (`approx_zone`) existe ; l'en-tête `Permissions-Policy` du front désactive la géolocalisation.
- **Suppression autorisée et conservation** : colonnes `deleted_at` et `retention_until` déjà prévues ; la suppression sur demande d'une personne interrogée et la purge à échéance seront des opérations d'administration journalisées (phase 5), la suppression en cascade emportant réponses et contact.
- **Journal** : connexions, créations et modifications de comptes sont déjà journalisées sans mot de passe ni donnée personnelle. Les exports et les lectures de contacts le seront dès qu'ils existeront.
- Cadre légal à valider par un juriste avant la collecte réelle : loi sénégalaise n° 2008-12 sur la protection des données à caractère personnel (déclaration auprès de la CDP), et RGPD si des résidents européens sont interrogés.
