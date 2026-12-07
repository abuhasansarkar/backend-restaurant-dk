CREATE TABLE "payment_matches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"payment_id" uuid NOT NULL,
	"terminal_transaction_id" uuid NOT NULL,
	"match_type" text NOT NULL,
	"matched_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pos_credentials" (
	"merchant_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"data_enc" text,
	"imported_until" timestamp with time zone,
	"last_import_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pos_credentials_merchant_id_provider_pk" PRIMARY KEY("merchant_id","provider")
);
--> statement-breakpoint
CREATE TABLE "terminal_transactions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"provider_tx_id" text NOT NULL,
	"merchant_id" uuid NOT NULL,
	"restaurant_id" uuid,
	"pos_device_id" uuid,
	"terminal_id" text NOT NULL,
	"amount_ore" integer NOT NULL,
	"currency" text DEFAULT 'DKK' NOT NULL,
	"method" text NOT NULL,
	"status" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"reference" text,
	"masked_pan" text,
	"source" text NOT NULL,
	"auto_match_disabled" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "terminal_transactions_amount" CHECK ("terminal_transactions"."amount_ore" between 0 and 10000000)
);
--> statement-breakpoint
ALTER TABLE "payment_matches" ADD CONSTRAINT "payment_matches_payment_id_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_matches" ADD CONSTRAINT "payment_matches_terminal_transaction_id_terminal_transactions_id_fk" FOREIGN KEY ("terminal_transaction_id") REFERENCES "public"."terminal_transactions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_matches" ADD CONSTRAINT "payment_matches_matched_by_users_id_fk" FOREIGN KEY ("matched_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_credentials" ADD CONSTRAINT "pos_credentials_merchant_id_merchants_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."merchants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "terminal_transactions" ADD CONSTRAINT "terminal_transactions_merchant_id_merchants_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."merchants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "terminal_transactions" ADD CONSTRAINT "terminal_transactions_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "terminal_transactions" ADD CONSTRAINT "terminal_transactions_pos_device_id_pos_devices_id_fk" FOREIGN KEY ("pos_device_id") REFERENCES "public"."pos_devices"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_matches_tx_uq" ON "payment_matches" USING btree ("terminal_transaction_id");--> statement-breakpoint
CREATE INDEX "payment_matches_payment_idx" ON "payment_matches" USING btree ("payment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "terminal_transactions_provider_tx_uq" ON "terminal_transactions" USING btree ("provider","provider_tx_id");--> statement-breakpoint
CREATE INDEX "terminal_transactions_restaurant_idx" ON "terminal_transactions" USING btree ("restaurant_id","occurred_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "pos_devices_provider_terminal_uq" ON "pos_devices" USING btree ("provider","terminal_id") WHERE "pos_devices"."terminal_id" is not null and "pos_devices"."status" <> 'rejected';