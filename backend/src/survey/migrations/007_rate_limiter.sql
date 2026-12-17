-- survey-role: survey_rate_owner
-- SEN GP Survey : limiteur de requêtes (S1). Exécuté sous `SET ROLE survey_rate_owner` par le lanceur de migrations.
-- Table ordinaire JOURNALISÉE (jamais UNLOGGED) ; fenêtre glissante EXACTE de 15 minutes sur des événements horodatés ;
-- l'application n'a AUCUN accès direct à la table : seulement EXECUTE sur les fonctions SECURITY DEFINER ci-dessous.
-- Aucune adresse IP ni adresse e-mail en clair : key_hash est un HMAC-SHA-256 calculé par l'application.

CREATE TABLE survey.rate_events (
    id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    request_id   UUID        NOT NULL,
    bucket       TEXT        NOT NULL,
    key_hash     BYTEA       NOT NULL,
    occurred_at  TIMESTAMPTZ NOT NULL,
    outcome      TEXT        NOT NULL,
    CONSTRAINT rate_events_bucket_check CHECK (bucket IN ('login_ip_total', 'login_ip_failure', 'login_account_failure', 'read', 'write')),
    CONSTRAINT rate_events_outcome_check CHECK (outcome IN ('pending', 'success', 'failure', 'consumed')),
    CONSTRAINT rate_events_key_length CHECK (octet_length(key_hash) = 32),
    -- Un identifiant par opération logique : une réservation ne peut pas être doublée.
    CONSTRAINT rate_events_request_bucket_key UNIQUE (request_id, bucket)
);
CREATE INDEX rate_events_window_idx ON survey.rate_events (bucket, key_hash, occurred_at);
CREATE INDEX rate_events_occurred_idx ON survey.rate_events (occurred_at);

-- État de la purge (une seule ligne) : « au plus une fois par minute ».
CREATE TABLE survey.rate_state (
    singleton      BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
    last_purge_at  TIMESTAMPTZ NOT NULL DEFAULT '-infinity'
);
INSERT INTO survey.rate_state (singleton) VALUES (TRUE);

-- ---------------------------------------------------------------------------------------------
-- Réservation d'une tentative de connexion : trois événements `pending` de même request_id, créés ATOMIQUEMENT ou pas du tout.
-- Les verrous consultatifs (par clé) sont pris dans l'ordre croissant : pas d'interblocage, et deux requêtes visant la même clé
-- (sur n'importe quelle instance) sont sérialisées. L'heure de référence est prise APRÈS l'acquisition des verrous.
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION survey.rate_reserve_login(
    p_request_id UUID, p_ip BYTEA, p_account BYTEA,
    p_limit_ip_total INTEGER, p_limit_ip_failure INTEGER, p_limit_account_failure INTEGER
) RETURNS TABLE (allowed BOOLEAN, blocked_bucket TEXT, retry_after_seconds INTEGER,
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
    v_blocked TEXT := NULL;
    v_retry   INTEGER := 0;
    v_oldest  TIMESTAMPTZ;
BEGIN
    IF p_limit_ip_total NOT BETWEEN 1 AND 100000 OR p_limit_ip_failure NOT BETWEEN 1 AND 100000
       OR p_limit_account_failure NOT BETWEEN 1 AND 100000 THEN
        RAISE EXCEPTION 'invalid limit' USING ERRCODE = '22023';
    END IF;
    IF p_request_id IS NULL OR octet_length(p_ip) IS DISTINCT FROM 32 OR octet_length(p_account) IS DISTINCT FROM 32 THEN
        RAISE EXCEPTION 'invalid key' USING ERRCODE = '22023';
    END IF;

    v_keys := ARRAY[
        hashtextextended('login_ip_total:' || encode(p_ip, 'hex'), 0),
        hashtextextended('login_ip_failure:' || encode(p_ip, 'hex'), 0),
        hashtextextended('login_account_failure:' || encode(p_account, 'hex'), 0)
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

    -- Pour chaque limite atteinte : l'événement dont la sortie de la fenêtre libère la limite est le (n - limite + 1)-ième plus ancien.
    IF v_t >= p_limit_ip_total THEN
        v_blocked := 'login_ip_total';
        SELECT occurred_at INTO v_oldest FROM survey.rate_events
         WHERE bucket = 'login_ip_total' AND key_hash = p_ip AND occurred_at > v_since
         ORDER BY occurred_at, id OFFSET (v_t - p_limit_ip_total) LIMIT 1;
        v_retry := GREATEST(v_retry, CEIL(EXTRACT(EPOCH FROM (v_oldest + INTERVAL '15 minutes' - v_now)))::INTEGER);
    END IF;
    IF v_f >= p_limit_ip_failure THEN
        v_blocked := COALESCE(v_blocked, 'login_ip_failure');
        SELECT occurred_at INTO v_oldest FROM survey.rate_events
         WHERE bucket = 'login_ip_failure' AND key_hash = p_ip AND occurred_at > v_since AND outcome IN ('pending', 'failure')
         ORDER BY occurred_at, id OFFSET (v_f - p_limit_ip_failure) LIMIT 1;
        v_retry := GREATEST(v_retry, CEIL(EXTRACT(EPOCH FROM (v_oldest + INTERVAL '15 minutes' - v_now)))::INTEGER);
    END IF;
    IF v_a >= p_limit_account_failure THEN
        v_blocked := COALESCE(v_blocked, 'login_account_failure');
        SELECT occurred_at INTO v_oldest FROM survey.rate_events
         WHERE bucket = 'login_account_failure' AND key_hash = p_account AND occurred_at > v_since AND outcome IN ('pending', 'failure')
         ORDER BY occurred_at, id OFFSET (v_a - p_limit_account_failure) LIMIT 1;
        v_retry := GREATEST(v_retry, CEIL(EXTRACT(EPOCH FROM (v_oldest + INTERVAL '15 minutes' - v_now)))::INTEGER);
    END IF;

    IF v_blocked IS NOT NULL THEN
        RETURN QUERY SELECT FALSE, v_blocked, GREATEST(v_retry, 1), v_t, v_f, v_a;
        RETURN;
    END IF;

    INSERT INTO survey.rate_events (request_id, bucket, key_hash, occurred_at, outcome) VALUES
        (p_request_id, 'login_ip_total', p_ip, v_now, 'pending'),
        (p_request_id, 'login_ip_failure', p_ip, v_now, 'pending'),
        (p_request_id, 'login_account_failure', p_account, v_now, 'pending');
    RETURN QUERY SELECT TRUE, NULL::TEXT, 0, v_t + 1, v_f + 1, v_a + 1;
END;
$$;

-- ---------------------------------------------------------------------------------------------
-- Finalisation : succès (l'événement de tentative totale reste compté ; les deux événements de quota d'échec cessent de
-- compter) ou échec (les trois comptent). Ne touche QUE les lignes de ce request_id et de ces clés. Idempotente ; un résultat
-- contradictoire est refusé. Une réservation jamais finalisée (processus arrêté) reste `pending` : comptée comme échec provisoire.
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION survey.rate_finalize_login(p_request_id UUID, p_ip BYTEA, p_account BYTEA, p_success BOOLEAN)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, survey, pg_temp AS $$
DECLARE
    v_want TEXT := CASE WHEN p_success THEN 'success' ELSE 'failure' END;
    v_rows INTEGER;
    v_other INTEGER;
BEGIN
    IF p_request_id IS NULL OR p_success IS NULL OR octet_length(p_ip) IS DISTINCT FROM 32 OR octet_length(p_account) IS DISTINCT FROM 32 THEN
        RAISE EXCEPTION 'invalid arguments' USING ERRCODE = '22023';
    END IF;
    PERFORM 1 FROM survey.rate_events
     WHERE request_id = p_request_id
       AND ((bucket IN ('login_ip_total', 'login_ip_failure') AND key_hash = p_ip) OR (bucket = 'login_account_failure' AND key_hash = p_account))
     ORDER BY id FOR UPDATE;
    SELECT count(*), count(*) FILTER (WHERE outcome NOT IN ('pending', v_want))
      INTO v_rows, v_other
      FROM survey.rate_events
     WHERE request_id = p_request_id
       AND ((bucket IN ('login_ip_total', 'login_ip_failure') AND key_hash = p_ip) OR (bucket = 'login_account_failure' AND key_hash = p_account));
    IF v_rows <> 3 THEN
        RAISE EXCEPTION 'unknown reservation' USING ERRCODE = 'P0002';
    END IF;
    IF v_other > 0 THEN
        RAISE EXCEPTION 'contradictory finalization' USING ERRCODE = '22023';
    END IF;
    UPDATE survey.rate_events SET outcome = v_want
     WHERE request_id = p_request_id AND outcome = 'pending'
       AND ((bucket IN ('login_ip_total', 'login_ip_failure') AND key_hash = p_ip) OR (bucket = 'login_account_failure' AND key_hash = p_account));
END;
$$;

-- Remise à zéro du compteur d'échecs d'UN compte (réinitialisation du mot de passe par un administrateur). Les traces d'audit
-- (table survey.audit_log) restent écrites par l'application.
CREATE FUNCTION survey.rate_reset_account(p_account BYTEA) RETURNS INTEGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, survey, pg_temp AS $$
DECLARE
    v_n INTEGER;
BEGIN
    IF octet_length(p_account) IS DISTINCT FROM 32 THEN
        RAISE EXCEPTION 'invalid key' USING ERRCODE = '22023';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('login_account_failure:' || encode(p_account, 'hex'), 0));
    DELETE FROM survey.rate_events WHERE bucket = 'login_account_failure' AND key_hash = p_account;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
END;
$$;

-- ---------------------------------------------------------------------------------------------
-- Requêtes authentifiées (lectures / écritures) : verrou de la clé du compte, comptage exact, refus ou événement `consumed`.
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION survey.rate_consume(p_request_id UUID, p_bucket TEXT, p_key BYTEA, p_limit INTEGER)
RETURNS TABLE (allowed BOOLEAN, retry_after_seconds INTEGER, used_count INTEGER)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, survey, pg_temp AS $$
DECLARE
    v_now   TIMESTAMPTZ;
    v_since TIMESTAMPTZ;
    v_n     INTEGER;
    v_oldest TIMESTAMPTZ;
BEGIN
    IF p_bucket NOT IN ('read', 'write') OR p_limit NOT BETWEEN 1 AND 100000 OR p_request_id IS NULL
       OR octet_length(p_key) IS DISTINCT FROM 32 THEN
        RAISE EXCEPTION 'invalid arguments' USING ERRCODE = '22023';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(p_bucket || ':' || encode(p_key, 'hex'), 0));
    v_now := clock_timestamp();
    v_since := v_now - INTERVAL '15 minutes';
    SELECT count(*) INTO v_n FROM survey.rate_events
     WHERE bucket = p_bucket AND key_hash = p_key AND occurred_at > v_since;
    IF v_n >= p_limit THEN
        SELECT occurred_at INTO v_oldest FROM survey.rate_events
         WHERE bucket = p_bucket AND key_hash = p_key AND occurred_at > v_since
         ORDER BY occurred_at, id OFFSET (v_n - p_limit) LIMIT 1;
        RETURN QUERY SELECT FALSE, GREATEST(CEIL(EXTRACT(EPOCH FROM (v_oldest + INTERVAL '15 minutes' - v_now)))::INTEGER, 1), v_n;
        RETURN;
    END IF;
    INSERT INTO survey.rate_events (request_id, bucket, key_hash, occurred_at, outcome)
    VALUES (p_request_id, p_bucket, p_key, v_now, 'consumed');
    RETURN QUERY SELECT TRUE, 0, v_n + 1;
END;
$$;

-- Purge : événements de plus de 24 heures, au plus UNE fois par minute, sous verrou global (une seule instance à la fois).
CREATE FUNCTION survey.rate_purge() RETURNS INTEGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, survey, pg_temp AS $$
DECLARE
    v_now TIMESTAMPTZ;
    v_n   INTEGER;
BEGIN
    IF NOT pg_try_advisory_xact_lock(hashtextextended('survey.rate_purge', 0)) THEN
        RETURN 0;
    END IF;
    v_now := clock_timestamp();
    UPDATE survey.rate_state SET last_purge_at = v_now WHERE singleton AND last_purge_at < v_now - INTERVAL '1 minute';
    IF NOT FOUND THEN
        RETURN 0;
    END IF;
    DELETE FROM survey.rate_events WHERE occurred_at < v_now - INTERVAL '24 hours';
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
END;
$$;

-- Droits : rien pour PUBLIC ; EXECUTE seulement pour le rôle applicatif, signature par signature.
REVOKE ALL ON FUNCTION survey.rate_reserve_login(UUID, BYTEA, BYTEA, INTEGER, INTEGER, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION survey.rate_finalize_login(UUID, BYTEA, BYTEA, BOOLEAN) FROM PUBLIC;
REVOKE ALL ON FUNCTION survey.rate_reset_account(BYTEA) FROM PUBLIC;
REVOKE ALL ON FUNCTION survey.rate_consume(UUID, TEXT, BYTEA, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION survey.rate_purge() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION survey.rate_reserve_login(UUID, BYTEA, BYTEA, INTEGER, INTEGER, INTEGER) TO survey_app;
GRANT EXECUTE ON FUNCTION survey.rate_finalize_login(UUID, BYTEA, BYTEA, BOOLEAN) TO survey_app;
GRANT EXECUTE ON FUNCTION survey.rate_reset_account(BYTEA) TO survey_app;
GRANT EXECUTE ON FUNCTION survey.rate_consume(UUID, TEXT, BYTEA, INTEGER) TO survey_app;
GRANT EXECUTE ON FUNCTION survey.rate_purge() TO survey_app;
