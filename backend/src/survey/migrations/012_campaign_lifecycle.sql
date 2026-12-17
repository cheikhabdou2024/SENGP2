-- SEN GP Survey : phase 1 — cycle de vie des campagnes, zones, affectations, objectifs par zone, evenements.
-- Migration incrementale (001 a 011 ne sont pas modifiees). Aucune table du schema public n'est touchee.
-- Additive : aucune colonne ni donnee existante n'est supprimee. A appliquer apres un instantane RDS.

-- ---------------------------------------------------------------------------------------------
-- 1. Statut « en pause » ; plusieurs campagnes peuvent etre « en cours » (les enquetes sont desormais rattachees par affectation).
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE c text;
BEGIN
    FOR c IN SELECT conname FROM pg_constraint
              WHERE conrelid = 'survey.campaigns'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%''draft''%''active''%''closed''%'
    LOOP
        EXECUTE format('ALTER TABLE survey.campaigns DROP CONSTRAINT %I', c);
    END LOOP;
END $$;
ALTER TABLE survey.campaigns
    ADD CONSTRAINT campaigns_status_check CHECK (status IN ('draft', 'active', 'paused', 'closed'));

DROP INDEX IF EXISTS survey.campaigns_single_active;

-- Regles garanties par la base : transitions autorisees uniquement, questionnaire obligatoire pour demarrer,
-- questionnaire fige des que la campagne a commence.
--   draft -> active | closed (abandon) ; active <-> paused ; active|paused -> closed ; closed est terminal.
CREATE OR REPLACE FUNCTION survey.campaign_rules() RETURNS trigger AS $$
BEGIN
    IF NEW.status IN ('active', 'paused') AND NEW.questionnaire_id IS NULL THEN
        RAISE EXCEPTION 'a campaign cannot start without a linked questionnaire' USING ERRCODE = '23000';
    END IF;
    IF TG_OP = 'UPDATE' THEN
        -- Un statut inconnu est laissé à la contrainte CHECK (message et code d'erreur dédiés).
        IF OLD.status IS DISTINCT FROM NEW.status AND NEW.status IN ('draft', 'active', 'paused', 'closed') AND NOT (
               (OLD.status = 'draft'  AND NEW.status IN ('active', 'closed'))
            OR (OLD.status = 'active' AND NEW.status IN ('paused', 'closed'))
            OR (OLD.status = 'paused' AND NEW.status IN ('active', 'closed'))
        ) THEN
            RAISE EXCEPTION 'campaign status transition % -> % is not allowed', OLD.status, NEW.status USING ERRCODE = '23000';
        END IF;
        IF OLD.status <> 'draft' AND (
            NEW.questionnaire_id IS DISTINCT FROM OLD.questionnaire_id
            OR NEW.questionnaire_version IS DISTINCT FROM OLD.questionnaire_version
        ) THEN
            RAISE EXCEPTION 'the questionnaire of a started campaign cannot be changed' USING ERRCODE = '23000';
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ---------------------------------------------------------------------------------------------
-- 2. Zones (referentiel hierarchique : region > departement > commune/quartier).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE survey.zones (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    parent_id   UUID REFERENCES survey.zones(id),
    name        VARCHAR(120) NOT NULL CHECK (length(btrim(name)) > 0),
    level       SMALLINT NOT NULL DEFAULT 1 CHECK (level BETWEEN 1 AND 4),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- Deux zones de meme nom (casse et accents ignores) ne coexistent pas sous le meme parent.
CREATE UNIQUE INDEX zones_parent_name_key
    ON survey.zones (COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), survey.fold_text(name));

-- ---------------------------------------------------------------------------------------------
-- 3. Affectations : quel enqueteur travaille sur quelle campagne (et ou, avec quel objectif).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE survey.campaign_assignments (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    campaign_id       UUID NOT NULL REFERENCES survey.campaigns(id) ON DELETE RESTRICT,
    investigator_id   UUID NOT NULL REFERENCES survey.accounts(id) ON DELETE RESTRICT,
    zone_id           UUID REFERENCES survey.zones(id),
    target_interviews INTEGER CHECK (target_interviews IS NULL OR target_interviews > 0),
    status            VARCHAR(10) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ended')),
    created_by        UUID REFERENCES survey.accounts(id) ON DELETE SET NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ended_at          TIMESTAMPTZ,
    UNIQUE (campaign_id, investigator_id)
);
CREATE INDEX campaign_assignments_investigator_idx ON survey.campaign_assignments (investigator_id) WHERE status = 'active';

-- Seul un compte de role enqueteur peut etre affecte.
CREATE FUNCTION survey.assignment_rules() RETURNS trigger AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM survey.accounts a WHERE a.id = NEW.investigator_id AND a.role = 'investigator') THEN
        RAISE EXCEPTION 'only an investigator account can be assigned to a campaign' USING ERRCODE = '23000';
    END IF;
    IF TG_OP = 'UPDATE' AND (NEW.campaign_id <> OLD.campaign_id OR NEW.investigator_id <> OLD.investigator_id) THEN
        RAISE EXCEPTION 'the campaign and investigator of an assignment cannot be changed' USING ERRCODE = '23000';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER campaign_assignments_rules
    BEFORE INSERT OR UPDATE ON survey.campaign_assignments
    FOR EACH ROW EXECUTE FUNCTION survey.assignment_rules();

-- ---------------------------------------------------------------------------------------------
-- 4. Objectifs par zone.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE survey.campaign_quotas (
    campaign_id       UUID NOT NULL REFERENCES survey.campaigns(id) ON DELETE RESTRICT,
    zone_id           UUID NOT NULL REFERENCES survey.zones(id),
    target_interviews INTEGER NOT NULL CHECK (target_interviews > 0),
    PRIMARY KEY (campaign_id, zone_id)
);

-- ---------------------------------------------------------------------------------------------
-- 5. Evenements de campagne (activation, pause, reprise, cloture) : historique en ajout seul.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE survey.campaign_events (
    id          BIGSERIAL PRIMARY KEY,
    campaign_id UUID NOT NULL REFERENCES survey.campaigns(id) ON DELETE RESTRICT,
    actor_id    UUID REFERENCES survey.accounts(id) ON DELETE SET NULL,
    event       VARCHAR(20) NOT NULL CHECK (event IN ('activated', 'paused', 'resumed', 'closed')),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX campaign_events_campaign_idx ON survey.campaign_events (campaign_id, created_at);
