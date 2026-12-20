-- SEN GP Survey : suppression contrôlée des données de répondants et purge des clés d'idempotence (S1).
-- Exécuté sous `SET ROLE survey_owner`.

-- ---------------------------------------------------------------------------------------------
-- Référence d'effacement : valeur aléatoire de 128 bits remise au répondant à la confirmation ; seul son HMAC-SHA-256 est stocké.
-- Elle sert à LOCALISER une réponse ; elle n'authentifie pas le demandeur et n'autorise rien.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE survey.responses ADD COLUMN erasure_ref_hmac BYTEA;
ALTER TABLE survey.responses ADD CONSTRAINT responses_erasure_ref_length CHECK (erasure_ref_hmac IS NULL OR octet_length(erasure_ref_hmac) = 32);
CREATE UNIQUE INDEX responses_erasure_ref_key ON survey.responses (erasure_ref_hmac) WHERE erasure_ref_hmac IS NOT NULL;

-- Registre des effacements : AUCUNE donnée personnelle (ni nom, ni contact, ni réponse, ni identifiant de répondant ou d'entretien).
-- `request_hmac` est le HMAC de la référence d'effacement, conservé pour rejouer la demande après une restauration de sauvegarde.
CREATE TABLE survey.erasure_log (
    id           BIGSERIAL PRIMARY KEY,
    erased_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    request_hmac BYTEA       NOT NULL UNIQUE CHECK (octet_length(request_hmac) = 32),
    outcome      TEXT        NOT NULL CHECK (outcome IN ('erased', 'not_found')),
    rows_removed INTEGER     NOT NULL DEFAULT 0 CHECK (rows_removed >= 0)
);

-- ---------------------------------------------------------------------------------------------
-- Purge des clés d'idempotence expirées : fonction SECURITY DEFINER du propriétaire, afin que le rôle applicatif n'ait AUCUN
-- droit DELETE sur la table. Bornée (lot), ignore les lignes verrouillées par une autre transaction, ne touche jamais une campagne.
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION survey.idempotency_purge_expired(p_batch INTEGER) RETURNS INTEGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, survey, pg_temp AS $$
DECLARE
    v_n INTEGER;
BEGIN
    IF p_batch IS NULL OR p_batch NOT BETWEEN 1 AND 1000 THEN
        RAISE EXCEPTION 'invalid batch' USING ERRCODE = '22023';
    END IF;
    DELETE FROM survey.idempotency_keys k
     USING (SELECT account_id, scope, idem_key FROM survey.idempotency_keys
             WHERE expires_at < NOW() ORDER BY expires_at LIMIT p_batch FOR UPDATE SKIP LOCKED) d
     WHERE k.account_id = d.account_id AND k.scope = d.scope AND k.idem_key = d.idem_key;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
END;
$$;
REVOKE ALL ON FUNCTION survey.idempotency_purge_expired(INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION survey.idempotency_purge_expired(INTEGER) TO survey_app;

-- ---------------------------------------------------------------------------------------------
-- Fiabilité du décompte des superviseurs d'une campagne : le rôle applicatif n'a AUCUN droit de lecture sur survey.audit_log
-- (ajout seulement). La question « le rattachement ou le rôle de cet enquêteur a-t-il été modifié depuis cette date ? » est donc
-- posée par une fonction SECURITY DEFINER du propriétaire, qui ne renvoie qu'un booléen (aucune ligne du journal n'est exposée).
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION survey.supervision_changed_since(p_investigator UUID, p_since TIMESTAMPTZ) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, survey, pg_temp AS $$
    SELECT EXISTS (
        SELECT 1 FROM survey.audit_log al
         WHERE al.action = 'account.updated' AND al.target_id = p_investigator::text
           AND (al.metadata -> 'fields') ?| ARRAY['supervisor_id', 'role']
           AND al.at > p_since)
$$;
REVOKE ALL ON FUNCTION survey.supervision_changed_since(UUID, TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION survey.supervision_changed_since(UUID, TIMESTAMPTZ) TO survey_app;
