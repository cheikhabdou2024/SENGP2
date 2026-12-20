# SEN GP Survey — documentation (V4)

- [`architecture-service-survey.md`](architecture-service-survey.md) — architecture du service isolé, flux réseau, rôles et privilèges SQL, limiteur, `trust proxy`, routes, URL de l'API et CSP.
- [`data-erasure-procedure.md`](data-erasure-procedure.md) — suppression des données des répondants (clé d'effacement indépendante et versionnée, registre externe, référence perdue) ; prérequis de toute collecte réelle.
- [`guide-actions-administrateur.md`](guide-actions-administrateur.md) — les quatre actions de l'administrateur avant l'ouverture, pas à pas (alertes, SES, 2FA, affectations, validation juridique)
- [`tableau-avancement.md`](tableau-avancement.md) — avancement page par page et par phase, reste à faire (20/12/2026)
- [`conformite-et-exploitation.md`](conformite-et-exploitation.md) — conservation 24 mois, registre des demandes d'effacement, registre des traitements et AIPD (projets), objectifs de reprise, essai de restauration, surveillance et procédures d'exploitation.
- [`launch/runbook-lancement.md`](launch/runbook-lancement.md) — portes G0 à G9 (non exécutées) et retour arrière.
- [`infra/`](infra/) — politiques IAM, groupes de sécurité, WAF, CloudWatch et buildspec **préparés, non créés**.

Le questionnaire V1 (`backend/src/survey/questionnaire/v1.json`) ne peut être publié qu'après validation juridique du consentement et mise en service de la procédure d'effacement.
