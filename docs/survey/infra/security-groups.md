# Groupes de sécurité — SEN GP Survey (préparés, NON créés : porte G2)

| Groupe | Règle | Détail |
|---|---|---|
| `sengp-survey-apprunner` (nouveau, attaché au connecteur VPC dédié) | **Sortie** TCP 5432 | destination = groupe de sécurité RDS **uniquement** (référence de groupe, jamais `0.0.0.0/0`). Aucune autre sortie vers le VPC. |
| `sengp-survey-apprunner` | **Entrée** | aucune règle (un connecteur VPC n'a pas d'entrée) |
| Groupe de sécurité RDS (existant) | **Entrée** TCP 5432 | **une** règle permanente supplémentaire, source = `sengp-survey-apprunner`. Les règles existantes ne sont pas modifiées. |
| Groupe de sécurité RDS (existant) | Entrée TCP 5432 **temporaire** (G3) | source = groupe du relais SSM `sengp-nat` **uniquement**, retirée à la fin de G4d. Jamais d'ouverture à Internet. |

Le connecteur VPC dédié et le groupe `sengp-survey-apprunner` sont distincts de ceux de SEN GP ; le connecteur et le groupe de `sengp-backend` ne sont pas modifiés.

**Rappel.** Le connecteur VPC ne concerne que la **sortie** du service vers RDS. Il ne rend PAS le service privé en entrée : l'URL `*.awsapprunner.com` du service est publique dès sa création (voir waf.md et architecture-service-survey.md).
