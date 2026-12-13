# Manifeste du ZIP backend (App Runner) — lancement SEN GP Survey

Établi le 2026-12-13 à partir du dépôt local. **Aucune archive n'a été produite** : ce document et `backend-zip-manifest.sha256` permettent de vérifier, le jour du gel, que l'archive contiendra exactement ce qui est prévu.

## 1. Principe, établi sur la réalité de la production
- Le projet CodeBuild `sengp-build` construit l'image **à partir d'un ZIP dans S3** (`backend-src.zip`), pas depuis GitHub. Ce qui part en production est donc ce que l'opérateur met dans le ZIP.
- La commande de référence est déjà dans le dépôt (`scripts/deploy-backend.sh`) :
  `zip -qr backend-src.zip Dockerfile package.json package-lock.json tsconfig.json src -x "node_modules/*"` (exécutée dans `backend/`).
- Le dernier ZIP déployé (S3, 2026-11-27, 282 043 octets) a été relu : **101 fichiers = 4 fichiers à la racine + 97 sous `src/`**, aucun test, aucun `survey`. La règle ci-dessous est la même.

**Règle du manifeste :** `Dockerfile`, `package.json`, `package-lock.json`, `tsconfig.json`, et **tout** `backend/src/`. Rien d'autre.

## 2. Contenu : 125 fichiers (4 racine + 121 sous `src/`)
Comparaison avec le ZIP actuellement en production (contenu identique, fins de ligne normalisées) :

| État | Nombre | Détail |
|---|---|---|
| Identiques au ZIP de production | **97** | `package-lock.json`, `tsconfig.json`, et 95 fichiers de `src/` (services, contrôleurs, routes, middlewares, i18n, utils, validators, types, config, migrations 001 et 002 de l'application principale) |
| **Modifiés** | **4** | voir 2.1 |
| **Ajoutés** | **24** | voir 2.2 (tous sous `src/survey/`) |
| Retirés | 0 | — |

**Conclusion vérifiée :** le changement livré au backend est limité à 4 fichiers modifiés et 24 fichiers Survey ajoutés ; aucun autre code de la plateforme principale ne change.

### 2.1 Fichiers modifiés (4)
| Chemin | Fonction | Raison de l'inclusion |
|---|---|---|
| `Dockerfile` | Construction de l'image | +3 lignes : copie des migrations Survey vers `dist/survey/migrations` (le compilateur ne copie pas le SQL). Sans elle, `survey:migrate:prod` ne trouverait aucune migration. |
| `package.json` | Dépendances et scripts | +8 scripts `survey:*` (`migrate`, `check-isolation`, `create-admin`, `seed-questionnaire` et leurs variantes `:prod`). Aucune dépendance ajoutée (`package-lock.json` inchangé). |
| `src/app.ts` | Application Express | +3 lignes : monte `/api/v1/survey`. Le module répond 503 tant qu'il n'est pas configuré. |
| `src/config/cors.ts` | Origines autorisées | +1 origine : `https://campagne.sengp.co`. La liste existante est conservée (test dédié). |

### 2.2 Fichiers ajoutés (24, tous Survey)
| Chemin | Fonction | Raison |
|---|---|---|
| `src/survey/routes.ts` | Routes API Survey | Point d'entrée du module (monté par `app.ts`) |
| `src/survey/config.ts` | Configuration (activation, secret) | Désactive le module si `SURVEY_DATABASE_URL` / `SURVEY_JWT_SECRET` manquent ou si le secret égale `JWT_SECRET` |
| `src/survey/db.ts` | Pool PostgreSQL dédié | Connexion avec le rôle restreint `survey_app` |
| `src/survey/auth.ts` | Authentification | Jetons Survey (secret, audience, émetteur propres), relecture du compte à chaque requête |
| `src/survey/permissions.ts` | Rôles et droits | `survey_admin`, `supervisor`, `investigator` |
| `src/survey/errors.ts` | Erreurs métier | Conversion en réponses HTTP |
| `src/survey/audit.ts` | Journal d'audit | Écriture simple et transactionnelle |
| `src/survey/accounts.service.ts` | Comptes, enquêteurs, superviseurs | Création, modification, statut, mot de passe |
| `src/survey/campaigns.service.ts` | Campagnes | Création idempotente (Phase 4.1), détail, objectif, statuts |
| `src/survey/responses.service.ts` | Entretiens | Enregistrement idempotent sur `client_uuid`, cloisonnement des lectures |
| `src/survey/migrate.ts` | Lanceur de migrations | Création du rôle `survey_app`, droits, rejeu sans effet |
| `src/survey/cli/migrate.ts` | Commande `survey:migrate` | Exécution explicite (jamais au démarrage) |
| `src/survey/cli/check-isolation.ts` | Commande `survey:check-isolation` | Prouve que `survey_app` ne touche pas aux tables de l'application |
| `src/survey/cli/create-admin.ts` | Commande `survey:create-admin` | Premier administrateur (mot de passe à changer) |
| `src/survey/cli/seed-questionnaire.ts` | Commande `survey:seed-questionnaire` | Publie le questionnaire V1 (**crée et active sa campagne**) |
| `src/survey/questionnaire/engine.ts` | Moteur de validation | Validation serveur des entretiens |
| `src/survey/questionnaire/seed.ts` | Publication du questionnaire | Idempotent, version publiée immuable |
| `src/survey/questionnaire/v1.json` | Questionnaire V1 | Définition et texte de consentement `consent-v1` |
| `src/survey/migrations/001_survey_schema.sql` | Schéma Survey | Comptes, campagnes, questionnaires, entretiens, audit |
| `src/survey/migrations/002_questionnaire_and_respondent.sql` | Questionnaire et répondant | Identité et contact séparés, immutabilité des versions |
| `src/survey/migrations/003_campaign_management.sql` | Gestion des campagnes | Description, dates, index |
| `src/survey/migrations/004_campaign_model.sql` | Modèle de campagne | Une seule campagne active, noms uniques, questionnaire exact lié |
| `src/survey/migrations/005_campaign_creation.sql` | Création de campagne | `target_interviews`, association à une version publiée |
| `src/survey/migrations/006_idempotency_keys.sql` | Clés d'idempotence (**Phase 4.1**) | Table `survey.idempotency_keys` (72 h) |

### 2.3 Migrations : contrôle explicite
- **Survey : 001, 002, 003, 004, 005, 006 — les six sont dans le manifeste**, dans `src/survey/migrations/`. Elles s'appliquent dans l'ordre du nom de fichier (`/^\d{3}_.+\.sql$/`).
- **Application principale :** `src/migrations/001_initial_schema.sql` et `002_admin_rbac.sql` (inchangées, identiques à la production).
- Le `Dockerfile` copie `src/survey/migrations` vers `dist/survey/migrations`, où `migrate.js` les lit (`__dirname/migrations`).

## 3. Exclusions (à ne jamais mettre dans le ZIP)
| Chemin / motif | Raison |
|---|---|
| `backend/tests/`, `backend/coverage/`, `jest*.config.js` | Tests et couverture : inutiles à l'image (le ZIP précédent n'en contenait aucun) |
| `backend/node_modules/` | Réinstallé par `npm ci` dans l'image |
| `backend/logs/`, `backend/uploads/` (s'ils existent) | Données d'exécution |
| `backend/.env*`, tout fichier de secrets | Jamais dans une archive |
| `backend/buildspec.yml`, `backend/create_db.sql` | Le buildspec est dans le projet CodeBuild ; script de création de base hors image |
| `survey/` | Front statique : déployé par Vercel, pas par App Runner |
| `frontend/`, `website/` | Autres applications |
| `docs/` (dont `docs/survey/`, `docs/security/`, `docs/technical-*/`, `docs/admin-captures/`) | Documentation, rapports d'audit, captures : confidentiels et sans rapport avec l'exécution |
| `*.pdf`, `*.odt` à la racine du dépôt (grilles tarifaires, CGU, enquête, observations) | Documents de travail |
| `scripts/`, `.github/`, `.vercel/`, `.git/` | Outillage et métadonnées |
| `*.md`, `*.test.ts`, `*.map` | Sans effet à l'exécution |
| Captures d'écran (`docs/**/screenshots`) | Hors périmètre |
| Fichiers temporaires (`*.tmp`, `*.log`, `.DS_Store`) | Sans rapport |

## 4. Procédure de vérification (le jour du gel)
Dans `backend/` :
```bash
# 1. Les 125 fichiers prévus existent et sont inchangés depuis l'établissement du manifeste
sha256sum -c ../docs/survey/launch/backend-zip-manifest.sha256        # attendu : 125 lignes « OK », aucune « FAILED »

# 2. Aucun fichier de src/ ne manque au manifeste (aucun ajout non prévu)
diff <(find src -type f | sort) <(awk '{print $2}' ../docs/survey/launch/backend-zip-manifest.sha256 | grep '^src/' | sort)   # attendu : aucune différence

# 3. Construire l'archive dans un dossier temporaire HORS dépôt
#    Linux / macOS (commande du script de déploiement) :
zip -qr "$TMPDIR/backend-src.zip" Dockerfile package.json package-lock.json tsconfig.json src -x "node_modules/*"
#    Poste Windows sans `zip` (cas de ce poste : `zip` est absent, donc scripts/deploy-backend.sh ne s'y exécute pas tel quel).
#    Python crée des chemins en « / », exigés par CodeBuild sous Linux (Compress-Archive de PowerShell 5.1 écrit des « \ » : à ne pas utiliser) :
python -m zipfile -c "$TMPDIR/backend-src.zip" Dockerfile package.json package-lock.json tsconfig.json src

unzip -Z1 "$TMPDIR/backend-src.zip" | grep -v '/$' | wc -l            # attendu : 125 (hors entrées de dossiers)
unzip -Z1 "$TMPDIR/backend-src.zip" | grep -c '\\'                     # attendu : 0 (aucun antislash)
unzip -Z1 "$TMPDIR/backend-src.zip" | grep -E '(^|/)(tests|docs|coverage|node_modules|logs|uploads)/|\.(pdf|odt|env|md|log)$|(^|/)\.env' ; echo "exclusions : $?"   # attendu : aucune ligne, code 1
unzip -Z1 "$TMPDIR/backend-src.zip" | grep -c '^src/survey/migrations/00[1-6]_'                   # attendu : 6
```
Ces commandes (étapes 2 et 3, variante Python) ont été exécutées le 2026-12-13 sur le dépôt local avec une archive de test, supprimée aussitôt : 125 fichiers, 0 antislash, 0 exclusion, 6 migrations.
Si une ligne échoue : arrêt, ne pas téléverser.

## 5. Limites
- Les empreintes sont celles des fichiers du **2026-12-13**. Toute modification ultérieure de `backend/src` (ou des 4 fichiers racine) impose de régénérer le manifeste avant le gel : c'est le rôle de l'étape « gel du code » du runbook.
- Fins de ligne : le dépôt local contient des fichiers en CRLF ; l'empreinte est celle des octets réels (ce que `zip` archive). La comparaison avec le ZIP de production du paragraphe 2 ignore les fins de ligne.
- Ce manifeste ne prouve pas que le contenu a été testé : voir `rapport-tests-lancement.md`.
