CREATE TABLE "merchant_applications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"merchant_id" uuid NOT NULL,
	"submitted_by" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"checklist" jsonb NOT NULL,
	"reviewed_by" uuid,
	"reviewed_at" timestamp with time zone,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pos_devices" (
	"id" uuid PRIMARY KEY NOT NULL,
	"merchant_id" uuid NOT NULL,
	"restaurant_id" uuid,
	"provider" text NOT NULL,
	"serial_no" text NOT NULL,
	"invoice_no" text NOT NULL,
	"terminal_id" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"match_result" text NOT NULL,
	"status_reason" text,
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sold_terminals" (
	"id" uuid PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"serial_no" text NOT NULL,
	"invoice_no" text NOT NULL,
	"sold_to_cvr" text,
	"sold_at" date,
	"imported_batch_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "terms_acceptances" (
	"id" uuid PRIMARY KEY NOT NULL,
	"merchant_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"terms_version" text NOT NULL,
	"accepted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ip" text
);
--> statement-breakpoint
ALTER TABLE "merchants" ADD COLUMN "cvr_verified" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "merchants" ADD COLUMN "company_type" text;--> statement-breakpoint
ALTER TABLE "merchants" ADD COLUMN "address_street" text;--> statement-breakpoint
ALTER TABLE "merchants" ADD COLUMN "address_postcode" text;--> statement-breakpoint
ALTER TABLE "merchants" ADD COLUMN "address_city" text;--> statement-breakpoint
ALTER TABLE "merchants" ADD COLUMN "company_phone" text;--> statement-breakpoint
ALTER TABLE "merchants" ADD COLUMN "contact_email" text;--> statement-breakpoint
ALTER TABLE "merchants" ADD COLUMN "bank_account_enc" text;--> statement-breakpoint
ALTER TABLE "merchants" ADD COLUMN "pos_grace_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "merchants" ADD COLUMN "verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "merchant_applications" ADD CONSTRAINT "merchant_applications_merchant_id_merchants_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."merchants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant_applications" ADD CONSTRAINT "merchant_applications_submitted_by_users_id_fk" FOREIGN KEY ("submitted_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant_applications" ADD CONSTRAINT "merchant_applications_reviewed_by_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_devices" ADD CONSTRAINT "pos_devices_merchant_id_merchants_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."merchants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_devices" ADD CONSTRAINT "pos_devices_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "terms_acceptances" ADD CONSTRAINT "terms_acceptances_merchant_id_merchants_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."merchants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "terms_acceptances" ADD CONSTRAINT "terms_acceptances_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "merchant_applications_one_pending_uq" ON "merchant_applications" USING btree ("merchant_id") WHERE "merchant_applications"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "merchant_applications_status_idx" ON "merchant_applications" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "merchant_applications_submitted_by_idx" ON "merchant_applications" USING btree ("submitted_by");--> statement-breakpoint
CREATE UNIQUE INDEX "pos_devices_provider_serial_uq" ON "pos_devices" USING btree ("provider","serial_no") WHERE "pos_devices"."status" <> 'rejected';--> statement-breakpoint
CREATE INDEX "pos_devices_merchant_idx" ON "pos_devices" USING btree ("merchant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "sold_terminals_provider_serial_uq" ON "sold_terminals" USING btree ("provider","serial_no");--> statement-breakpoint
CREATE INDEX "terms_acceptances_merchant_idx" ON "terms_acceptances" USING btree ("merchant_id");