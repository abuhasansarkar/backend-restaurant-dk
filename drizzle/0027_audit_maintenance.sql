-- Hand-written (F30 C): audit partition maintenance as SECURITY DEFINER functions (they run with
-- the owner's rights, so the runtime role needs no DDL rights), and rows that landed in the
-- default partition are moved to monthly partitions. Roles: scripts/db-roles.sql (applied by ops).
CREATE OR REPLACE FUNCTION audit_logs_create_partition(month_start timestamp) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  part_name text := format('audit_logs_%s', to_char(month_start, 'YYYY_MM'));
BEGIN
  IF to_regclass(part_name) IS NOT NULL THEN
    RETURN false;
  END IF;
  EXECUTE format(
    'CREATE TABLE %I PARTITION OF audit_logs FOR VALUES FROM (%L) TO (%L)',
    part_name,
    (month_start AT TIME ZONE 'UTC'),
    ((month_start + interval '1 month') AT TIME ZONE 'UTC')
  );
  EXECUTE format(
    'CREATE TRIGGER audit_logs_no_truncate BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION audit_logs_block_mutation()',
    part_name
  );
  -- Default privileges may hand the runtime role more than INSERT/SELECT on a new table.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rdk_app') THEN
    EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON %I FROM rdk_app', part_name);
  END IF;
  RETURN true;
END $$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION audit_logs_ensure_partitions(months_ahead int DEFAULT 3) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  first_month timestamp := date_trunc('month', now() AT TIME ZONE 'UTC');
  created int := 0;
BEGIN
  FOR i IN 0..months_ahead LOOP
    IF audit_logs_create_partition(first_month + make_interval(months => i)) THEN
      created := created + 1;
    END IF;
  END LOOP;
  RETURN created;
END $$;--> statement-breakpoint
-- Rows land in audit_logs_default when their month has no partition (a missed maintenance run, a
-- clock far off). This moves them: the default is detached and replaced by an empty one, the
-- missing monthly partitions are created, the rows are copied back through audit_logs, and the old
-- default is dropped. Rows past retention are not copied (deleting rows is blocked by the
-- append-only trigger; dropping the table is not). One transaction: all or nothing.
CREATE OR REPLACE FUNCTION audit_logs_rehome_default(retention interval DEFAULT interval '5 years')
RETURNS TABLE (moved int, expired int, remaining int)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  m timestamp;
BEGIN
  moved := 0;
  expired := 0;
  IF NOT EXISTS (SELECT 1 FROM audit_logs_default) THEN
    remaining := 0;
    RETURN NEXT;
    RETURN;
  END IF;
  ALTER TABLE audit_logs DETACH PARTITION audit_logs_default;
  ALTER TABLE audit_logs_default RENAME TO audit_logs_default_old;
  CREATE TABLE audit_logs_default PARTITION OF audit_logs DEFAULT;
  CREATE TRIGGER audit_logs_no_truncate BEFORE TRUNCATE ON audit_logs_default
    FOR EACH STATEMENT EXECUTE FUNCTION audit_logs_block_mutation();
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rdk_app') THEN
    REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs_default FROM rdk_app;
  END IF;
  FOR m IN
    SELECT DISTINCT date_trunc('month', created_at AT TIME ZONE 'UTC')
    FROM audit_logs_default_old
    WHERE created_at > now() - retention
  LOOP
    PERFORM audit_logs_create_partition(m);
  END LOOP;
  INSERT INTO audit_logs SELECT * FROM audit_logs_default_old WHERE created_at > now() - retention;
  GET DIAGNOSTICS moved = ROW_COUNT;
  SELECT count(*)::int INTO expired FROM audit_logs_default_old WHERE created_at <= now() - retention;
  DROP TABLE audit_logs_default_old;
  SELECT count(*)::int INTO remaining FROM audit_logs_default;
  RETURN NEXT;
END $$;--> statement-breakpoint
ALTER FUNCTION audit_logs_drop_expired(interval) SECURITY DEFINER;--> statement-breakpoint
ALTER FUNCTION audit_logs_drop_expired(interval) SET search_path = public, pg_temp;--> statement-breakpoint
-- Only the owner and the roles scripts/db-roles.sql grants may run these.
REVOKE EXECUTE ON FUNCTION audit_logs_create_partition(timestamp) FROM PUBLIC;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION audit_logs_ensure_partitions(int) FROM PUBLIC;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION audit_logs_rehome_default(interval) FROM PUBLIC;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION audit_logs_drop_expired(interval) FROM PUBLIC;
