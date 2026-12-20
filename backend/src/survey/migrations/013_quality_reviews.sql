-- SEN GP Survey : phase 3 — contrôle qualité des entretiens (revues en AJOUT SEUL).
-- Migration incrementale (001 a 012 inchangees). Aucune table du schema public n'est touchee. Additive : aucune donnee existante n'est modifiee.
--
-- Les reponses (survey.responses, survey.answers) ne sont JAMAIS modifiees par le controle : le statut d'un entretien est le DERNIER evenement de revue.
--   - revue automatique : reviewer_id NULL, uniquement des signalements (decision « flagged ») ecrits a la soumission ;
--   - revue humaine : superviseur de l'equipe ou administrateur (decision valid | flagged | rejected, avec un motif d'une liste fermee).
-- Aucun texte libre et aucune donnee de repondant dans cette table.

CREATE TABLE survey.response_reviews (
    id           BIGSERIAL PRIMARY KEY,
    response_id  UUID NOT NULL REFERENCES survey.responses(id) ON DELETE CASCADE,
    reviewer_id  UUID REFERENCES survey.accounts(id) ON DELETE RESTRICT,
    decision     VARCHAR(10) NOT NULL CHECK (decision IN ('flagged', 'valid', 'rejected')),
    reason_code  VARCHAR(40) NOT NULL CHECK (reason_code IN (
                   -- signalements automatiques
                   'too_fast', 'straight_lining', 'many_skips', 'probable_duplicate', 'odd_hours',
                   -- motifs humains
                   'incoherent_answers', 'suspected_fabrication', 'confirmed_duplicate', 'consent_doubt', 'checked', 'other')),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- Une revue automatique ne peut que signaler : jamais valider ni rejeter.
    CONSTRAINT reviews_auto_only_flags CHECK (reviewer_id IS NOT NULL OR decision = 'flagged'),
    -- Les motifs automatiques ne sont pas des decisions humaines et inversement.
    CONSTRAINT reviews_reason_matches_author CHECK (
        (reviewer_id IS NULL AND reason_code IN ('too_fast', 'straight_lining', 'many_skips', 'probable_duplicate', 'odd_hours'))
        OR (reviewer_id IS NOT NULL AND reason_code IN ('incoherent_answers', 'suspected_fabrication', 'confirmed_duplicate', 'consent_doubt', 'checked', 'other'))),
    -- « valid » s'accompagne du motif « checked », « flagged » et « rejected » d'un motif d'anomalie.
    CONSTRAINT reviews_decision_reason CHECK (
        reviewer_id IS NULL
        OR (decision = 'valid' AND reason_code = 'checked')
        OR (decision IN ('flagged', 'rejected') AND reason_code <> 'checked'))
);
CREATE INDEX response_reviews_response_idx ON survey.response_reviews (response_id, id DESC);

-- Historique en ajout seul : aucune modification d'une revue, pour personne.
CREATE FUNCTION survey.reviews_rules() RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        RAISE EXCEPTION 'review history is append-only' USING ERRCODE = '23000';
    END IF;
    IF NEW.reviewer_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM survey.accounts a WHERE a.id = NEW.reviewer_id AND a.role IN ('supervisor', 'survey_admin')
    ) THEN
        RAISE EXCEPTION 'only a supervisor or an administrator can review an interview' USING ERRCODE = '23000';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER response_reviews_rules
    BEFORE INSERT OR UPDATE ON survey.response_reviews
    FOR EACH ROW EXECUTE FUNCTION survey.reviews_rules();
