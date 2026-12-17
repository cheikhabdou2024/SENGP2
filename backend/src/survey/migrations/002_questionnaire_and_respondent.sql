-- SEN GP Survey : phase 2 (moteur de questionnaire).
-- Aucune table de l'application (schéma public) n'est touchée.

-- La réponse retient la version EXACTE du questionnaire utilisée pendant l'entretien.
ALTER TABLE survey.responses
    ADD COLUMN questionnaire_id UUID REFERENCES survey.questionnaires(id);
CREATE INDEX responses_questionnaire_idx ON survey.responses (questionnaire_id);

-- Identité du répondant (prénom, nom) : enregistrée à part des réponses, comme le contact.
CREATE TABLE survey.respondent_identity (
    response_id  UUID PRIMARY KEY REFERENCES survey.responses(id) ON DELETE CASCADE,
    first_name   VARCHAR(80) NOT NULL,
    last_name    VARCHAR(80) NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Le contact de la question 14 est un texte libre : on ne devine pas son type à l'écran.
ALTER TABLE survey.respondent_contacts DROP CONSTRAINT respondent_contacts_contact_kind_check;
ALTER TABLE survey.respondent_contacts
    ADD CONSTRAINT respondent_contacts_contact_kind_check
    CHECK (contact_kind IN ('phone', 'email', 'whatsapp', 'other'));

-- Un questionnaire publié est immuable : on ne corrige pas une version, on en publie une nouvelle.
CREATE FUNCTION survey.forbid_published_questionnaire_edit() RETURNS trigger AS $$
BEGIN
    IF OLD.status <> 'draft' AND (
        NEW.definition IS DISTINCT FROM OLD.definition
        OR NEW.version IS DISTINCT FROM OLD.version
        OR NEW.campaign_id IS DISTINCT FROM OLD.campaign_id
    ) THEN
        RAISE EXCEPTION 'a published questionnaire version is immutable';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER questionnaires_immutable
    BEFORE UPDATE ON survey.questionnaires
    FOR EACH ROW EXECUTE FUNCTION survey.forbid_published_questionnaire_edit();
