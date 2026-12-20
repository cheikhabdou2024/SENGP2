-- SEN GP Survey : création d'une campagne (interface 03). Migration incrémentale : 001 à 004 ne sont pas modifiées.
-- Aucune table de l'application (schéma public) n'est touchée. Exécutée dans une transaction.

-- ---------------------------------------------------------------------------------------------
-- Objectif de collecte (facultatif) : nombre d'entretiens souhaité. NULL = non renseigné (jamais de valeur par défaut).
-- ---------------------------------------------------------------------------------------------
ALTER TABLE survey.campaigns ADD COLUMN target_interviews INTEGER;
ALTER TABLE survey.campaigns
    ADD CONSTRAINT campaigns_target_interviews_check CHECK (target_interviews IS NULL OR target_interviews > 0);

-- ---------------------------------------------------------------------------------------------
-- Un questionnaire publié est une version réutilisable : une NOUVELLE campagne doit pouvoir être associée à une
-- version déjà publiée. La migration 004 imposait que le questionnaire appartienne à la campagne qui le porte
-- (clé composite incluant campaign_id), ce qui interdisait toute association à une autre campagne.
-- On garde l'exactitude (identifiant + version, imposée par la base) sans l'exigence d'appartenance.
-- questionnaires.campaign_id reste la campagne d'origine de la version (historique), jamais modifiable une fois publiée.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE survey.questionnaires
    ADD CONSTRAINT questionnaires_id_version_key UNIQUE (id, version);

ALTER TABLE survey.campaigns DROP CONSTRAINT campaigns_questionnaire_fk;
ALTER TABLE survey.campaigns
    ADD CONSTRAINT campaigns_questionnaire_fk
    FOREIGN KEY (questionnaire_id, questionnaire_version)
    REFERENCES survey.questionnaires (id, version);
