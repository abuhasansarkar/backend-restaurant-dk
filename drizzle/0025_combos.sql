CREATE TABLE "combo_slot_choices" (
	"id" uuid PRIMARY KEY NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"slot_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"variant_id" uuid,
	"supplement_ore" integer DEFAULT 0 NOT NULL,
	"sort" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "combo_slot_choices_supplement" CHECK ("supplement_ore" between 0 and 1000000)
);
--> statement-breakpoint
CREATE TABLE "combo_slots" (
	"id" uuid PRIMARY KEY NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"combo_id" uuid NOT NULL,
	"name_da" text NOT NULL,
	"name_en" text,
	"min_select" integer DEFAULT 1 NOT NULL,
	"max_select" integer DEFAULT 1 NOT NULL,
	"allow_repeat" boolean DEFAULT false NOT NULL,
	"sort" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "combo_slots_id_restaurant_uq" UNIQUE("id","restaurant_id"),
	CONSTRAINT "combo_slots_select" CHECK ("combo_slots"."min_select" >= 1 and "combo_slots"."min_select" <= "combo_slots"."max_select" and "combo_slots"."max_select" <= 5)
);
--> statement-breakpoint
CREATE TABLE "combos" (
	"id" uuid PRIMARY KEY NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"category_id" uuid,
	"name_da" text NOT NULL,
	"name_en" text,
	"description_da" text,
	"description_en" text,
	"price_ore" integer NOT NULL,
	"is_available" boolean DEFAULT true NOT NULL,
	"sort" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "combos_id_restaurant_uq" UNIQUE("id","restaurant_id"),
	CONSTRAINT "combos_price" CHECK ("price_ore" between 0 and 1000000)
);
--> statement-breakpoint
ALTER TABLE "cart_items" ALTER COLUMN "item_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "order_items" ALTER COLUMN "item_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "cart_items" ADD COLUMN "combo_id" uuid;--> statement-breakpoint
ALTER TABLE "cart_items" ADD COLUMN "combo_choices" jsonb;--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "combo_id" uuid;--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "combo" jsonb;--> statement-breakpoint
ALTER TABLE "combo_slot_choices" ADD CONSTRAINT "combo_slot_choices_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "combo_slot_choices" ADD CONSTRAINT "combo_slot_choices_slot_same_restaurant_fk" FOREIGN KEY ("slot_id","restaurant_id") REFERENCES "public"."combo_slots"("id","restaurant_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "combo_slot_choices" ADD CONSTRAINT "combo_slot_choices_item_same_restaurant_fk" FOREIGN KEY ("item_id","restaurant_id") REFERENCES "public"."menu_items"("id","restaurant_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "combo_slots" ADD CONSTRAINT "combo_slots_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "combo_slots" ADD CONSTRAINT "combo_slots_combo_same_restaurant_fk" FOREIGN KEY ("combo_id","restaurant_id") REFERENCES "public"."combos"("id","restaurant_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "combos" ADD CONSTRAINT "combos_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "combos" ADD CONSTRAINT "combos_category_same_restaurant_fk" FOREIGN KEY ("category_id","restaurant_id") REFERENCES "public"."menu_categories"("id","restaurant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "combo_slot_choices_slot_idx" ON "combo_slot_choices" USING btree ("slot_id","sort");--> statement-breakpoint
CREATE INDEX "combo_slot_choices_item_idx" ON "combo_slot_choices" USING btree ("item_id");--> statement-breakpoint
CREATE INDEX "combo_slots_combo_idx" ON "combo_slots" USING btree ("combo_id","sort");--> statement-breakpoint
CREATE INDEX "combos_restaurant_idx" ON "combos" USING btree ("restaurant_id","sort");--> statement-breakpoint
ALTER TABLE "cart_items" ADD CONSTRAINT "cart_items_combo_id_combos_id_fk" FOREIGN KEY ("combo_id") REFERENCES "public"."combos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cart_items" ADD CONSTRAINT "cart_items_kind" CHECK (("cart_items"."item_id" is null) <> ("cart_items"."combo_id" is null) and ("cart_items"."combo_id" is null) = ("cart_items"."combo_choices" is null));--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_kind" CHECK (("order_items"."item_id" is null) <> ("order_items"."combo_id" is null) and ("order_items"."combo_id" is null) = ("order_items"."combo" is null));