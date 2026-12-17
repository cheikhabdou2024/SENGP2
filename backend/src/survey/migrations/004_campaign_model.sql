-- SEN GP Survey : consolidation du modèle des campagnes. Aucune table de l'application (schéma public) n'est touchée.
-- Cette migration est exécutée dans UNE transaction : si un contrôle échoue, rien n'est appliqué.

-- ---------------------------------------------------------------------------------------------
-- D. Recherche et noms : pliage insensible à la casse et aux accents, sans extension PostgreSQL (pas d'unaccent).
--    Défini en premier : les contrôles et l'index d'unicité ci-dessous l'utilisent.
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION survey.fold_text(t text) RETURNS text AS $$
    SELECT lower(
        translate(
            regexp_replace(
                replace(replace(replace(replace(coalesce(t, ''), 'Œ', 'OE'), 'œ', 'oe'), 'Æ', 'AE'), 'æ', 'ae'),
                '[' || chr(768) || '-' || chr(879) || ']', '', 'g'),
            'ÀÂÄÁÃÅÇÉÈÊËÍÌÎÏÑÓÒÔÖÕÚÙÛÜÝŸàâäáãåçéèêëíìîïñóòôöõúùûüýÿ’‘',
            'AAAAAACEEEEIIIINOOOOOUUUUYYaaaaaaceeeeiiiinooooouuuuyy''''')
    )
$$ LANGUAGE sql IMMUTABLE;

-- ---------------------------------------------------------------------------------------------
-- Contrôles préalables : la migration s'arrête AVANT toute modification si les données existantes les violent.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
    dup text;
BEGIN
    -- A. au plus une campagne « en cours »
    IF (SELECT COUNT(*) FROM survey.campaigns WHERE status = 'active') > 1 THEN
        RAISE EXCEPTION 'Plusieurs campagnes sont « en cours » : n''en laisser qu''une avant d''appliquer cette migration';
    END IF;

    -- Noms : deux campagnes identiques une fois pliés (casse, accents, apostrophes) ne peuvent pas coexister.
    SELECT string_agg(grp, ' ; ' ORDER BY grp) INTO dup
      FROM (
            SELECT '[' || string_agg('« ' || name || ' »', ', ' ORDER BY created_at, id) || ']' AS grp
              FROM survey.campaigns
             GROUP BY survey.fold_text(name)
            HAVING COUNT(*) > 1
           ) d;
    IF dup IS NOT NULL THEN
        RAISE EXCEPTION 'Des campagnes ont des noms identiques une fois la casse et les accents ignorés : %. Renommez-en au moins une avant d''appliquer cette migration', dup;
    END IF;
END $$;

-- Unicité des noms garantie par la base (deux créations simultanées ne peuvent plus produire de doublon).
CREATE UNIQUE INDEX campaigns_name_folded_key ON survey.campaigns (survey.fold_text(name));

-- ---------------------------------------------------------------------------------------------
-- A. Une seule campagne « en cours » à la fois (l'application enquêteur ne choisit pas de campagne).
-- ---------------------------------------------------------------------------------------------
-- Index unique partiel : au plus une ligne peut avoir le statut « active », même si deux demandes se croisent.
CREATE UNIQUE INDEX campaigns_single_active ON survey.campaigns ((TRUE)) WHERE status = 'active';

-- ---------------------------------------------------------------------------------------------
-- B. La campagne conserve la référence EXACTE du questionnaire publié qu'elle utilise.
-- ---------------------------------------------------------------------------------------------
-- Clé candidate permettant une clé étrangère composite (le questionnaire appartient bien à CETTE campagne).
ALTER TABLE survey.questionnaires
    ADD CONSTRAINT questionnaires_id_campaign_version_key UNIQUE (id, campaign_id, version);

ALTER TABLE survey.campaigns
    ADD COLUMN questionnaire_id      UUID,
    ADD COLUMN questionnaire_version INTEGER;

ALTER TABLE survey.campaigns
    ADD CONSTRAINT campaigns_questionnaire_fk
    FOREIGN KEY (questionnaire_id, id, questionnaire_version)
    REFERENCES survey.questionnaires (id, campaign_id, version);

-- Identifiant et version vont ensemble.
ALTER TABLE survey.campaigns
    ADD CONSTRAINT campaigns_questionnaire_pair_check CHECK ((questionnaire_id IS NULL) = (questionnaire_version IS NULL));

-- Reprise de l'existant : une campagne déjà lancée ou terminée garde la version qui lui était servie
-- (la version publiée la plus récente), sans modifier aucune réponse.
UPDATE survey.campaigns c
   SET questionnaire_id = q.id, questionnaire_version = q.version
  FROM (
        SELECT DISTINCT ON (campaign_id) id, campaign_id, version
          FROM survey.questionnaires
         WHERE status = 'published'
         ORDER BY campaign_id, version DESC, created_at DESC
       ) q
 WHERE q.campaign_id = c.id
   AND c.status IN ('active', 'closed')
   AND c.questionnaire_id IS NULL;

-- Règles garanties par la base elle-même :
--  * on ne démarre pas une campagne sans questionnaire associé ;
--  * le questionnaire d'une campagne commencée (en cours ou terminée) ne change plus.
CREATE FUNCTION survey.campaign_rules() RETURNS trigger AS $$
BEGIN
    IF NEW.status = 'active' AND NEW.questionnaire_id IS NULL THEN
        RAISE EXCEPTION 'a campaign cannot be active without a linked questionnaire' USING ERRCODE = '23000';
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.status <> 'draft' AND (
        NEW.questionnaire_id IS DISTINCT FROM OLD.questionnaire_id
        OR NEW.questionnaire_version IS DISTINCT FROM OLD.questionnaire_version
    ) THEN
        RAISE EXCEPTION 'the questionnaire of a started campaign cannot be changed' USING ERRCODE = '23000';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER campaigns_rules
    BEFORE INSERT OR UPDATE ON survey.campaigns
    FOR EACH ROW EXECUTE FUNCTION survey.campaign_rules();

-- Un entretien enregistré avec un questionnaire doit utiliser celui de sa campagne, et garde sa campagne,
-- son questionnaire et sa version pour toujours (historique conservé).
CREATE FUNCTION survey.response_matches_campaign() RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF NEW.campaign_id IS DISTINCT FROM OLD.campaign_id
           OR NEW.questionnaire_id IS DISTINCT FROM OLD.questionnaire_id
           OR NEW.questionnaire_version IS DISTINCT FROM OLD.questionnaire_version THEN
            RAISE EXCEPTION 'the campaign and questionnaire of a recorded response cannot be changed' USING ERRCODE = '23000';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.questionnaire_id IS NOT NULL THEN
        IF NOT EXISTS (
            SELECT 1 FROM survey.campaigns c
             WHERE c.id = NEW.campaign_id
               AND c.questionnaire_id = NEW.questionnaire_id
               AND (NEW.questionnaire_version IS NULL OR c.questionnaire_version = NEW.questionnaire_version)
        ) THEN
            RAISE EXCEPTION 'the response must use the questionnaire linked to its campaign' USING ERRCODE = '23000';
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER responses_match_campaign
    BEFORE INSERT OR UPDATE ON survey.responses
    FOR EACH ROW EXECUTE FUNCTION survey.response_matches_campaign();
