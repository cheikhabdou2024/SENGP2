# Procédure de suppression des données des répondants

**Statut : conçue et testée en CI sur données SYNTHÉTIQUES. Prérequis de sécurité et de conformité, pas une amélioration facultative : tant que les conditions du §8 ne sont pas toutes remplies, aucun questionnaire V1 n'est publié et aucune collecte réelle ne commence.**

## 1. Principe
- Le compte applicatif `survey_app` ne peut **jamais** supprimer ni modifier les données des répondants (aucun DELETE/UPDATE sur `responses`, `answers`, `respondent_identity`, `respondent_contacts`, `audit_log`).
- La suppression est exécutée uniquement par une **CLI administrative contrôlée** (`npm run survey:erase-respondent`), qui se connecte avec un compte de connexion **membre** du rôle `survey_erasure` (NOLOGIN) et exécute `SET LOCAL ROLE survey_erasure`. Le processus HTTP ne l'utilise jamais.
- Une opération = une demande autorisée = une transaction, auditée.

## 2. Référence d'effacement
À la confirmation d'un entretien, l'API renvoie **une seule fois** une `erasure_reference` aléatoire de **128 bits** (8 groupes hexadécimaux de 4 caractères) ; l'enquêteur la remet à la personne interrogée (l'écran de confirmation l'affiche). Le serveur ne stocke que son **HMAC-SHA-256** (`responses.erasure_ref_hmac`, sous-clé HKDF de `SURVEY_JWT_SECRET`, domaine `erasure`). Elle sert **uniquement à localiser** une réponse : ce n'est ni une authentification ni une autorisation de suppression. L'identité du demandeur est vérifiée séparément.

> **Attention.** Le HMAC est dérivé de `SURVEY_JWT_SECRET`. Faire tourner ce secret sans plan de rechiffrement des empreintes rendrait les références existantes introuvables. La rotation du secret doit donc être précédée d'une décision (conserver l'ancien secret pour l'effacement, ou recalculer — impossible sans les références). À traiter avant la première collecte réelle.

## 3. Déroulement d'une demande
1. **Réception** par un canal officiellement validé (à désigner, §8).
2. **Vérification d'identité** du demandeur selon une procédure approuvée (à définir juridiquement). Si la personne a perdu sa référence : la procédure de recherche alternative (par date, enquêteur et zone) reste à définir avec le juriste ; elle n'est pas outillée dans cette version.
3. **Exécution** par deux personnes habilitées (l'opérateur et un approbateur) :
   ```bash
   SURVEY_ERASURE_DATABASE_URL=… SURVEY_JWT_SECRET=… npm run survey:erase-respondent -- --ref <référence>
   ```
   (variables lues dans l'environnement du poste d'administration, jamais écrites dans un fichier ni affichées ; accès à la base selon la même discipline que G3 : règle temporaire de groupe de sécurité + relais SSM).
4. **Résultat** : une ligne JSON `{v, request_hmac, outcome, rows_removed, at}` ; code de sortie 0 (`erased`) ou 2 (`not_found`).
5. **Archivage du registre** : la ligne est ajoutée au **registre externe** des effacements (voir §5), conservé hors de la base.
6. **Réponse au demandeur** et clôture du dossier (hors outil).

## 4. Ce qui est supprimé, ce qui est conservé
| Donnée | Traitement |
|---|---|
| Ligne `responses` (consentement, version, dates, zone approximative, enquêteur) | **supprimée** (aucun tombstone) |
| `answers` (réponses au questionnaire) | supprimées (cascade) |
| `respondent_identity` (prénom, nom) | supprimée (cascade) |
| `respondent_contacts` (contact libre) | supprimée (cascade) |
| `survey.erasure_log` | **conservé** : `request_hmac` (HMAC de la référence), issue, nombre de lignes, date. Aucune donnée personnelle |
| `survey.audit_log` | **conservé** : action `respondent.erased`, rôle `erasure`, cible = identifiant du **registre** (jamais d'identifiant d'entretien ni de répondant), métadonnées `{outcome, rows_removed}` |
| Anciennes traces d'audit `response.submitted` | conservées (identifiant d'entretien sans donnée personnelle ; l'entretien n'existe plus) |
| Agrégats de campagne | recalculés sur les données restantes : un entretien supprimé n'est plus compté (pas d'extrapolation, pas de ligne fantôme) |

Un tombstone n'est volontairement **pas** créé : il ne doit contenir aucun nom, téléphone, e-mail, réponse, référence réversible ni identifiant de répondant, ce qui le rendrait sans objet. Les agrégats nécessaires aux statistiques restent calculables sans lien avec le répondant.

Idempotence : une seconde demande identique ne supprime rien (`not_found`), ne duplique pas le registre, et ajoute seulement une trace d'audit.

## 5. Sauvegardes, restauration et rejeu du registre
La suppression agit sur la base **active**. Les sauvegardes et instantanés RDS conservent les données jusqu'à leur expiration (rétention à relever à G1a et à **communiquer aux répondants**).
Après toute restauration, **avant de rouvrir les accès** :
```bash
SURVEY_ERASURE_DATABASE_URL=… npm run survey:replay-erasures -- --file registre-effacements.jsonl
```
La commande relit le registre (HMAC seulement) et supprime à nouveau toute donnée qui aurait réapparu. Le **stockage externe du registre** (emplacement chiffré, accès restreint, sauvegardé) nécessite sa propre autorisation AWS et n'est pas créé dans cette phase locale : en attendant, aucune collecte réelle.

## 6. Journalisation et confidentialité
Aucun e-mail, nom, téléphone ni réponse n'est écrit dans les journaux (`log.ts`, liste blanche). La CLI n'affiche que l'issue et le HMAC. La référence en clair n'est conservée nulle part côté serveur.

## 7. Tests (CI, base jetable, données synthétiques uniquement)
`backend/tests-survey/integration/erasure.test.ts` : référence aléatoire de 128 bits, remise une fois, stockée sous forme de HMAC seulement (introuvable en clair dans aucune table) ; suppression complète sans toucher aux autres répondants ; registre et audit sans donnée personnelle ; idempotence ; atomicité (échec du registre : rien n'est supprimé) ; rejeu après « restauration » ; `survey_app` ne peut rien supprimer ; `survey_erasure` n'a aucun droit hors procédure.

## 8. Conditions de blocage de la collecte
Aucun questionnaire V1 n'est publié (`survey:seed-questionnaire` refuse de s'exécuter sans `SURVEY_CONFIRM_PUBLISH_V1=legal-consent-validated`) et aucune collecte réelle ne commence tant que :
- [ ] l'identité du **responsable du traitement** n'est pas validée ;
- [ ] la **durée de conservation** n'est pas définie ;
- [ ] le **canal d'exercice des droits** n'est pas validé ;
- [ ] le **consentement V1** n'est pas juridiquement approuvé (et mentionne la référence d'effacement et la durée de rétention des sauvegardes) ;
- [ ] la **procédure d'effacement** n'est pas opérationnelle **et testée** (y compris le registre externe et le rejeu après restauration) ;
- [ ] la procédure de **vérification d'identité** et de **recherche sans référence** n'est pas approuvée.

Les tests synthétiques sont autorisés uniquement dans les environnements isolés de CI. Aucun compte ni entretien fictif n'est créé dans un environnement réel (le G8 de tests en production est supprimé).
