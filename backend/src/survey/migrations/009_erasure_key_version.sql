-- SEN GP Survey : version de la clé d'effacement (S1, correctif de conception). Exécuté sous `SET ROLE survey_owner`.
-- Les migrations 001 à 008 ne sont pas modifiées. La clé d'effacement est désormais INDÉPENDANTE du secret des jetons et versionnée :
-- chaque référence porte la version de la clé qui a servi à calculer son HMAC, pour que la rotation d'une clé n'invalide aucune référence émise.

ALTER TABLE survey.responses ADD COLUMN erasure_key_version INTEGER;
ALTER TABLE survey.responses ADD CONSTRAINT responses_erasure_key_version_check
    CHECK ((erasure_ref_hmac IS NULL) = (erasure_key_version IS NULL) AND (erasure_key_version IS NULL OR erasure_key_version BETWEEN 1 AND 9999));

ALTER TABLE survey.erasure_log ADD COLUMN key_version INTEGER NOT NULL DEFAULT 1 CHECK (key_version BETWEEN 1 AND 9999);
ALTER TABLE survey.erasure_log ADD COLUMN operation_id UUID NOT NULL DEFAULT gen_random_uuid();
