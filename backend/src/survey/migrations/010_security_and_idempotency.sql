-- S1 corrective migration: idempotency hash and database-side admin role guard. Rate thresholds are fixed in migration 011.
-- No production object is touched until this migration is explicitly applied.
ALTER TABLE survey.responses ADD COLUMN submission_hash BYTEA;
ALTER TABLE survey.responses ADD CONSTRAINT responses_submission_hash_length
  CHECK (submission_hash IS NULL OR octet_length(submission_hash) = 32);

-- The application login may create/update its own permitted account rows, but can never assign survey_admin.
CREATE FUNCTION survey.guard_survey_admin_role() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, survey, pg_temp AS $$
BEGIN
  IF NEW.role = 'survey_admin' THEN
    IF TG_OP = 'INSERT' THEN
      IF NOT pg_has_role(session_user, 'survey_owner', 'MEMBER') THEN
        RAISE EXCEPTION 'survey_admin role requires a privileged bootstrap connection' USING ERRCODE = '42501';
      END IF;
    ELSIF OLD.role IS DISTINCT FROM NEW.role THEN
      IF NOT pg_has_role(session_user, 'survey_owner', 'MEMBER') THEN
        RAISE EXCEPTION 'survey_admin role requires a privileged bootstrap connection' USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER accounts_guard_survey_admin_role
  BEFORE INSERT OR UPDATE OF role ON survey.accounts
  FOR EACH ROW EXECUTE FUNCTION survey.guard_survey_admin_role();
REVOKE ALL ON FUNCTION survey.guard_survey_admin_role() FROM PUBLIC, survey_app;

