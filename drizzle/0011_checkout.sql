CREATE TABLE "blocked_phones" (
	"phone_e164" text PRIMARY KEY NOT NULL,
	"reason" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "checkouts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"customer_id" uuid,
	"contact" jsonb NOT NULL,
	"contact_phone" text NOT NULL,
	"idempotency_scope" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"total_ore" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "checkouts_total_nonneg" CHECK ("checkouts"."total_ore" >= 0)
);
--> statement-breakpoint
CREATE TABLE "order_item_modifiers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"order_item_id" uuid NOT NULL,
	"option_id" uuid NOT NULL,
	"group_id" uuid NOT NULL,
	"name_da" text NOT NULL,
	"name_en" text,
	"price_delta_ore" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "order_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"restaurant_order_id" uuid NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"name_da" text NOT NULL,
	"name_en" text,
	"variant" jsonb,
	"unit_price_ore" integer NOT NULL,
	"qty" integer NOT NULL,
	"line_total_ore" integer NOT NULL,
	"vat_rate_bp" integer NOT NULL,
	"vat_ore" integer NOT NULL,
	"note" text,
	"allergens" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"sort" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "order_items_line_total" CHECK ("order_items"."line_total_ore" = "order_items"."unit_price_ore" * "order_items"."qty"),
	CONSTRAINT "order_items_qty" CHECK ("order_items"."qty" > 0)
);
--> statement-breakpoint
CREATE TABLE "order_status_history" (
	"id" uuid PRIMARY KEY NOT NULL,
	"restaurant_order_id" uuid NOT NULL,
	"from_status" text,
	"to_status" text NOT NULL,
	"actor_user_id" uuid,
	"actor_role" text NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"restaurant_order_id" uuid NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"method" text NOT NULL,
	"status" text DEFAULT 'unpaid' NOT NULL,
	"amount_due_ore" integer NOT NULL,
	"amount_paid_ore" integer DEFAULT 0 NOT NULL,
	"provider" text,
	"provider_account_id" text,
	"paid_confirmed_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payments_amounts" CHECK ("payments"."amount_due_ore" >= 0 and "payments"."amount_paid_ore" >= 0 and "payments"."amount_paid_ore" <= "payments"."amount_due_ore")
);
--> statement-breakpoint
CREATE TABLE "restaurant_order_counters" (
	"restaurant_id" uuid PRIMARY KEY NOT NULL,
	"prefix" text NOT NULL,
	"next_number" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "restaurant_orders" (
	"id" uuid PRIMARY KEY NOT NULL,
	"checkout_id" uuid NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"customer_id" uuid,
	"order_number" text NOT NULL,
	"fulfilment" text NOT NULL,
	"scheduled_for" timestamp with time zone,
	"status" text DEFAULT 'placed' NOT NULL,
	"contact" jsonb NOT NULL,
	"restaurant_snapshot" jsonb NOT NULL,
	"address" jsonb,
	"address_point" geography(Point,4326),
	"zone_id" uuid,
	"note" text,
	"items_subtotal_ore" integer NOT NULL,
	"delivery_fee_ore" integer DEFAULT 0 NOT NULL,
	"service_fee_ore" integer DEFAULT 0 NOT NULL,
	"discount_ore" integer DEFAULT 0 NOT NULL,
	"marketplace_commission_ore" integer DEFAULT 0 NOT NULL,
	"total_ore" integer NOT NULL,
	"vat_breakdown" jsonb NOT NULL,
	"prep_minutes" integer NOT NULL,
	"eta_min" integer,
	"eta_max" integer,
	"accepted_at" timestamp with time zone,
	"ready_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"cancel_reason" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "restaurant_orders_no_commission" CHECK ("restaurant_orders"."marketplace_commission_ore" = 0),
	CONSTRAINT "restaurant_orders_total" CHECK ("restaurant_orders"."total_ore" = "restaurant_orders"."items_subtotal_ore" + "restaurant_orders"."delivery_fee_ore" + "restaurant_orders"."service_fee_ore" - "restaurant_orders"."discount_ore"),
	CONSTRAINT "restaurant_orders_amounts_nonneg" CHECK ("restaurant_orders"."items_subtotal_ore" >= 0 and "restaurant_orders"."delivery_fee_ore" >= 0 and "restaurant_orders"."service_fee_ore" >= 0 and "restaurant_orders"."discount_ore" >= 0 and "restaurant_orders"."total_ore" >= 0),
	CONSTRAINT "restaurant_orders_address" CHECK ("restaurant_orders"."fulfilment" = 'pickup' or ("restaurant_orders"."address" is not null and "restaurant_orders"."address_point" is not null))
);
--> statement-breakpoint
ALTER TABLE "checkouts" ADD CONSTRAINT "checkouts_customer_id_customers_user_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("user_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_item_modifiers" ADD CONSTRAINT "order_item_modifiers_order_item_id_order_items_id_fk" FOREIGN KEY ("order_item_id") REFERENCES "public"."order_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_restaurant_order_id_restaurant_orders_id_fk" FOREIGN KEY ("restaurant_order_id") REFERENCES "public"."restaurant_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_status_history" ADD CONSTRAINT "order_status_history_restaurant_order_id_restaurant_orders_id_fk" FOREIGN KEY ("restaurant_order_id") REFERENCES "public"."restaurant_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_restaurant_order_id_restaurant_orders_id_fk" FOREIGN KEY ("restaurant_order_id") REFERENCES "public"."restaurant_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restaurant_order_counters" ADD CONSTRAINT "restaurant_order_counters_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restaurant_orders" ADD CONSTRAINT "restaurant_orders_checkout_id_checkouts_id_fk" FOREIGN KEY ("checkout_id") REFERENCES "public"."checkouts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restaurant_orders" ADD CONSTRAINT "restaurant_orders_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restaurant_orders" ADD CONSTRAINT "restaurant_orders_customer_id_customers_user_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("user_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restaurant_orders" ADD CONSTRAINT "restaurant_orders_zone_id_delivery_zones_id_fk" FOREIGN KEY ("zone_id") REFERENCES "public"."delivery_zones"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "checkouts_idempotency_uq" ON "checkouts" USING btree ("idempotency_scope","idempotency_key");--> statement-breakpoint
CREATE INDEX "checkouts_customer_idx" ON "checkouts" USING btree ("customer_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "checkouts_contact_phone_idx" ON "checkouts" USING btree ("contact_phone");--> statement-breakpoint
CREATE INDEX "order_item_modifiers_item_idx" ON "order_item_modifiers" USING btree ("order_item_id");--> statement-breakpoint
CREATE INDEX "order_items_order_idx" ON "order_items" USING btree ("restaurant_order_id");--> statement-breakpoint
CREATE INDEX "order_status_history_order_idx" ON "order_status_history" USING btree ("restaurant_order_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "payments_order_uq" ON "payments" USING btree ("restaurant_order_id");--> statement-breakpoint
CREATE INDEX "payments_restaurant_status_idx" ON "payments" USING btree ("restaurant_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "restaurant_orders_number_uq" ON "restaurant_orders" USING btree ("restaurant_id","order_number");--> statement-breakpoint
CREATE INDEX "restaurant_orders_restaurant_status_idx" ON "restaurant_orders" USING btree ("restaurant_id","status","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "restaurant_orders_checkout_idx" ON "restaurant_orders" USING btree ("checkout_id");--> statement-breakpoint
CREATE INDEX "restaurant_orders_customer_idx" ON "restaurant_orders" USING btree ("customer_id");