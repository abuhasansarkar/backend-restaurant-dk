-- Database roles (F30 C). Applied by ops as a superuser, not by the app; safe to run again.
-- After every migration that adds tables, run it again (it re-grants and re-revokes).
--
--   rdk_migrator     owns the schema and every table; runs `npm run db:migrate:prod`.
--   rdk_app          the API: data in business tables; audit_logs INSERT + SELECT only.
--   rdk_maintenance  the worker: everything rdk_app has, plus the audit partition functions
--                    (create, move default rows, drop past retention). They are SECURITY DEFINER
--                    and enforce the retention themselves; no role but the owner has DDL rights.
--
-- The roles are created NOLOGIN. Give each a password from the secret store, e.g.
--   ALTER ROLE rdk_app LOGIN PASSWORD '…';
-- and point DATABASE_URL of the migration job, the API and the worker at their role.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rdk_migrator') THEN
    CREATE ROLE rdk_migrator NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rdk_app') THEN
    CREATE ROLE rdk_app NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rdk_maintenance') THEN
    CREATE ROLE rdk_maintenance NOLOGIN IN ROLE rdk_app;
  END IF;
END $$;

-- Only the owner creates objects in the schema.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO rdk_migrator;
-- Every migration run asks for its journal schema ("create if not exists"), which needs this right.
DO $$
BEGIN
  EXECUTE format('GRANT CREATE ON DATABASE %I TO rdk_migrator', current_database());
END $$;
GRANT USAGE ON SCHEMA public TO rdk_app;

-- The migrator owns the app's tables, sequences and functions (extension objects stay as they are).
DO $$
DECLARE
  obj record;
BEGIN
  FOR obj IN
    SELECT c.oid, c.relname, c.relkind
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'S', 'v', 'm')
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e'
      )
      -- A sequence owned by a column follows its table.
      AND NOT (c.relkind = 'S' AND EXISTS (
        SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('a', 'i')
      ))
  LOOP
    EXECUTE format(
      'ALTER %s %I OWNER TO rdk_migrator',
      CASE obj.relkind
        WHEN 'S' THEN 'SEQUENCE'
        WHEN 'v' THEN 'VIEW'
        WHEN 'm' THEN 'MATERIALIZED VIEW'
        ELSE 'TABLE'
      END,
      obj.relname
    );
  END LOOP;
  FOR obj IN
    SELECT p.oid::regprocedure AS sig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
      )
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO rdk_migrator', obj.sig);
  END LOOP;
END $$;

-- The drizzle migrations journal (schema "drizzle") belongs to the migrator too. Its sequence follows
-- the table: changing the owner of a linked sequence by itself is an error.
DO $$
DECLARE
  t record;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'drizzle') THEN
    EXECUTE 'ALTER SCHEMA drizzle OWNER TO rdk_migrator';
    FOR t IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'drizzle' AND c.relkind = 'r' LOOP
      EXECUTE format('ALTER TABLE drizzle.%I OWNER TO rdk_migrator', t.relname);
    END LOOP;
    -- /health/ready compares the journal with the release.
    GRANT USAGE ON SCHEMA drizzle TO rdk_app;
    GRANT SELECT ON ALL TABLES IN SCHEMA drizzle TO rdk_app;
  END IF;
END $$;

-- Runtime data access: every table, then audit_logs narrowed to append + read.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO rdk_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO rdk_app;
DO $$
DECLARE
  part record;
BEGIN
  FOR part IN
    SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND (c.relname = 'audit_logs' OR c.relname LIKE 'audit\_logs\_%')
      AND c.relkind IN ('r', 'p')
  LOOP
    EXECUTE format('REVOKE ALL ON %I FROM rdk_app', part.relname);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO rdk_app', part.relname);
  END LOOP;
END $$;

-- Tables the migrator creates later get the same rights (new audit partitions are narrowed again
-- by audit_logs_create_partition()).
ALTER DEFAULT PRIVILEGES FOR ROLE rdk_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO rdk_app;
ALTER DEFAULT PRIVILEGES FOR ROLE rdk_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO rdk_app;

-- Functions: PostGIS and the app's own helpers stay callable; the audit maintenance only by the worker.
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO rdk_app;
REVOKE EXECUTE ON FUNCTION audit_logs_create_partition(timestamp) FROM rdk_app;
REVOKE EXECUTE ON FUNCTION audit_logs_ensure_partitions(int) FROM rdk_app;
REVOKE EXECUTE ON FUNCTION audit_logs_rehome_default(interval) FROM rdk_app;
REVOKE EXECUTE ON FUNCTION audit_logs_drop_expired(interval) FROM rdk_app;
GRANT EXECUTE ON FUNCTION audit_logs_create_partition(timestamp) TO rdk_maintenance;
GRANT EXECUTE ON FUNCTION audit_logs_ensure_partitions(int) TO rdk_maintenance;
GRANT EXECUTE ON FUNCTION audit_logs_rehome_default(interval) TO rdk_maintenance;
GRANT EXECUTE ON FUNCTION audit_logs_drop_expired(interval) TO rdk_maintenance;
