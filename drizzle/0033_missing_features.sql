CREATE TABLE "group_order_participants" (
	"id" uuid PRIMARY KEY NOT NULL,
	"group_id" uuid NOT NULL,
	"name" text NOT NULL,
	"key_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "group_orders" (
	"id" uuid PRIMARY KEY NOT NULL,
	"cart_id" uuid NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"token" text NOT NULL,
	"host_name" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "order_changes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"restaurant_order_id" uuid NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"lines" jsonb NOT NULL,
	"amount_ore" integer NOT NULL,
	"refund_ore" integer DEFAULT 0 NOT NULL,
	"refunded_at" timestamp with time zone,
	"actor_user_id" uuid,
	"actor_role" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_changes_amounts" CHECK ("order_changes"."amount_ore" >= 0 and "order_changes"."refund_ore" >= 0)
);
--> statement-breakpoint
CREATE TABLE "complaint_photos" (
	"id" uuid PRIMARY KEY NOT NULL,
	"complaint_id" uuid NOT NULL,
	"sort" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "order_messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"restaurant_order_id" uuid NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"sender" text NOT NULL,
	"sender_user_id" uuid,
	"text" text NOT NULL,
	"read_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_messages_text" CHECK (char_length("order_messages"."text") between 1 and 1000)
);
--> statement-breakpoint
CREATE TABLE "loyalty_cards" (
	"restaurant_id" uuid NOT NULL,
	"customer_user_id" uuid NOT NULL,
	"stamps" integer DEFAULT 0 NOT NULL,
	"rewards_earned" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "loyalty_cards_restaurant_id_customer_user_id_pk" PRIMARY KEY("restaurant_id","customer_user_id"),
	CONSTRAINT "loyalty_cards_stamps" CHECK ("loyalty_cards"."stamps" >= 0 and "loyalty_cards"."rewards_earned" >= 0)
);
--> statement-breakpoint
CREATE TABLE "loyalty_programs" (
	"restaurant_id" uuid PRIMARY KEY NOT NULL,
	"active" boolean DEFAULT false NOT NULL,
	"orders_required" integer NOT NULL,
	"min_order_ore" integer DEFAULT 0 NOT NULL,
	"reward_type" text NOT NULL,
	"reward_amount_ore" integer,
	"reward_percent" integer,
	"reward_max_ore" integer,
	"reward_valid_days" integer DEFAULT 90 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "loyalty_programs_orders" CHECK ("loyalty_programs"."orders_required" between 2 and 50),
	CONSTRAINT "loyalty_programs_min_order" CHECK ("loyalty_programs"."min_order_ore" between 0 and 1000000),
	CONSTRAINT "loyalty_programs_days" CHECK ("loyalty_programs"."reward_valid_days" between 7 and 365),
	CONSTRAINT "loyalty_programs_reward" CHECK (("loyalty_programs"."reward_type" = 'fixed' and "loyalty_programs"."reward_amount_ore" between 1 and 100000 and "loyalty_programs"."reward_percent" is null and "loyalty_programs"."reward_max_ore" is null)
        or ("loyalty_programs"."reward_type" = 'percent' and "loyalty_programs"."reward_percent" between 1 and 100 and "loyalty_programs"."reward_amount_ore" is null and ("loyalty_programs"."reward_max_ore" is null or "loyalty_programs"."reward_max_ore" between 1 and 100000)))
);
--> statement-breakpoint
CREATE TABLE "loyalty_stamps" (
	"restaurant_order_id" uuid PRIMARY KEY NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"customer_user_id" uuid NOT NULL,
	"coupon_id" uuid,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "otp_codes" DROP CONSTRAINT "otp_codes_channel";--> statement-breakpoint
ALTER TABLE "media" DROP CONSTRAINT "media_owner_matches_purpose";--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "pending_email" "citext";--> statement-breakpoint
ALTER TABLE "user_identities" ADD COLUMN "refresh_token_enc" text;--> statement-breakpoint
ALTER TABLE "menu_items" ADD COLUMN "min_age" integer;--> statement-breakpoint
ALTER TABLE "cart_items" ADD COLUMN "participant_id" uuid;--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "min_age" integer;--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "for_name" text;--> statement-breakpoint
ALTER TABLE "restaurant_orders" ADD COLUMN "delivery_pin" text;--> statement-breakpoint
ALTER TABLE "restaurant_orders" ADD COLUMN "min_age" integer;--> statement-breakpoint
ALTER TABLE "restaurant_orders" ADD COLUMN "age_confirmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "delivery_assignments" ADD COLUMN "handover" text;--> statement-breakpoint
ALTER TABLE "delivery_assignments" ADD COLUMN "pin_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "delivery_assignments" ADD COLUMN "id_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "coupons" ADD COLUMN "customer_user_id" uuid;--> statement-breakpoint
ALTER TABLE "group_order_participants" ADD CONSTRAINT "group_order_participants_group_id_group_orders_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."group_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_orders" ADD CONSTRAINT "group_orders_cart_id_carts_id_fk" FOREIGN KEY ("cart_id") REFERENCES "public"."carts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_orders" ADD CONSTRAINT "group_orders_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_changes" ADD CONSTRAINT "order_changes_restaurant_order_id_restaurant_orders_id_fk" FOREIGN KEY ("restaurant_order_id") REFERENCES "public"."restaurant_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "complaint_photos" ADD CONSTRAINT "complaint_photos_complaint_id_complaints_id_fk" FOREIGN KEY ("complaint_id") REFERENCES "public"."complaints"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_messages" ADD CONSTRAINT "order_messages_restaurant_order_id_restaurant_orders_id_fk" FOREIGN KEY ("restaurant_order_id") REFERENCES "public"."restaurant_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_messages" ADD CONSTRAINT "order_messages_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_messages" ADD CONSTRAINT "order_messages_sender_user_id_users_id_fk" FOREIGN KEY ("sender_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loyalty_cards" ADD CONSTRAINT "loyalty_cards_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loyalty_cards" ADD CONSTRAINT "loyalty_cards_customer_user_id_users_id_fk" FOREIGN KEY ("customer_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loyalty_programs" ADD CONSTRAINT "loyalty_programs_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loyalty_stamps" ADD CONSTRAINT "loyalty_stamps_restaurant_order_id_restaurant_orders_id_fk" FOREIGN KEY ("restaurant_order_id") REFERENCES "public"."restaurant_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loyalty_stamps" ADD CONSTRAINT "loyalty_stamps_customer_user_id_users_id_fk" FOREIGN KEY ("customer_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loyalty_stamps" ADD CONSTRAINT "loyalty_stamps_coupon_id_coupons_id_fk" FOREIGN KEY ("coupon_id") REFERENCES "public"."coupons"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "group_order_participants_name_uq" ON "group_order_participants" USING btree ("group_id",lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "group_order_participants_key_uq" ON "group_order_participants" USING btree ("key_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "group_orders_token_uq" ON "group_orders" USING btree ("token");--> statement-breakpoint
CREATE UNIQUE INDEX "group_orders_cart_restaurant_uq" ON "group_orders" USING btree ("cart_id","restaurant_id");--> statement-breakpoint
CREATE INDEX "order_changes_order_idx" ON "order_changes" USING btree ("restaurant_order_id","created_at");--> statement-breakpoint
CREATE INDEX "complaint_photos_complaint_idx" ON "complaint_photos" USING btree ("complaint_id","sort");--> statement-breakpoint
CREATE INDEX "order_messages_order_idx" ON "order_messages" USING btree ("restaurant_order_id","created_at");--> statement-breakpoint
CREATE INDEX "order_messages_unread_idx" ON "order_messages" USING btree ("restaurant_id","sender") WHERE "order_messages"."read_at" is null;--> statement-breakpoint
CREATE INDEX "loyalty_cards_customer_idx" ON "loyalty_cards" USING btree ("customer_user_id");--> statement-breakpoint
CREATE INDEX "loyalty_stamps_customer_idx" ON "loyalty_stamps" USING btree ("customer_user_id","restaurant_id");--> statement-breakpoint
ALTER TABLE "cart_items" ADD CONSTRAINT "cart_items_participant_id_group_order_participants_id_fk" FOREIGN KEY ("participant_id") REFERENCES "public"."group_order_participants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coupons" ADD CONSTRAINT "coupons_customer_user_id_users_id_fk" FOREIGN KEY ("customer_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "coupons_customer_idx" ON "coupons" USING btree ("customer_user_id") WHERE "coupons"."customer_user_id" is not null;--> statement-breakpoint
ALTER TABLE "otp_codes" ADD CONSTRAINT "otp_codes_channel" CHECK (case when "otp_codes"."purpose" in ('verify_email', 'change_email') then "otp_codes"."phone_e164" is null and "otp_codes"."user_id" is not null else "otp_codes"."phone_e164" is not null end);--> statement-breakpoint
ALTER TABLE "media" ADD CONSTRAINT "media_owner_matches_purpose" CHECK (("media"."restaurant_id" is null) = ("media"."purpose" in ('banner', 'cuisine', 'platform', 'complaint')));--> statement-breakpoint
ALTER TABLE "menu_items" ADD CONSTRAINT "menu_items_min_age" CHECK ("menu_items"."min_age" is null or "menu_items"."min_age" in (16, 18));--> statement-breakpoint
ALTER TABLE "restaurant_orders" ADD CONSTRAINT "restaurant_orders_pin" CHECK ("restaurant_orders"."delivery_pin" is null or "restaurant_orders"."delivery_pin" ~ '^[0-9]{4}$');