# Groupes de sécurité — SEN GP Survey (CRÉÉS à la porte G2, 15 décembre 2026)

Architecture réelle : RDS **dédiée** `sengp-survey-db`, sous-réseaux privés dédiés, **aucune règle ajoutée** sur les groupes de sécurité de SEN GP (`sengp-rds-sg`, `sengp-apprunner-sg`, `sengp-nat-sg`).

| Groupe | Règle | Détail |
|---|---|---|
| `sengp-survey-apprunner` (attaché au connecteur VPC `sengp-survey-vpc-connector`) | **Sortie** TCP 5432 | destination = `sengp-survey-rds` **uniquement** (référence de groupe). La règle de sortie par défaut (tout) a été supprimée. |
| `sengp-survey-apprunner` | **Entrée** | aucune règle |
| `sengp-survey-rds` (RDS `sengp-survey-db`) | **Entrée** TCP 5432 | **une** règle permanente, source = `sengp-survey-apprunner`. Aucune règle de sortie (la règle par défaut a été supprimée). |
| `sengp-survey-rds` | Entrée TCP 5432 **temporaire** (G3 → fin de G4d) | source = groupe du relais SSM `sengp-nat-sg` **uniquement**, à créer à G3 (autorisation distincte) et à retirer à la fin de G4d. Jamais d'ouverture à Internet. |

## Réseau
- Deux sous-réseaux privés dédiés dans le VPC par défaut : `sengp-survey-a` (172.31.210.0/24, us-east-1a) et `sengp-survey-b` (172.31.211.0/24, us-east-1b).
- Table de routage dédiée `sengp-survey-isolated` : **route locale seulement, aucune route Internet** (ni passerelle Internet, ni NAT).
- Conséquence : le service HTTP ne peut joindre que PostgreSQL. Il n'a besoin d'aucune autre connexion sortante (la récupération de l'image, l'injection des secrets et les journaux sont assurées par la plateforme App Runner, hors du connecteur). Aucun NAT ni endpoint VPC n'est justifié à ce stade. Le registre DynamoDB (G9) n'est utilisé que par les CLI d'effacement de l'opérateur, jamais par le service HTTP.
- Groupe de sous-réseaux RDS dédié `sengp-survey-db-subnet`.

**Rappel.** Le connecteur VPC ne concerne que la **sortie** du service vers RDS. Il ne rend PAS le service privé en entrée : l'URL `*.awsapprunner.com` du service est publique dès sa création (voir `waf.md` et `architecture-service-survey.md`).
