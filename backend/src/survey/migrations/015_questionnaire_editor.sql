-- SEN GP Survey : phase 6 — éditeur de questionnaires (brouillon -> publié -> retiré), versions de consentement validées.
-- Migration incrementale (001 a 014 inchangees). Aucune table du schema public n'est touchee. Additive : aucune donnee existante n'est modifiee
-- (les versions deja publiees gardent leur contenu ; seule une famille « family_key » est deduite de leur cle).

-- Un questionnaire cree dans l'editeur n'a pas de campagne d'origine ; il est associe a une campagne plus tard (migration 005).
ALTER TABLE survey.questionnaires ALTER COLUMN campaign_id DROP NOT NULL;

ALTER TABLE survey.questionnaires
    ADD COLUMN family_key            VARCHAR(60),
    ADD COLUMN created_by            UUID REFERENCES survey.accounts(id) ON DELETE SET NULL,
    ADD COLUMN updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ADD COLUMN consent_validated_at  TIMESTAMPTZ,
    ADD COLUMN consent_validated_by  UUID REFERENCES survey.accounts(id) ON DELETE SET NULL;

-- Famille = enquete (ex. « voyageurs-gp ») ; chaque version publiee en est une revision immuable.
UPDATE survey.questionnaires SET family_key = left(definition ->> 'key', 60) WHERE family_key IS NULL AND definition ? 'key';
CREATE UNIQUE INDEX questionnaires_family_version_key ON survey.questionnaires (family_key, version) WHERE family_key IS NOT NULL;

-- Garde-fous poses par la BASE, quelle que soit l'application : le role applicatif ne peut que creer un BROUILLON, le publier avec la
-- confirmation juridique enregistree (qui, quand), puis le retirer. Un questionnaire retire ne change plus ; un publie ne revient jamais en brouillon.
CREATE FUNCTION survey.questionnaire_editor_rules() RETURNS trigger AS $$
BEGIN
    IF current_user = 'survey_app' THEN
        IF TG_OP = 'INSERT' THEN
            IF NEW.status <> 'draft' THEN RAISE EXCEPTION 'a questionnaire is created as a draft' USING ERRCODE = '23000'; END IF;
            IF NEW.campaign_id IS NOT NULL THEN RAISE EXCEPTION 'an edited questionnaire has no origin campaign' USING ERRCODE = '23000'; END IF;
            IF NEW.consent_validated_at IS NOT NULL OR NEW.consent_validated_by IS NOT NULL THEN RAISE EXCEPTION 'consent validation is recorded at publication' USING ERRCODE = '23000'; END IF;
        ELSE
            IF OLD.status = 'retired' THEN RAISE EXCEPTION 'a retired questionnaire cannot change' USING ERRCODE = '23000'; END IF;
            IF OLD.status = 'published' AND NEW.status NOT IN ('published', 'retired') THEN RAISE EXCEPTION 'a published questionnaire can only be retired' USING ERRCODE = '23000'; END IF;
            IF OLD.status = 'draft' AND NEW.status NOT IN ('draft', 'published') THEN RAISE EXCEPTION 'a draft can only be published' USING ERRCODE = '23000'; END IF;
            IF OLD.status = 'draft' AND NEW.status = 'published' AND (NEW.consent_validated_at IS NULL OR NEW.consent_validated_by IS NULL) THEN
                RAISE EXCEPTION 'publication requires the recorded consent validation' USING ERRCODE = '23000';
            END IF;
            IF OLD.status = 'draft' AND NEW.status = 'draft' AND (NEW.consent_validated_at IS NOT NULL OR NEW.consent_validated_by IS NOT NULL) THEN
                RAISE EXCEPTION 'consent validation is recorded at publication' USING ERRCODE = '23000';
            END IF;
        END IF;
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.status <> 'draft' AND (
        NEW.family_key IS DISTINCT FROM OLD.family_key
        OR NEW.consent_validated_at IS DISTINCT FROM OLD.consent_validated_at
        OR NEW.consent_validated_by IS DISTINCT FROM OLD.consent_validated_by
    ) THEN
        RAISE EXCEPTION 'a published questionnaire version is immutable' USING ERRCODE = '23000';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER questionnaires_editor_rules
    BEFORE INSERT OR UPDATE ON survey.questionnaires
    FOR EACH ROW EXECUTE FUNCTION survey.questionnaire_editor_rules();
