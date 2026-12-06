CREATE TABLE "media" (
	"id" uuid PRIMARY KEY NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"content_type" text NOT NULL,
	"declared_bytes" integer NOT NULL,
	"uploaded_bytes" integer,
	"original_key" text NOT NULL,
	"variants" jsonb,
	"width" integer,
	"height" integer,
	"failure_reason" text,
	"created_by" uuid,
	"attached_to_type" text,
	"attached_to_id" uuid,
	"attached_at" timestamp with time zone,
	"processed_at" timestamp with time zone,
	"original_deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "media_attachment_pair" CHECK (("media"."attached_to_type" is null) = ("media"."attached_to_id" is null))
);
--> statement-breakpoint
ALTER TABLE "media" ADD CONSTRAINT "media_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media" ADD CONSTRAINT "media_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "media_restaurant_idx" ON "media" USING btree ("restaurant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "media_attachment_uq" ON "media" USING btree ("attached_to_type","attached_to_id") WHERE "media"."attached_to_id" is not null;--> statement-breakpoint
CREATE INDEX "media_unattached_idx" ON "media" USING btree ("created_at") WHERE "media"."attached_to_id" is null;--> statement-breakpoint
CREATE INDEX "media_original_retention_idx" ON "media" USING btree ("processed_at") WHERE "media"."original_deleted_at" is null and "media"."status" = 'ready';