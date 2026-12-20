# CloudWatch — SEN GP Survey (préparé, NON créé)

- Groupes de journaux du service App Runner Survey : **rétention 30 jours** (à positionner après leur création, porte G5).
- Format : une ligne JSON par événement, champs de la liste blanche de `backend/src/survey/log.ts` (jamais d'e-mail, d'adresse IP, de nom, de jeton, de corps de requête ni de réponse).

## Filtres de métriques proposés (motifs sur le champ `event`)
| Métrique | Motif | Usage |
|---|---|---|
| `SurveyRateAlert` | `{ $.event = "rate_alert" }` | franchissement des seuils d'alerte (compte : 40 échecs au total, adresse : 75 échecs / 150 tentatives) ; la dimension utile est `bucket` |
| `SurveyRateLimited` | `{ $.event = "rate_limited" }` | 429 émis par le limiteur |
| `SurveyLimiterUnavailable` | `{ $.event = "limiter_unavailable" }` | stockage du limiteur indisponible (503) |
| `SurveyDbError` | `{ $.event = "db_error" || $.event = "db_pool_error" || $.event = "auth_lookup_failed" }` | base indisponible |
| `SurveyStartupFailed` | `{ $.event = "startup_failed" }` | refus de démarrer (configuration non conforme) |

## Alarme de pulvérisation de mots de passe (au lieu d'un blocage global)
Un blocage global permettrait de verrouiller tous les accès à volonté. À la place : alarme sur `SurveyRateAlert` (`bucket = login_ip_failure`) ≥ 3 en 15 minutes, ou `SurveyRateLimited` élevé, notifiée à l'opérateur.

## Créé le 16 décembre 2026 (phase 7)
Tableau de bord sengp-survey ; alarmes sengp-survey-rds-cpu, rds-free-storage, rds-connections, rds-freeable-memory, apprunner-5xx, SurveyRetentionFailed (filtre sur retention_job_failed) ; abonnement aux événements RDS sengp-survey-db-events (sauvegarde, panne, reprise, disponibilité, stockage faible, suppression) ; toutes les alarmes notifient le sujet SNS sengp-survey-alerts. Voir ../conformite-et-exploitation.md §7.
