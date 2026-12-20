-- survey-role: survey_rate_owner
-- SEN GP Survey : verrouillage de connexion par couple (compte, adresse) + plafond global par compte.
-- Constat (revue de securite du 17/12/2026) : cinq echecs depuis N'IMPORTE QUELLE adresse bloquaient un compte pendant 15 minutes
-- (un tiers connaissant l'e-mail pouvait donc empecher un administrateur de se connecter en continu).
-- Nouvelle regle : 5 echecs par (e-mail, adresse) sur 15 minutes glissantes ET un plafond global de 50 echecs par e-mail (garde-fou contre
-- une attaque repartie sur beaucoup d'adresses). Les limites par adresse (150 echecs, 300 tentatives) sont inchangees.
-- Additive : le compartiment `login_account_failure` est conserve (il devient le plafond global) ; un nouveau compartiment `login_pair_failure` est ajoute.
-- Les anciennes fonctions a signature fixe sont remplacees (nouvelle signature) ; les droits d'execution sont reaccordes a survey_app.

ALTER TABLE survey.rate_events DROP CONSTRAINT rate_events_bucket_check;
ALTER TABLE survey.rate_events ADD CONSTRAINT rate_events_bucket_check
    CHECK (bucket IN ('login_ip_total', 'login_ip_failure', 'login_account_failure', 'login_pair_failure', 'read', 'write'));

DROP FUNCTION survey.rate_reserve_login(UUID, BYTEA, BYTEA);
DROP FUNCTION survey.rate_finalize_login(UUID, BYTEA, BYTEA, BOOLEAN);
DROP FUNCTION survey.rate_reset_account(BYTEA);

CREATE FUNCTION survey.rate_reserve_login(p_request_id UUID, p_ip BYTEA, p_account BYTEA, p_pair BYTEA) RETURNS TABLE (allowed BOOLEAN, blocked_bucket TEXT, retry_after_seconds INTEGER,
                 ip_total_count INTEGER, ip_failure_count INTEGER, account_failure_count INTEGER)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, survey, pg_temp AS $$
DECLARE
    v_now   TIMESTAMPTZ;
    v_since TIMESTAMPTZ;
    v_keys  BIGINT[];
    v_key   BIGINT;
    v_t     INTEGER;
    v_f     INTEGER;
    v_a     INTEGER;
    v_p     INTEGER;
    v_blocked TEXT := NULL;
    v_retry   INTEGER := 0;
    v_oldest  TIMESTAMPTZ;
    v_limit_ip_total CONSTANT INTEGER := 300;
    v_limit_ip_failure CONSTANT INTEGER := 150;
    v_limit_pair_failure CONSTANT INTEGER := 5;
    v_limit_account_failure CONSTANT INTEGER := 50;
BEGIN
    IF p_request_id IS NULL OR octet_length(p_ip) IS DISTINCT FROM 32 OR octet_length(p_account) IS DISTINCT FROM 32 OR octet_length(p_pair) IS DISTINCT FROM 32 THEN
        RAISE EXCEPTION 'invalid key' USING ERRCODE = '22023';
    END IF;

    v_keys := ARRAY[
        hashtextextended('login_ip_total:' || encode(p_ip, 'hex'), 0),
        hashtextextended('login_ip_failure:' || encode(p_ip, 'hex'), 0),
        hashtextextended('login_account_failure:' || encode(p_account, 'hex'), 0),
        hashtextextended('login_pair_failure:' || encode(p_pair, 'hex'), 0)
    ];
    FOR v_key IN SELECT k FROM unnest(v_keys) AS k ORDER BY k LOOP
        PERFORM pg_advisory_xact_lock(v_key);
    END LOOP;

    v_now := clock_timestamp();
    v_since := v_now - INTERVAL '15 minutes';

    SELECT count(*) INTO v_t FROM survey.rate_events
     WHERE bucket = 'login_ip_total' AND key_hash = p_ip AND occurred_at > v_since;
    SELECT count(*) INTO v_f FROM survey.rate_events
     WHERE bucket = 'login_ip_failure' AND key_hash = p_ip AND occurred_at > v_since AND outcome IN ('pending', 'failure');
    SELECT count(*) INTO v_a FROM survey.rate_events
     WHERE bucket = 'login_account_failure' AND key_hash = p_account AND occurred_at > v_since AND outcome IN ('pending', 'failure');
    SELECT count(*) INTO v_p FROM survey.rate_events
     WHERE bucket = 'login_pair_failure' AND key_hash = p_pair AND occurred_at > v_since AND outcome IN ('pending', 'failure');

    -- Pour chaque limite atteinte : l'evenement dont la sortie de la fenetre libere la limite est le (n - limite + 1)-ieme plus ancien.
    IF v_t >= v_limit_ip_total THEN
        v_blocked := 'login_ip_total';
        SELECT occurred_at INTO v_oldest FROM survey.rate_events
         WHERE bucket = 'login_ip_total' AND key_hash = p_ip AND occurred_at > v_since
         ORDER BY occurred_at, id OFFSET (v_t - v_limit_ip_total) LIMIT 1;
        v_retry := GREATEST(v_retry, CEIL(EXTRACT(EPOCH FROM (v_oldest + INTERVAL '15 minutes' - v_now)))::INTEGER);
    END IF;
    IF v_f >= v_limit_ip_failure THEN
        v_blocked := COALESCE(v_blocked, 'login_ip_failure');
        SELECT occurred_at INTO v_oldest FROM survey.rate_events
         WHERE bucket = 'login_ip_failure' AND key_hash = p_ip AND occurred_at > v_since AND outcome IN ('pending', 'failure')
         ORDER BY occurred_at, id OFFSET (v_f - v_limit_ip_failure) LIMIT 1;
        v_retry := GREATEST(v_retry, CEIL(EXTRACT(EPOCH FROM (v_oldest + INTERVAL '15 minutes' - v_now)))::INTEGER);
    END IF;
    IF v_p >= v_limit_pair_failure THEN
        v_blocked := COALESCE(v_blocked, 'login_pair_failure');
        SELECT occurred_at INTO v_oldest FROM survey.rate_events
         WHERE bucket = 'login_pair_failure' AND key_hash = p_pair AND occurred_at > v_since AND outcome IN ('pending', 'failure')
         ORDER BY occurred_at, id OFFSET (v_p - v_limit_pair_failure) LIMIT 1;
        v_retry := GREATEST(v_retry, CEIL(EXTRACT(EPOCH FROM (v_oldest + INTERVAL '15 minutes' - v_now)))::INTEGER);
    END IF;
    IF v_a >= v_limit_account_failure THEN
        v_blocked := COALESCE(v_blocked, 'login_account_failure');
        SELECT occurred_at INTO v_oldest FROM survey.rate_events
         WHERE bucket = 'login_account_failure' AND key_hash = p_account AND occurred_at > v_since AND outcome IN ('pending', 'failure')
         ORDER BY occurred_at, id OFFSET (v_a - v_limit_account_failure) LIMIT 1;
        v_retry := GREATEST(v_retry, CEIL(EXTRACT(EPOCH FROM (v_oldest + INTERVAL '15 minutes' - v_now)))::INTEGER);
    END IF;

    IF v_blocked IS NOT NULL THEN
        RETURN QUERY SELECT FALSE, v_blocked, GREATEST(v_retry, 1), v_t, v_f, v_a;
        RETURN;
    END IF;

    INSERT INTO survey.rate_events (request_id, bucket, key_hash, occurred_at, outcome) VALUES
        (p_request_id, 'login_ip_total', p_ip, v_now, 'pending'),
        (p_request_id, 'login_ip_failure', p_ip, v_now, 'pending'),
        (p_request_id, 'login_account_failure', p_account, v_now, 'pending'),
        (p_request_id, 'login_pair_failure', p_pair, v_now, 'pending');
    RETURN QUERY SELECT TRUE, NULL::TEXT, 0, v_t + 1, v_f + 1, v_a + 1;
END;
$$;

-- Finalisation : succes (seul l'evenement de tentative totale reste compte) ou echec (les quatre comptent). Idempotente ; un resultat contradictoire est refuse.
CREATE FUNCTION survey.rate_finalize_login(p_request_id UUID, p_ip BYTEA, p_account BYTEA, p_pair BYTEA, p_success BOOLEAN)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, survey, pg_temp AS $$
DECLARE
    v_want TEXT := CASE WHEN p_success THEN 'success' ELSE 'failure' END;
    v_rows INTEGER;
    v_other INTEGER;
BEGIN
    IF p_request_id IS NULL OR p_success IS NULL OR octet_length(p_ip) IS DISTINCT FROM 32 OR octet_length(p_account) IS DISTINCT FROM 32 OR octet_length(p_pair) IS DISTINCT FROM 32 THEN
        RAISE EXCEPTION 'invalid arguments' USING ERRCODE = '22023';
    END IF;
    PERFORM 1 FROM survey.rate_events
     WHERE request_id = p_request_id
       AND ((bucket IN ('login_ip_total', 'login_ip_failure') AND key_hash = p_ip) OR (bucket = 'login_account_failure' AND key_hash = p_account) OR (bucket = 'login_pair_failure' AND key_hash = p_pair))
     ORDER BY id FOR UPDATE;
    SELECT count(*), count(*) FILTER (WHERE outcome NOT IN ('pending', v_want))
      INTO v_rows, v_other
      FROM survey.rate_events
     WHERE request_id = p_request_id
       AND ((bucket IN ('login_ip_total', 'login_ip_failure') AND key_hash = p_ip) OR (bucket = 'login_account_failure' AND key_hash = p_account) OR (bucket = 'login_pair_failure' AND key_hash = p_pair));
    IF v_rows <> 4 THEN
        RAISE EXCEPTION 'unknown reservation' USING ERRCODE = 'P0002';
    END IF;
    IF v_other > 0 THEN
        RAISE EXCEPTION 'contradictory finalization' USING ERRCODE = '22023';
    END IF;
    UPDATE survey.rate_events SET outcome = v_want
     WHERE request_id = p_request_id AND outcome = 'pending'
       AND ((bucket IN ('login_ip_total', 'login_ip_failure') AND key_hash = p_ip) OR (bucket = 'login_account_failure' AND key_hash = p_account) OR (bucket = 'login_pair_failure' AND key_hash = p_pair));
END;
$$;

-- Remise a zero des echecs d'UN compte (reinitialisation du mot de passe par un administrateur) : les echecs globaux ET, par leur request_id,
-- les echecs par couple (compte, adresse) de ce compte. Les compteurs par adresse ne sont pas touches. Retourne le nombre d'echecs globaux supprimes.
CREATE FUNCTION survey.rate_reset_account(p_account BYTEA) RETURNS INTEGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, survey, pg_temp AS $$
DECLARE
    v_n INTEGER;
BEGIN
    IF octet_length(p_account) IS DISTINCT FROM 32 THEN
        RAISE EXCEPTION 'invalid key' USING ERRCODE = '22023';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('login_account_failure:' || encode(p_account, 'hex'), 0));
    DELETE FROM survey.rate_events
     WHERE bucket = 'login_pair_failure'
       AND request_id IN (SELECT request_id FROM survey.rate_events WHERE bucket = 'login_account_failure' AND key_hash = p_account);
    DELETE FROM survey.rate_events WHERE bucket = 'login_account_failure' AND key_hash = p_account;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
END;
$$;

REVOKE ALL ON FUNCTION survey.rate_reserve_login(UUID, BYTEA, BYTEA, BYTEA) FROM PUBLIC;
REVOKE ALL ON FUNCTION survey.rate_finalize_login(UUID, BYTEA, BYTEA, BYTEA, BOOLEAN) FROM PUBLIC;
REVOKE ALL ON FUNCTION survey.rate_reset_account(BYTEA) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION survey.rate_reserve_login(UUID, BYTEA, BYTEA, BYTEA) TO survey_app;
GRANT EXECUTE ON FUNCTION survey.rate_finalize_login(UUID, BYTEA, BYTEA, BYTEA, BOOLEAN) TO survey_app;
GRANT EXECUTE ON FUNCTION survey.rate_reset_account(BYTEA) TO survey_app;
