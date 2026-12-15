# Performance du limiteur Survey — enquête et benchmark reproductible

## Constat de départ
Lors de la passe complète Node 26, le test de coût du limiteur avait relevé : réservation + finalisation **p95 = 29,2 ms**, **max = 1 151 ms** (Node 24 : 6,0 ms / 81,8 ms). Ce résultat avait été attribué à du « bruit » **sans preuve**. Cette note remplace cette hypothèse par des mesures.

## Outil (reproductible)
`backend/tests-survey/bench/limiter-bench.ts` (lanceur `npm run survey:bench`), base PostgreSQL jetable locale (garde-fou `*_test`). Il mesure, par niveau de concurrence (1, 4, 8, 10 connexions simultanées au plus : `survey_app` est limité à 15 connexions, 3 pour le pool de l'application), sur plusieurs passes :
- latence PostgreSQL de base (`SELECT 1`) ;
- **temps d'exécution côté serveur** de `rate_reserve_login` (échantillon via `EXPLAIN ANALYZE`, sans réseau ni pilote) ;
- latence de **réservation**, de **finalisation**, de **consommation**, vues du client ;
- scénario d'**équipe** : toutes les connexions partagent **une seule adresse** (verrous consultatifs communs) ;
- **flux de connexion** phase par phase (réservation → vérification bcrypt + lecture du compte → finalisation) et connexion **HTTP** complète ;
- pour chaque passe : points de contrôle (checkpoints) PostgreSQL, **délai de la boucle d'événements Node**, **pauses du ramasse-miettes**, et position temporelle des 5 opérations les plus lentes ;
- l'option `--synchronous-commit off` (expérience de diagnostic **uniquement**, jamais un réglage de production).

Workflow Linux manuel : `.github/workflows/survey-bench.yml` (Node 24 et 26, PostgreSQL 16, deux coûts bcrypt, résultats en artefact). **Il n'a pas été exécuté** (rien n'est poussé) : les mesures Linux restent à produire.

## Résultats locaux (Windows 10, AMD A10-9600P 4 cœurs, PostgreSQL 16.16 embarqué, Node 26.15.0, `fsync=on`, 600 opérations par phase)
Moyenne des p95 par passe (ms) ; « srv » = exécution côté serveur.

| Concurrence | réservation p50 / p95 | finalisation p95 | consommation p95 | srv réservation p95 | réservation, adresse partagée p50 / p95 |
|---:|---|---:|---:|---:|---|
| 1 | 2,1 / 2,9 | 2,3 | 2,3 | 1,1 | 1,7 / 2,2 |
| 4 | 3,1 / 4,1 | 4,5 | 3,6 | 1,5–1,9 | 4,7 / 6,8 |
| 10 | 6,5–7,0 / 20–25 | 19,7 | 12,2 | 2,3–3,4 | 14,6 / 20,9 |

Flux de connexion complet (coût bcrypt 4), p95 : ≈ 9 ms (concurrence 1), 24–36 ms (4), 70–88 ms (10).

## Ce que les mesures établissent
1. **Le surcoût du limiteur est faible.** Une consommation ajoute ≈ 2 ms au p95 à concurrence 1. Le temps d'exécution **côté serveur** de la réservation reste à ≈ 1–2 ms (≈ 2–5 ms à concurrence 10, avec une passe isolée à 10 ms au p95) : c'est la requête SQL, pas le verrouillage, qui est rapide.
2. **La hausse avec la concurrence est de la file d'attente de la machine** : à concurrence 10 sur 4 cœurs, le client Node, 10 processus PostgreSQL et l'antivirus se partagent les mêmes cœurs ; la latence vue du client monte (p95 ≈ 20–25 ms) alors que l'exécution serveur reste de l'ordre de 2–5 ms. Les adresses partagées ajoutent un facteur ≈ 2 (sérialisation par verrou consultatif : p50 14,6 ms contre 6,5 ms), sans valeur extrême (max 29 ms) : acceptable pour une équipe de 40 personnes derrière une adresse, très inférieur au coût de bcrypt (≈ 250 ms au coût réel 12).
3. **Les arrêts d'environ 1 s existent et sont reproduits** (réservation 1 009 ms à concurrence 1 ; finalisation 1 066 ms à concurrence 4 ; 821 ms à concurrence 10 ; 3 passes sur 18 par série), **mais ils ne sont pas dus au limiteur** :
   - le temps d'exécution **côté serveur** de l'échantillon de réservations des mêmes passes reste ≤ 2,4 ms (concurrence 1 et 4) et ≤ 10,8 ms (concurrence 10) : la requête n'est pas lente ;
   - la **boucle d'événements** du client n'a jamais dépassé 41 ms et le ramasse-miettes 15 ms pendant ces passes : ce n'est pas un blocage du processus Node ;
   - les **checkpoints** PostgreSQL pendant ces passes : 0 ;
   - ils frappent aussi d'**autres opérations** que le limiteur (connexions HTTP complètes, vérification bcrypt, ouverture de connexions : jusqu'à 570–620 ms) ;
   - ils se produisent aussi, à fréquence comparable, avec le **vidage du journal au COMMIT désactivé** (3 passes sur 18, maximum 726 ms) : l'hypothèse « fsync » n'est donc **pas confirmée**.
   Cause exacte **non identifiée** (piles réseau locales de Windows, antivirus, ordonnancement de la machine : hypothèses non démontrées). Je ne la qualifie plus de « bruit » et je ne prétends pas l'avoir expliquée.

## Décision
**Le limiteur n'est pas réécrit** : le problème de latence n'est pas reproduit au niveau du limiteur (exécution serveur ≈ 1–5 ms, surcoût ≈ 2 ms, aucun mécanisme de verrou pathologique). Les arrêts d'environ 1 s relèvent de l'environnement de mesure et doivent être **réévalués sous Linux** :

**À faire après autorisation de push** : lancer `survey-bench.yml` (Node 24 et 26) et comparer : (a) si des arrêts d'environ 1 s apparaissent aussi sur Linux, relever l'opération touchée, le délai de boucle et le temps serveur pour trancher ; (b) vérifier le p95 de la réservation à concurrence 10 avec l'adresse partagée ; (c) mesurer le coût bcrypt 12 réel du flux de connexion.

**Critères proposés d'acceptation (à valider)** : surcoût p95 du limiteur ≤ 10 ms à concurrence 1 et 4 ; p95 de la réservation sur adresse partagée ≤ 50 ms à concurrence 10 ; aucune valeur > 500 ms attribuable au temps d'exécution serveur.
