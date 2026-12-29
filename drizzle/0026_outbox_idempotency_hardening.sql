DROP INDEX "outbox_unpublished_idx";--> statement-breakpoint
ALTER TABLE "idempotency_keys" ADD COLUMN "committed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "idempotency_keys" ADD COLUMN "committed_ref" text;--> statement-breakpoint
ALTER TABLE "outbox" ADD COLUMN "status" text DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE "outbox" ADD COLUMN "next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "outbox" ADD COLUMN "claimed_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "outbox" ADD COLUMN "last_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "outbox" ADD COLUMN "dead_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "outbox_due_idx" ON "outbox" USING btree ("status","next_attempt_at","id") WHERE "outbox"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "outbox_open_aggregate_idx" ON "outbox" USING btree ("aggregate","aggregate_id","id") WHERE "outbox"."status" <> 'published';--> statement-breakpoint
-- F30 A backfill: published events keep their date; events past the old 10-attempt limit (silently skipped until now) become dead, so the admin list shows them for replay.
UPDATE "outbox" SET "status" = 'published' WHERE "published_at" IS NOT NULL;--> statement-breakpoint
UPDATE "outbox" SET "status" = 'dead', "dead_at" = now() WHERE "published_at" IS NULL AND "attempts" >= 10;--> statement-breakpoint
ALTER TABLE "outbox" ADD CONSTRAINT "outbox_status_dates" CHECK (("outbox"."status" = 'published') = ("outbox"."published_at" is not null) and ("outbox"."status" = 'dead') = ("outbox"."dead_at" is not null));