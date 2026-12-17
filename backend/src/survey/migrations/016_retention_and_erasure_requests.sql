-- SEN GP Survey : phase 7 — conservation limitee des donnees, purge automatique, registre des demandes d'effacement.
-- Migration incrementale (001 a 015 ne sont pas modifiees). Additive : aucune donnee existante n'est supprimee ni modifiee.
-- Exécutée sous `SET ROLE survey_owner`. A appliquer apres un instantane RDS.

-- ---------------------------------------------------------------------------------------------
-- 1. Date de cloture et duree de conservation d'une campagne.
--    Decision : 24 mois apres la cloture. Jamais moins de 24 mois (protection contre une destruction anticipee par erreur) ; maximum 10 ans.
--    La date de cloture est posee PAR LA BASE au passage a « closed » ; elle ne peut plus etre modifiee. La duree ne change plus apres la cloture.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE survey.campaigns ADD COLUMN closed_at TIMESTAMPTZ;
ALTER TABLE survey.campaigns ADD COLUMN retention_months INTEGER NOT NULL DEFAULT 24 CHECK (retention_months BETWEEN 24 AND 120);

UPDATE survey.campaigns c
   SET closed_at = COALESCE((SELECT MIN(e.created_at) FROM survey.campaign_events e WHERE e.campaign_id = c.id AND e.event = 'closed'), NOW())
 WHERE c.status = 'closed' AND c.closed_at IS NULL;

CREATE FUNCTION survey.campaign_closed_stamp() RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        NEW.closed_at := CASE WHEN NEW.status = 'closed' THEN NOW() ELSE NULL END;
        RETURN NEW;
    END IF;
    IF OLD.status = 'closed' THEN
        NEW.closed_at := OLD.closed_at;
        IF NEW.retention_months IS DISTINCT FROM OLD.retention_months THEN
            RAISE EXCEPTION 'the retention period of a closed campaign cannot be changed' USING ERRCODE = '23000';
        END IF;
    ELSIF NEW.status = 'closed' THEN
        NEW.closed_at := NOW();
    ELSE
        NEW.closed_at := NULL;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER campaigns_closed_stamp
    BEFORE INSERT OR UPDATE ON survey.campaigns
    FOR EACH ROW EXECUTE FUNCTION survey.campaign_closed_stamp();

-- ---------------------------------------------------------------------------------------------
-- 2. Notification « conservation proche ».
-- ---------------------------------------------------------------------------------------------
ALTER TABLE survey.notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE survey.notifications
    ADD CONSTRAINT notifications_kind_check CHECK (kind IN ('assignment', 'target_reached', 'inactive_investigator', 'to_review', 'retention_due'));

-- ---------------------------------------------------------------------------------------------
-- 3. Historique des purges (ajout seul, aucune donnee personnelle : identifiant de campagne et nombre de lignes).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE survey.retention_runs (
    id               BIGSERIAL PRIMARY KEY,
    run_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    campaign_id      UUID NOT NULL REFERENCES survey.campaigns(id) ON DELETE RESTRICT,
    responses_removed INTEGER NOT NULL CHECK (responses_removed > 0)
);
CREATE INDEX retention_runs_campaign_idx ON survey.retention_runs (campaign_id, id DESC);

CREATE FUNCTION survey.retention_runs_append_only() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'retention_runs is append-only' USING ERRCODE = '23000';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER retention_runs_no_change
    BEFORE UPDATE OR DELETE ON survey.retention_runs
    FOR EACH ROW EXECUTE FUNCTION survey.retention_runs_append_only();

-- ---------------------------------------------------------------------------------------------
-- 4. Campagnes dont les donnees sont a supprimer ou bientot (lecture seule, ne renvoie aucune donnee de repondant).
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION survey.retention_overview() RETURNS TABLE (
    campaign_id UUID, name VARCHAR, closed_at TIMESTAMPTZ, retention_months INTEGER, due_at TIMESTAMPTZ, responses BIGINT
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, survey, pg_temp AS $$
    SELECT c.id, c.name, c.closed_at, c.retention_months, c.closed_at + make_interval(months => c.retention_months),
           (SELECT COUNT(*) FROM survey.responses r WHERE r.campaign_id = c.id)
      FROM survey.campaigns c
     WHERE c.status = 'closed' AND c.closed_at IS NOT NULL
     ORDER BY c.closed_at + make_interval(months => c.retention_months)
$$;
REVOKE ALL ON FUNCTION survey.retention_overview() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION survey.retention_overview() TO survey_app, survey_erasure;

-- ---------------------------------------------------------------------------------------------
-- 5. Purge : supprime, par lots, les entretiens (reponses, identites, contacts, revues en cascade) des seules campagnes DONT L'ECHEANCE EST PASSEE.
--    Auto-limitee : ne peut rien supprimer d'autre, quel que soit l'appelant ; deterministe donc idempotente (rejouable apres une restauration).
--    Chaque lot supprime laisse une ligne dans retention_runs et dans le journal d'audit, sans donnee personnelle.
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION survey.retention_purge(p_batch INTEGER) RETURNS INTEGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, survey, pg_temp AS $$
DECLARE
    v_c RECORD;
    v_n INTEGER;
    v_total INTEGER := 0;
BEGIN
    IF p_batch IS NULL OR p_batch NOT BETWEEN 1 AND 5000 THEN
        RAISE EXCEPTION 'invalid batch' USING ERRCODE = '22023';
    END IF;
    FOR v_c IN
        SELECT c.id FROM survey.campaigns c
         WHERE c.status = 'closed' AND c.closed_at IS NOT NULL AND c.closed_at + make_interval(months => c.retention_months) <= NOW()
         ORDER BY c.closed_at
    LOOP
        EXIT WHEN v_total >= p_batch;
        DELETE FROM survey.responses r USING (
            SELECT id FROM survey.responses WHERE campaign_id = v_c.id ORDER BY id LIMIT (p_batch - v_total) FOR UPDATE SKIP LOCKED
        ) d WHERE r.id = d.id;
        GET DIAGNOSTICS v_n = ROW_COUNT;
        IF v_n > 0 THEN
            v_total := v_total + v_n;
            INSERT INTO survey.retention_runs (campaign_id, responses_removed) VALUES (v_c.id, v_n);
            INSERT INTO survey.audit_log (actor_id, actor_role, action, target_type, target_id, metadata)
            VALUES (NULL, 'retention', 'retention.purged', 'campaign', v_c.id::text, jsonb_build_object('responses_removed', v_n));
        END IF;
    END LOOP;
    RETURN v_total;
END;
$$;
REVOKE ALL ON FUNCTION survey.retention_purge(INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION survey.retention_purge(INTEGER) TO survey_app, survey_erasure;

-- ---------------------------------------------------------------------------------------------
-- 6. Menage : jetons d'invitation / reinitialisation expires ou utilises depuis plus de 30 jours, notifications lues depuis plus de 180 jours.
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION survey.housekeeping_purge(p_batch INTEGER) RETURNS INTEGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, survey, pg_temp AS $$
DECLARE
    v_a INTEGER;
    v_b INTEGER;
BEGIN
    IF p_batch IS NULL OR p_batch NOT BETWEEN 1 AND 5000 THEN
        RAISE EXCEPTION 'invalid batch' USING ERRCODE = '22023';
    END IF;
    DELETE FROM survey.account_tokens t USING (
        SELECT id FROM survey.account_tokens
         WHERE (expires_at < NOW() - INTERVAL '30 days') OR (used_at IS NOT NULL AND used_at < NOW() - INTERVAL '30 days')
         LIMIT p_batch FOR UPDATE SKIP LOCKED
    ) d WHERE t.id = d.id;
    GET DIAGNOSTICS v_a = ROW_COUNT;
    DELETE FROM survey.notifications n USING (
        SELECT id FROM survey.notifications WHERE read_at IS NOT NULL AND read_at < NOW() - INTERVAL '180 days' LIMIT p_batch FOR UPDATE SKIP LOCKED
    ) d WHERE n.id = d.id;
    GET DIAGNOSTICS v_b = ROW_COUNT;
    RETURN v_a + v_b;
END;
$$;
REVOKE ALL ON FUNCTION survey.housekeeping_purge(INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION survey.housekeeping_purge(INTEGER) TO survey_app, survey_erasure;

-- ---------------------------------------------------------------------------------------------
-- 7. Registre des demandes d'effacement (suivi administratif). L'EFFACEMENT lui-meme reste la procedure CLI (registre externe, jamais le processus HTTP).
--    Aucune identite du demandeur n'est stockee : numero de suivi, canal, dates, issue, et l'identifiant d'operation d'effacement une fois traitee.
--    Delai de reponse : 30 jours (colonne calculee).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE survey.erasure_requests (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    received_on  DATE NOT NULL DEFAULT CURRENT_DATE CHECK (received_on <= CURRENT_DATE + 1),
    due_on       DATE GENERATED ALWAYS AS (received_on + 30) STORED,
    channel      VARCHAR(20) NOT NULL CHECK (channel IN ('email', 'phone', 'in_person', 'mail', 'other')),
    status       VARCHAR(20) NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'searching', 'erased', 'not_found', 'refused')),
    operation_id UUID,
    note         VARCHAR(400),
    created_by   UUID REFERENCES survey.accounts(id) ON DELETE SET NULL,
    updated_by   UUID REFERENCES survey.accounts(id) ON DELETE SET NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    closed_at    TIMESTAMPTZ,
    CONSTRAINT erasure_requests_erased_needs_operation CHECK (status <> 'erased' OR operation_id IS NOT NULL)
);
CREATE INDEX erasure_requests_status_idx ON survey.erasure_requests (status, due_on);

-- received -> searching | erased | not_found | refused ; searching -> erased | not_found | refused ; l'issue est definitive (traçabilité).
CREATE FUNCTION survey.erasure_requests_rules() RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'received' THEN
            RAISE EXCEPTION 'a new erasure request starts as received' USING ERRCODE = '23000';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.status IN ('erased', 'not_found', 'refused') THEN
        RAISE EXCEPTION 'a processed erasure request cannot be changed' USING ERRCODE = '23000';
    END IF;
    IF NEW.received_on IS DISTINCT FROM OLD.received_on OR NEW.channel IS DISTINCT FROM OLD.channel OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
        RAISE EXCEPTION 'the origin of an erasure request cannot be changed' USING ERRCODE = '23000';
    END IF;
    IF NEW.status = 'received' AND OLD.status = 'searching' THEN
        RAISE EXCEPTION 'erasure request status transition searching -> received is not allowed' USING ERRCODE = '23000';
    END IF;
    IF NEW.status IN ('erased', 'not_found', 'refused') THEN
        NEW.closed_at := NOW();
    END IF;
    NEW.updated_at := NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER erasure_requests_rules
    BEFORE INSERT OR UPDATE ON survey.erasure_requests
    FOR EACH ROW EXECUTE FUNCTION survey.erasure_requests_rules();
