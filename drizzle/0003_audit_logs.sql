CREATE TABLE "audit_logs" (
	"id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_user_id" uuid,
	"actor_role" text NOT NULL,
	"action" text NOT NULL,
	"entity" text NOT NULL,
	"entity_id" text,
	"merchant_id" uuid,
	"restaurant_id" uuid,
	"before" jsonb,
	"after" jsonb,
	"reason" text,
	"metadata" jsonb,
	"ip" text,
	"user_agent" text,
	"request_id" text,
	CONSTRAINT "audit_logs_id_created_at_pk" PRIMARY KEY("id","created_at")
) PARTITION BY RANGE ("created_at");
--> statement-breakpoint
CREATE INDEX "audit_logs_entity_idx" ON "audit_logs" USING btree ("entity","entity_id","created_at" desc);--> statement-breakpoint
CREATE INDEX "audit_logs_restaurant_idx" ON "audit_logs" USING btree ("restaurant_id","created_at" desc);--> statement-breakpoint
CREATE INDEX "audit_logs_merchant_idx" ON "audit_logs" USING btree ("merchant_id","created_at" desc);--> statement-breakpoint
CREATE INDEX "audit_logs_actor_idx" ON "audit_logs" USING btree ("actor_user_id","created_at" desc);--> statement-breakpoint
-- Hand-written (F04): partitions, retention and append-only protection. Drizzle cannot express these.
-- Rows outside every monthly partition land here, so an insert never fails for lack of a partition.
CREATE OR REPLACE FUNCTION audit_logs_block_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only (% refused)', TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;--> statement-breakpoint
CREATE TABLE "audit_logs_default" PARTITION OF "audit_logs" DEFAULT;--> statement-breakpoint
-- TRUNCATE triggers are not inherited by partitions: every partition gets its own.
CREATE TRIGGER audit_logs_no_truncate BEFORE TRUNCATE ON "audit_logs_default"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_logs_block_mutation();--> statement-breakpoint
CREATE OR REPLACE FUNCTION audit_logs_ensure_partitions(months_ahead int DEFAULT 3) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
  first_month timestamp := date_trunc('month', now() AT TIME ZONE 'UTC');
  month_start timestamp;
  part_name text;
  created int := 0;
BEGIN
  FOR i IN 0..months_ahead LOOP
    month_start := first_month + make_interval(months => i);
    part_name := format('audit_logs_%s', to_char(month_start, 'YYYY_MM'));
    IF to_regclass(part_name) IS NULL THEN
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
      created := created + 1;
    END IF;
  END LOOP;
  RETURN created;
END $$;--> statement-breakpoint
-- Retention (5 years by default): drops whole monthly partitions whose range has fully expired.
CREATE OR REPLACE FUNCTION audit_logs_drop_expired(retention interval DEFAULT interval '5 years') RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
  part record;
  month_end timestamptz;
  dropped int := 0;
BEGIN
  FOR part IN
    SELECT c.relname
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    JOIN pg_class p ON p.oid = i.inhparent
    WHERE p.relname = 'audit_logs' AND c.relname ~ '^audit_logs_[0-9]{4}_[0-9]{2}$'
  LOOP
    -- relname is audit_logs_YYYY_MM; partitions are UTC months.
    month_end := (to_date(substring(part.relname from 12), 'YYYY_MM') + interval '1 month')::timestamp AT TIME ZONE 'UTC';
    IF month_end <= now() - retention THEN
      EXECUTE format('DROP TABLE %I', part.relname);
      dropped := dropped + 1;
    END IF;
  END LOOP;
  RETURN dropped;
END $$;--> statement-breakpoint
CREATE TRIGGER audit_logs_no_update_delete BEFORE UPDATE OR DELETE ON "audit_logs"
  FOR EACH ROW EXECUTE FUNCTION audit_logs_block_mutation();--> statement-breakpoint
CREATE TRIGGER audit_logs_no_truncate BEFORE TRUNCATE ON "audit_logs"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_logs_block_mutation();--> statement-breakpoint
SELECT audit_logs_ensure_partitions(3);
