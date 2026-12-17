# Collecte hors ligne (phase 2)

**Écrit pour :** l'équipe technique et les responsables de terrain.
**Mis à jour :** 16 décembre 2026.

## Ce que ça change pour l'enquêteur
- **Un entretien terminé n'est plus jamais perdu faute de réseau.** Si l'envoi échoue (pas de réseau, service indisponible, campagne mise en pause, collecte fermée), l'entretien est conservé **chiffré** sur l'appareil, l'écran de fin l'indique, et la **référence d'effacement** est tout de même remise à la personne. Il est envoyé automatiquement au retour du réseau (au chargement du tableau de bord, quand le réseau revient, quand l'onglet redevient visible, puis toutes les 30 s tant qu'il en reste).
- **Un entretien interrompu est repris.** Le brouillon (chiffré) est enregistré au fil des réponses ; si l'écran est fermé ou rechargé, l'application propose « Reprendre l'entretien en cours ? ».
- **On peut commencer un entretien sans réseau**, à condition d'avoir ouvert l'application au moins une fois avec du réseau (le questionnaire est alors mis en cache). Un bandeau « Mode hors ligne » le rappelle.
- **Le tableau de bord** affiche « Entretiens en attente d'envoi » avec, pour chacun, la raison (par ex. « Campagne en pause : l'envoi reprendra dès sa reprise »), et un bouton « Envoyer maintenant ».
- Un entretien **refusé par le serveur** (invalide, conflit) n'est jamais renvoyé automatiquement : il apparaît « à examiner » avec « Réessayer » ou « Supprimer ». À signaler au superviseur.

## Garanties techniques
| Sujet | Mécanisme |
|---|---|
| Aucun doublon | chaque entretien garde son `client_uuid` ; le serveur répond avec l'entretien existant si le contenu est identique (testé : réponse perdue puis renvoi) |
| Confidentialité sur l'appareil | contenu (identité, contact, réponses) chiffré en AES‑GCM 256 bits ; clé **non exportable** (WebCrypto) conservée dans IndexedDB ; seules des métadonnées sans donnée personnelle sont lisibles (identifiants, dates, motif) |
| Pas d'échange de contenu | l'identifiant de l'entretien et du compte sont liés au chiffrement : un blob déplacé ne se déchiffre pas (testé) |
| Bon compte seulement | un entretien n'est envoyé que par le compte qui l'a saisi (le serveur l'attribue au jeton) |
| Nettoyage | l'entretien est supprimé de l'appareil dès la confirmation du serveur |
| Ordre et concurrence | envoi dans l'ordre de saisie, un seul envoi à la fois, arrêt au premier incident réseau ou à l'expiration de la session |

## Classement des réponses du serveur
| Réponse | Traitement |
|---|---|
| 201 / 200 | envoyé, supprimé de l'appareil |
| réseau absent, 5xx, 429 | conservé, nouvel essai automatique |
| 401 (session expirée) | conservé ; l'envoi reprend après une nouvelle connexion |
| campagne en pause, hors période, collecte fermée, plus affecté | **conservé** avec son motif ; envoi quand la situation change |
| 400 (invalide) à l'envoi direct | l'écran d'entretien affiche les erreurs à corriger (non conservé) |
| 400 / 409 / autre refus à l'envoi différé | « à examiner » |

## Limites connues (à connaître avant le terrain)
1. **La session n'est pas persistante** (jeton dans l'onglet seulement, durée 12 h). Si l'enquêteur **ferme l'onglet** et se retrouve **sans réseau**, il ne peut pas se reconnecter ; ses entretiens en attente restent sur l'appareil et partent à la prochaine connexion. Consigne : **se connecter avec du réseau en début de journée et ne pas fermer l'onglet**. Une session verrouillable par code PIN est prévue (phase 5).
2. **Ne pas vider les données du navigateur** ni désinstaller l'application avec des entretiens en attente : ils seraient perdus (aucune copie ailleurs).
3. Un appareil **partagé** : les entretiens en attente restent attachés au compte qui les a saisis (invisibles pour un autre compte), chiffrés.
4. Le questionnaire en cache est celui du **dernier chargement réussi**. S'il change entre-temps, les entretiens saisis hors ligne avec l'ancienne version peuvent être refusés à l'envoi (« à examiner »).
5. En cas de **rotation de la clé d'effacement** pendant qu'un entretien est en attente, sa référence peut être refusée (« à examiner ») : à éviter pendant une collecte.
6. Navigateurs sans IndexedDB ou WebCrypto (très anciens, certains modes privés) : la collecte fonctionne comme avant, **sans** conservation locale.
7. Pour une campagne multiple, le questionnaire n'est mis en cache qu'après une première ouverture en ligne de cette campagne.

## Vérifications effectuées
- 15 tests unitaires du module (chiffrement, envoi, ordre, réseau, pause, refus, isolation entre comptes, altération, concurrence).
- **19 contrôles de bout en bout dans un navigateur réel** (Edge, 3 exécutions consécutives sans écart) : entretien en ligne ; brouillon chiffré repris après rechargement puis supprimé à l'abandon ; réseau coupé pendant l'entretien ; démarrage **à froid** hors ligne (service worker + questionnaire en cache) ; contenu illisible en clair dans IndexedDB ; envoi automatique au retour du réseau sans doublon ; campagne mise en pause pendant l'entretien puis reprise. Rejouable : `survey/e2e/README.md`.
- Non vérifié : appareils Android/iOS réels, batterie et mémoire, coupure franche en plein envoi (la reprise idempotente est testée côté serveur).
