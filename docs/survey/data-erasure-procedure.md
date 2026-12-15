# Procédure de suppression des données des répondants

**Statut : conçue et testée en CI sur données SYNTHÉTIQUES. Prérequis de sécurité et de conformité : tant que les conditions du §9 ne sont pas toutes remplies, aucun questionnaire V1 n'est publié et aucune collecte réelle ne commence.**

## 1. Principe
- Le compte applicatif `survey_app` ne peut **jamais** supprimer ni modifier les données des répondants (aucun DELETE/UPDATE sur `responses`, `answers`, `respondent_identity`, `respondent_contacts`, `audit_log`).
- La suppression est exécutée uniquement par une **CLI administrative contrôlée**, avec un compte de connexion **membre** du rôle `survey_erasure` (NOLOGIN) et `SET LOCAL ROLE survey_erasure`. Le processus HTTP ne l'utilise jamais.
- **Suppression complète, sans tombstone** : une demande validée supprime la réponse, les réponses associées, l'identité et les coordonnées. Aucune donnée personnelle ni référence réversible ne subsiste dans la base opérationnelle. Les statistiques sont **recalculées à partir des entretiens effectivement conservés** : un entretien supprimé disparaît des compteurs, et on ne cherche jamais à maintenir artificiellement les anciens nombres.
- Une opération = une demande autorisée = une transaction, auditée et inscrite dans le registre externe.

## 2. Référence d'effacement et clé INDÉPENDANTE
À l'ouverture du questionnaire, le navigateur prépare et conserve jusqu'à confirmation une `erasure_reference` aléatoire de **128 bits**, **préfixée par la version de la clé**. L'API ne la crée pas elle-même : elle vérifie la version et n'en stocke que le HMAC. À la confirmation, elle renvoie la même référence : `v<N>-xxxx-xxxx-xxxx-xxxx-xxxx-xxxx-xxxx-xxxx`. L'enquêteur la remet à la personne interrogée. Le serveur ne stocke que son **HMAC-SHA-256** (`responses.erasure_ref_hmac`) et la version de la clé (`responses.erasure_key_version`).

La référence localise une réponse ; elle n'authentifie pas et n'autorise aucune suppression : l'identité du demandeur est vérifiée séparément.

### Clés (jamais dérivées de `SURVEY_JWT_SECRET`)
| Variable | Contenu | Où |
|---|---|---|
| `SURVEY_ERASURE_HMAC_KEY` | clé **courante** (≥ 32 caractères) | secret AWS Secrets Manager dédié `sengp/survey/prod/SURVEY_ERASURE_HMAC_KEY` ; lue par le service (émission) et par la CLI |
| `SURVEY_ERASURE_HMAC_KEY_VERSION` | version de la clé courante (1 à 9999) | configuration non secrète du service |
| `SURVEY_ERASURE_HMAC_KEYS_RETIRED` | JSON `{"1":"<clé>", …}` des versions **antérieures** | secret dédié `sengp/survey/prod/SURVEY_ERASURE_HMAC_KEYS_RETIRED` ; lu par la CLI d'effacement, pas par le service HTTP |

- La rotation de `SURVEY_JWT_SECRET` n'invalide **aucune** référence émise (testé).
- **Rotation de la clé d'effacement** : on crée une nouvelle clé de version N+1, on la pose comme courante, et on **verse l'ancienne dans les clés retirées**. Les références déjà émises restent utilisables par la CLI d'effacement tant que la clé retirée est conservée (testé). Sans la clé d'une version, l'effacement de ses références échoue explicitement et ne supprime rien.
- **Fenêtre de reprise HTTP** : le service HTTP ne charge que la clé courante. Une soumission dont la réponse réseau est perdue doit être répétée avec le même `client_uuid` et la même référence avant toute rotation de clé ; une reprise utilisant une référence d'une ancienne version après rotation sera refusée par l'API. Ne pas faire tourner la clé pendant une collecte/soumission à risque sans stratégie de reprise approuvée.
- **Conservation des clés retirées** : au moins aussi longtemps que des données ou des sauvegardes contenant des références de cette version peuvent exister, soit **durée de conservation des données + rétention maximale des sauvegardes RDS** (à fixer en G0 et à relever en G1a). Une clé n'est détruite qu'après cette échéance et une décision distincte.
- En production le service **refuse de démarrer** sans `SURVEY_ERASURE_HMAC_KEY` valide (aucune référence ne pourrait être émise) ; un entretien n'est pas enregistré (503 générique) si la clé manque.

## 3. Déroulement d'une demande (référence connue)
1. **Réception** par le canal officiel (à désigner, §9).
2. **Vérification d'identité** du demandeur selon la procédure approuvée.
3. **Exécution** par un opérateur habilité, avec un approbateur. Le registre externe écrit d'abord l'opération en état `PENDING` (condition `attribute_not_exists(request_hmac)`) ; seulement après confirmation durable de cette préparation la transaction RDS peut commencer :
   `npm run survey:erase-respondent -- --ref <référence> --ledger-table sengp-survey-erasure-ledger`

En environnement local de test uniquement, on peut remplacer `--ledger-table` par `--ledger-file <registre.jsonl>`.
   (variables lues dans l'environnement du poste d'administration, jamais écrites ni affichées ; accès à la base selon la discipline de G3). La commande **refuse** de supprimer sans destination de registre.
4. **Résultat** : RDS supprime les données, écrit `erasure_log` et `audit_log` dans la même transaction, puis le registre externe passe conditionnellement de `PENDING` à `APPLIED`. Une panne après le commit RDS laisse une entrée `PENDING` récupérable par rejeu ; la commande renvoie le code 3 et ne prétend pas être terminée. La ligne JSON comprend `status`, `operation_id`, `request_hmac`, `key_version`, `outcome`, `erased_at`, `applied_at` et `rows_removed` ; code de sortie 0 (`erased`) ou 2 (`not_found`).
6. Réponse au demandeur, clôture du dossier (hors outil).

## 4. Référence perdue — procédure administrative MANUELLE
**Aucune API publique** de recherche par nom, e-mail ou téléphone n'existe ni ne sera ajoutée.
1. La demande est reçue par le **canal officiel**.
2. Le responsable habilité **vérifie l'identité** du demandeur.
3. **Recherche limitée**, dans l'environnement protégé, selon les règles juridiques approuvées :
   `npm run survey:find-respondent -- --first-name <prénom> --last-name <nom> --from AAAA-MM-JJ --to AAAA-MM-JJ [--investigator <uuid>] [--zone <zone>]`
   La période est **obligatoire** ; la recherche ignore la casse et les accents ; elle renvoie au plus 20 correspondances et **jamais** de nom, de contact ni de réponse : seulement l'identifiant interne de l'entretien, sa date, le compte enquêteur et la zone approximative.
4. **Vérification de la correspondance** avec le demandeur (date approximative, enquêteur, zone) **avant** toute suppression.
5. Exécution par la CLI, **sur un identifiant explicite**, puis inscription au registre externe :
   `npm run survey:erase-respondent -- --response-id <id> --ledger-table sengp-survey-erasure-ledger`

**Cas à traiter.**
| Résultat de la recherche | Conduite |
|---|---|
| **Aucune** correspondance | ne rien supprimer ; informer le demandeur ; élargir la période seulement avec son accord et après nouvelle vérification |
| **Une seule** correspondance, vérifiée | suppression par identifiant, inscription au registre |
| **Plusieurs** correspondances (homonymes, deux entretiens de la même personne) | **aucune suppression automatique** : demander au demandeur de préciser (date, enquêteur, zone, ordre) ; si la personne confirme plusieurs entretiens qui lui appartiennent, les supprimer **un par un, chacun vérifié** ; sinon rien tant que l'incertitude persiste |
| Correspondance **insuffisamment certaine** | aucune suppression avant clarification |

Chaque entretien supprimé est traité séparément (identifiant explicite) : il n'existe aucune suppression « en lot » par nom.

## 5. Ce qui est supprimé, ce qui est conservé
| Donnée | Traitement |
|---|---|
| `responses`, `answers`, `respondent_identity`, `respondent_contacts` de l'entretien | **supprimés** (cascade), aucune ligne résiduelle |
| `survey.erasure_log` | conservé : HMAC, version de clé, issue, nombre de lignes, identifiant d'opération, date. Aucune donnée personnelle |
| `survey.audit_log` | conservé : action `respondent.erased`, rôle `erasure`, cible = identifiant du registre ; jamais d'identifiant d'entretien ni de répondant |
| Anciennes traces `response.submitted` | conservées (identifiant d'entretien seul, sans donnée personnelle ; l'entretien n'existe plus) |
| Compteurs et agrégats | recalculés sur les entretiens restants |

Idempotence : une seconde demande identique retrouve le même `operation_id` et le résultat canonique de `erasure_log` ; elle ne crée ni second effacement ni audit contradictoire.

## 6. Registre externe des effacements — DynamoDB `sengp-survey-erasure-ledger`
Distinct de RDS, **sans aucune donnée personnelle**. Conception : `infra/dynamodb-erasure-ledger.md`. Chaque élément : `request_hmac` (clé de partition), `key_version`, `operation_id`, `status` (`pending` puis `applied`), `outcome`, `rows_removed`, `erased_at`, `applied_at`. Le premier `PutItem` est conditionnel (`attribute_not_exists(request_hmac)`), la transition utilise `UpdateItem` conditionnel et le rejeu lit les entrées de façon cohérente.

> **État.** Le code contient désormais l'adaptateur DynamoDB et les transitions PENDING/APPLIED. Cette archive ne prouve toutefois ni l'existence de la table AWS, ni ses permissions IAM, son chiffrement, ni une écriture/relecture réelle : leur création et leur test exigent une autorisation AWS distincte. L'adaptateur fichier JSON Lines sert aux tests locaux. **Aucune collecte réelle ne commence avant que ce dispositif soit opérationnel.**

## 7. Sauvegardes, restauration et rejeu
La suppression agit sur la base **active**. Les sauvegardes et instantanés RDS conservent les données jusqu'à leur expiration (rétention à relever en G1a, **à communiquer aux répondants**). Après toute restauration, **avant de rouvrir les accès** :
`npm run survey:replay-erasures -- --ledger-table sengp-survey-erasure-ledger`

Un rejeu depuis une sauvegarde chiffrée exportée peut utiliser `--ledger-file <export-du-registre.jsonl>`.
La commande relit le registre (HMAC et version de clé seulement) et supprime à nouveau toute donnée qui aurait réapparu ; elle est idempotente et exige les clés des versions concernées.

## 8. Tests (CI, base jetable, données synthétiques uniquement)
`erasure.test.ts`, `erasureKeys.test.ts`, `erasureLedger.test.ts`, `schema.test.ts` : référence versionnée de 128 bits remise une fois et stockée sous forme de HMAC seulement ; rotation du secret des jetons sans effet ; rotation de la clé d'effacement (clé retirée conservée / absente) ; suppression complète sans toucher aux autres répondants ; registre et audit sans donnée personnelle ; idempotence ; atomicité ; registre externe et rejeu (sans doublon) ; recherche bornée sans nom en sortie, aucune / une / plusieurs correspondances, effacement par identifiant sans toucher à l'homonyme ; `survey_app` ne peut rien supprimer ; `survey_erasure` n'a aucun droit hors procédure ; le compte `survey_erasure_operator` est distinct du migrateur et peut uniquement `SET ROLE survey_erasure`.

## 9. Conditions de blocage de la collecte
Aucun questionnaire V1 n'est publié (`survey:seed-questionnaire` refuse sans `SURVEY_CONFIRM_PUBLISH_V1=legal-consent-validated`) et aucune collecte réelle ne commence tant que :
- [ ] l'identité du **responsable du traitement** n'est pas validée ;
- [ ] la **durée de conservation** n'est pas définie ;
- [ ] le **canal d'exercice des droits** n'est pas validé ;
- [ ] le **consentement V1** n'est pas juridiquement approuvé (il mentionne la référence d'effacement et la rétention des sauvegardes) ;
- [ ] le **registre externe DynamoDB** n'est pas créé (après autorisation AWS), chiffré, accessible aux seuls opérateurs habilités, et son écriture et son **rejeu** ne sont pas **testés** ;
- [ ] les secrets `SURVEY_ERASURE_HMAC_KEY` (et `…_KEYS_RETIRED`) ne sont pas en place et leur stratégie de conservation n'est pas validée ;
- [ ] la procédure de **vérification d'identité** et celle de **référence perdue** (§4) ne sont pas approuvées juridiquement ;
- [ ] la procédure d'effacement n'est pas **opérationnelle et testée de bout en bout**.

Les tests synthétiques sont autorisés uniquement dans les environnements isolés de CI. Aucun compte ni entretien fictif n'est créé dans un environnement réel (le G8 est supprimé).
