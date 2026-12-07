CREATE TABLE "coupon_redemptions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"coupon_id" uuid NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"restaurant_order_id" uuid NOT NULL,
	"customer_key" text NOT NULL,
	"discount_ore" integer NOT NULL,
	"released_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "coupon_redemptions_discount" CHECK ("coupon_redemptions"."discount_ore" >= 0)
);
--> statement-breakpoint
CREATE TABLE "coupons" (
	"id" uuid PRIMARY KEY NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"code" text NOT NULL,
	"type" text NOT NULL,
	"amount_ore" integer,
	"percent" integer,
	"max_discount_ore" integer,
	"min_subtotal_ore" integer DEFAULT 0 NOT NULL,
	"valid_from" timestamp with time zone,
	"valid_until" timestamp with time zone,
	"usage_limit" integer,
	"per_customer_limit" integer,
	"first_order_only" boolean DEFAULT false NOT NULL,
	"fulfilment" text DEFAULT 'any' NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"used_count" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "coupons_code" CHECK ("coupons"."code" ~ '^[A-Z0-9-]{3,32}$'),
	CONSTRAINT "coupons_kind" CHECK (("coupons"."type" = 'fixed' and "coupons"."amount_ore" is not null and "coupons"."percent" is null and "coupons"."max_discount_ore" is null)
        or ("coupons"."type" = 'percent' and "coupons"."percent" is not null and "coupons"."amount_ore" is null)),
	CONSTRAINT "coupons_amount" CHECK ("coupons"."amount_ore" is null or "coupons"."amount_ore" between 1 and 100000),
	CONSTRAINT "coupons_percent" CHECK ("coupons"."percent" is null or "coupons"."percent" between 1 and 100),
	CONSTRAINT "coupons_max_discount" CHECK ("coupons"."max_discount_ore" is null or "coupons"."max_discount_ore" between 1 and 100000),
	CONSTRAINT "coupons_min_subtotal" CHECK ("coupons"."min_subtotal_ore" between 0 and 1000000),
	CONSTRAINT "coupons_validity" CHECK ("coupons"."valid_from" is null or "coupons"."valid_until" is null or "coupons"."valid_from" < "coupons"."valid_until"),
	CONSTRAINT "coupons_limits" CHECK (("coupons"."usage_limit" is null or "coupons"."usage_limit" >= 1) and ("coupons"."per_customer_limit" is null or "coupons"."per_customer_limit" >= 1)),
	CONSTRAINT "coupons_used" CHECK ("coupons"."used_count" >= 0 and ("coupons"."usage_limit" is null or "coupons"."used_count" <= "coupons"."usage_limit"))
);
--> statement-breakpoint
ALTER TABLE "restaurant_orders" ADD COLUMN "coupon_snapshot" jsonb;--> statement-breakpoint
ALTER TABLE "coupon_redemptions" ADD CONSTRAINT "coupon_redemptions_coupon_id_coupons_id_fk" FOREIGN KEY ("coupon_id") REFERENCES "public"."coupons"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coupon_redemptions" ADD CONSTRAINT "coupon_redemptions_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coupon_redemptions" ADD CONSTRAINT "coupon_redemptions_restaurant_order_id_restaurant_orders_id_fk" FOREIGN KEY ("restaurant_order_id") REFERENCES "public"."restaurant_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coupons" ADD CONSTRAINT "coupons_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coupons" ADD CONSTRAINT "coupons_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "coupon_redemptions_order_uq" ON "coupon_redemptions" USING btree ("restaurant_order_id");--> statement-breakpoint
CREATE INDEX "coupon_redemptions_customer_idx" ON "coupon_redemptions" USING btree ("coupon_id","customer_key") WHERE "coupon_redemptions"."released_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "coupons_restaurant_code_uq" ON "coupons" USING btree ("restaurant_id","code") WHERE "coupons"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "coupons_restaurant_idx" ON "coupons" USING btree ("restaurant_id","created_at");