-- survey-role: survey_rate_owner
-- Caller-controlled thresholds are removed; limits are owned by the database function.
DROP FUNCTION survey.rate_reserve_login(UUID, BYTEA, BYTEA, INTEGER, INTEGER, INTEGER);
DROP FUNCTION survey.rate_consume(UUID, TEXT, BYTEA, INTEGER);

CREATE FUNCTION survey.rate_reserve_login(p_request_id UUID, p_ip BYTEA, p_account BYTEA) RETURNS TABLE (allowed BOOLEAN, blocked_bucket TEXT, retry_after_seconds INTEGER,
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
    v_limit_ip_total CONSTANT INTEGER := 300;
    v_limit_ip_failure CONSTANT INTEGER := 150;
    v_limit_account_failure CONSTANT INTEGER := 5;
BEGIN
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
        (p_request_id, 'login_account_failure', p_account, v_now, 'pending');
    RETURN QUERY SELECT TRUE, NULL::TEXT, 0, v_t + 1, v_f + 1, v_a + 1;
END;
$$;

CREATE FUNCTION survey.rate_consume(p_request_id UUID, p_bucket TEXT, p_key BYTEA)
RETURNS TABLE (allowed BOOLEAN, retry_after_seconds INTEGER, used_count INTEGER)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, survey, pg_temp AS $$
DECLARE
    v_now   TIMESTAMPTZ;
    v_since TIMESTAMPTZ;
    v_n     INTEGER;
    v_oldest TIMESTAMPTZ;
    v_limit INTEGER;
BEGIN
    IF p_bucket IS NULL OR p_bucket NOT IN ('read', 'write') OR p_request_id IS NULL OR octet_length(p_key) IS DISTINCT FROM 32 THEN
        RAISE EXCEPTION 'invalid arguments' USING ERRCODE = '22023';
    END IF;
    v_limit := CASE p_bucket WHEN 'read' THEN 600 ELSE 120 END;
    PERFORM pg_advisory_xact_lock(hashtextextended(p_bucket || ':' || encode(p_key, 'hex'), 0));
    v_now := clock_timestamp();
    v_since := v_now - INTERVAL '15 minutes';
    SELECT count(*) INTO v_n FROM survey.rate_events
     WHERE bucket = p_bucket AND key_hash = p_key AND occurred_at > v_since;
    IF v_n >= v_limit THEN
        SELECT occurred_at INTO v_oldest FROM survey.rate_events
         WHERE bucket = p_bucket AND key_hash = p_key AND occurred_at > v_since
         ORDER BY occurred_at, id OFFSET (v_n - v_limit) LIMIT 1;
        RETURN QUERY SELECT FALSE, GREATEST(CEIL(EXTRACT(EPOCH FROM (v_oldest + INTERVAL '15 minutes' - v_now)))::INTEGER, 1), v_n;
        RETURN;
    END IF;
    INSERT INTO survey.rate_events (request_id, bucket, key_hash, occurred_at, outcome)
    VALUES (p_request_id, p_bucket, p_key, v_now, 'consumed');
    RETURN QUERY SELECT TRUE, 0, v_n + 1;
END;
$$;

REVOKE ALL ON FUNCTION survey.rate_reserve_login(UUID, BYTEA, BYTEA) FROM PUBLIC;
REVOKE ALL ON FUNCTION survey.rate_consume(UUID, TEXT, BYTEA) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION survey.rate_reserve_login(UUID, BYTEA, BYTEA) TO survey_app;
GRANT EXECUTE ON FUNCTION survey.rate_consume(UUID, TEXT, BYTEA) TO survey_app;
