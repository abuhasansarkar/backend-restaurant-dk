CREATE TABLE "menu_price_history" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"variant_id" uuid,
	"price_ore" integer NOT NULL,
	"valid_from" timestamp with time zone NOT NULL,
	"valid_until" timestamp with time zone,
	CONSTRAINT "menu_price_history_period" CHECK ("menu_price_history"."valid_until" is null or "menu_price_history"."valid_until" >= "menu_price_history"."valid_from")
);
--> statement-breakpoint
CREATE TABLE "offer_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"offer_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"variant_id" uuid,
	"price_ore" integer,
	CONSTRAINT "offer_items_once_uq" UNIQUE NULLS NOT DISTINCT("offer_id","item_id","variant_id"),
	CONSTRAINT "offer_items_price" CHECK ("offer_items"."price_ore" is null or "offer_items"."price_ore" between 1 and 1000000)
);
--> statement-breakpoint
CREATE TABLE "offer_windows" (
	"id" uuid PRIMARY KEY NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"offer_id" uuid NOT NULL,
	"starts_at" time NOT NULL,
	"ends_at" time NOT NULL,
	CONSTRAINT "offer_windows_hours" CHECK ("offer_windows"."starts_at" <> "offer_windows"."ends_at" and "offer_windows"."starts_at" < '24:00')
);
--> statement-breakpoint
CREATE TABLE "offers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"name_da" text NOT NULL,
	"name_en" text,
	"kind" text NOT NULL,
	"percent" integer,
	"amount_ore" integer,
	"starts_on" date NOT NULL,
	"ends_on" date NOT NULL,
	"weekdays" integer[],
	"combine_with_coupons" boolean DEFAULT false NOT NULL,
	"paused_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "offers_id_restaurant_uq" UNIQUE("id","restaurant_id"),
	CONSTRAINT "offers_kind" CHECK (("offers"."kind" = 'percent' and "offers"."percent" is not null and "offers"."amount_ore" is null)
        or ("offers"."kind" = 'amount' and "offers"."amount_ore" is not null and "offers"."percent" is null)
        or ("offers"."kind" = 'price' and "offers"."percent" is null and "offers"."amount_ore" is null)),
	CONSTRAINT "offers_percent" CHECK ("offers"."percent" is null or "offers"."percent" between 1 and 99),
	CONSTRAINT "offers_amount" CHECK ("offers"."amount_ore" is null or "offers"."amount_ore" between 1 and 1000000),
	CONSTRAINT "offers_days" CHECK ("offers"."ends_on" >= "offers"."starts_on" and "offers"."ends_on" - "offers"."starts_on" < 92),
	CONSTRAINT "offers_weekdays" CHECK ("offers"."weekdays" is null or (cardinality("offers"."weekdays") between 1 and 7 and "offers"."weekdays" <@ array[1, 2, 3, 4, 5, 6, 7]))
);
--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "normal_unit_price_ore" integer;--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "offer" jsonb;--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "coupon_eligible" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "menu_price_history" ADD CONSTRAINT "menu_price_history_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "menu_price_history" ADD CONSTRAINT "menu_price_history_variant_id_item_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."item_variants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "menu_price_history" ADD CONSTRAINT "menu_price_history_item_same_restaurant_fk" FOREIGN KEY ("item_id","restaurant_id") REFERENCES "public"."menu_items"("id","restaurant_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offer_items" ADD CONSTRAINT "offer_items_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offer_items" ADD CONSTRAINT "offer_items_variant_id_item_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."item_variants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offer_items" ADD CONSTRAINT "offer_items_offer_same_restaurant_fk" FOREIGN KEY ("offer_id","restaurant_id") REFERENCES "public"."offers"("id","restaurant_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offer_items" ADD CONSTRAINT "offer_items_item_same_restaurant_fk" FOREIGN KEY ("item_id","restaurant_id") REFERENCES "public"."menu_items"("id","restaurant_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offer_windows" ADD CONSTRAINT "offer_windows_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offer_windows" ADD CONSTRAINT "offer_windows_offer_same_restaurant_fk" FOREIGN KEY ("offer_id","restaurant_id") REFERENCES "public"."offers"("id","restaurant_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offers" ADD CONSTRAINT "offers_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offers" ADD CONSTRAINT "offers_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "menu_price_history_item_idx" ON "menu_price_history" USING btree ("item_id","variant_id","valid_from");--> statement-breakpoint
CREATE UNIQUE INDEX "menu_price_history_open_item_uq" ON "menu_price_history" USING btree ("item_id") WHERE "menu_price_history"."valid_until" is null and "menu_price_history"."variant_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "menu_price_history_open_variant_uq" ON "menu_price_history" USING btree ("variant_id") WHERE "menu_price_history"."valid_until" is null and "menu_price_history"."variant_id" is not null;--> statement-breakpoint
CREATE INDEX "offer_items_item_idx" ON "offer_items" USING btree ("item_id");--> statement-breakpoint
CREATE INDEX "offer_windows_offer_idx" ON "offer_windows" USING btree ("offer_id");--> statement-breakpoint
CREATE INDEX "offers_restaurant_ends_idx" ON "offers" USING btree ("restaurant_id","ends_on");--> statement-breakpoint
CREATE INDEX "order_items_offer_idx" ON "order_items" USING btree (("offer"->>'offerId')) WHERE "order_items"."offer" is not null;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_offer" CHECK (("order_items"."offer" is null) = ("order_items"."normal_unit_price_ore" is null) and ("order_items"."normal_unit_price_ore" is null or "order_items"."normal_unit_price_ore" > "order_items"."unit_price_ore"));--> statement-breakpoint
-- F42 (written by hand): what an item costs today, known to be unchanged at least since its row was
-- last touched. Earlier prices are unknown, so no before price is shown until enough days are on record.
INSERT INTO "menu_price_history" ("restaurant_id", "item_id", "variant_id", "price_ore", "valid_from")
SELECT "restaurant_id", "id", NULL, "base_price_ore", least("updated_at", now()) FROM "menu_items" WHERE "deleted_at" IS NULL;--> statement-breakpoint
INSERT INTO "menu_price_history" ("restaurant_id", "item_id", "variant_id", "price_ore", "valid_from")
SELECT v."restaurant_id", v."item_id", v."id", v."price_ore", least(v."updated_at", now())
FROM "item_variants" v JOIN "menu_items" i ON i."id" = v."item_id" WHERE i."deleted_at" IS NULL;--> statement-breakpoint
-- Every later price is recorded by the database itself, whoever changes it (editor, import, script).
CREATE OR REPLACE FUNCTION menu_price_history_record() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  -- Not now(): a transaction that waited for the row lock may have started before the last change.
  changed_at timestamptz := clock_timestamp();
  item uuid;
  variant uuid;
  price integer;
BEGIN
  IF TG_TABLE_NAME = 'menu_items' THEN
    item := NEW.id;
    price := NEW.base_price_ore;
  ELSE
    item := NEW.item_id;
    variant := NEW.id;
    price := NEW.price_ore;
  END IF;
  UPDATE menu_price_history SET valid_until = greatest(changed_at, valid_from)
    WHERE item_id = item AND variant_id IS NOT DISTINCT FROM variant AND valid_until IS NULL;
  INSERT INTO menu_price_history (restaurant_id, item_id, variant_id, price_ore, valid_from)
    VALUES (NEW.restaurant_id, item, variant, price, changed_at);
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER menu_items_price_created AFTER INSERT ON "menu_items"
  FOR EACH ROW EXECUTE FUNCTION menu_price_history_record();--> statement-breakpoint
CREATE TRIGGER menu_items_price_changed AFTER UPDATE OF "base_price_ore" ON "menu_items"
  FOR EACH ROW WHEN (OLD."base_price_ore" IS DISTINCT FROM NEW."base_price_ore")
  EXECUTE FUNCTION menu_price_history_record();--> statement-breakpoint
CREATE TRIGGER item_variants_price_created AFTER INSERT ON "item_variants"
  FOR EACH ROW EXECUTE FUNCTION menu_price_history_record();--> statement-breakpoint
CREATE TRIGGER item_variants_price_changed AFTER UPDATE OF "price_ore" ON "item_variants"
  FOR EACH ROW WHEN (OLD."price_ore" IS DISTINCT FROM NEW."price_ore")
  EXECUTE FUNCTION menu_price_history_record();
