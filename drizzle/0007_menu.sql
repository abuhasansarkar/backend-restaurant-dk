CREATE TABLE "allergens" (
	"code" text PRIMARY KEY NOT NULL,
	"name_da" text NOT NULL,
	"name_en" text NOT NULL,
	"sort" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "item_variants" (
	"id" uuid PRIMARY KEY NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"name_da" text NOT NULL,
	"name_en" text,
	"price_ore" integer NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"sort" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "item_variants_price_range" CHECK ("item_variants"."price_ore" between 0 and 1000000)
);
--> statement-breakpoint
CREATE TABLE "menu_categories" (
	"id" uuid PRIMARY KEY NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"name_da" text NOT NULL,
	"name_en" text,
	"description_da" text,
	"description_en" text,
	"sort" integer DEFAULT 0 NOT NULL,
	"available_from" time,
	"available_until" time,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "menu_categories_id_restaurant_uq" UNIQUE("id","restaurant_id"),
	CONSTRAINT "menu_categories_window_pair" CHECK (("menu_categories"."available_from" is null) = ("menu_categories"."available_until" is null))
);
--> statement-breakpoint
CREATE TABLE "menu_imports" (
	"id" uuid PRIMARY KEY NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"format" text NOT NULL,
	"status" text NOT NULL,
	"summary" jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "menu_item_allergens" (
	"item_id" uuid NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"allergen_code" text NOT NULL,
	"level" text NOT NULL,
	CONSTRAINT "menu_item_allergens_item_id_allergen_code_pk" PRIMARY KEY("item_id","allergen_code")
);
--> statement-breakpoint
CREATE TABLE "menu_item_modifier_groups" (
	"item_id" uuid NOT NULL,
	"group_id" uuid NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"sort" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "menu_item_modifier_groups_item_id_group_id_pk" PRIMARY KEY("item_id","group_id")
);
--> statement-breakpoint
CREATE TABLE "menu_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"category_id" uuid NOT NULL,
	"sku" text,
	"name_da" text NOT NULL,
	"name_en" text,
	"description_da" text,
	"description_en" text,
	"base_price_ore" integer NOT NULL,
	"vat_rate_bp" integer DEFAULT 2500 NOT NULL,
	"is_available" boolean DEFAULT true NOT NULL,
	"sold_out_until" timestamp with time zone,
	"dietary_flags" text[] DEFAULT '{}'::text[] NOT NULL,
	"delivery_allowed" boolean DEFAULT true NOT NULL,
	"pickup_allowed" boolean DEFAULT true NOT NULL,
	"allergens_declared_at" timestamp with time zone,
	"sort" integer DEFAULT 0 NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "menu_items_id_restaurant_uq" UNIQUE("id","restaurant_id"),
	CONSTRAINT "menu_items_price_range" CHECK ("menu_items"."base_price_ore" between 0 and 1000000),
	CONSTRAINT "menu_items_vat_range" CHECK ("menu_items"."vat_rate_bp" between 0 and 2500),
	CONSTRAINT "menu_items_fulfilment" CHECK ("menu_items"."delivery_allowed" or "menu_items"."pickup_allowed")
);
--> statement-breakpoint
CREATE TABLE "modifier_groups" (
	"id" uuid PRIMARY KEY NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"code" text,
	"name_da" text NOT NULL,
	"name_en" text,
	"min_select" integer DEFAULT 0 NOT NULL,
	"max_select" integer DEFAULT 1 NOT NULL,
	"sort" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "modifier_groups_id_restaurant_uq" UNIQUE("id","restaurant_id"),
	CONSTRAINT "modifier_groups_rule" CHECK ("modifier_groups"."min_select" >= 0 and "modifier_groups"."max_select" >= 1 and "modifier_groups"."max_select" >= "modifier_groups"."min_select")
);
--> statement-breakpoint
CREATE TABLE "modifier_options" (
	"id" uuid PRIMARY KEY NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"group_id" uuid NOT NULL,
	"name_da" text NOT NULL,
	"name_en" text,
	"price_delta_ore" integer DEFAULT 0 NOT NULL,
	"is_available" boolean DEFAULT true NOT NULL,
	"sort" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "modifier_options_delta_range" CHECK ("modifier_options"."price_delta_ore" between -1000000 and 1000000)
);
--> statement-breakpoint
ALTER TABLE "item_variants" ADD CONSTRAINT "item_variants_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "item_variants" ADD CONSTRAINT "item_variants_item_same_restaurant_fk" FOREIGN KEY ("item_id","restaurant_id") REFERENCES "public"."menu_items"("id","restaurant_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "menu_categories" ADD CONSTRAINT "menu_categories_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "menu_imports" ADD CONSTRAINT "menu_imports_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "menu_imports" ADD CONSTRAINT "menu_imports_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "menu_item_allergens" ADD CONSTRAINT "menu_item_allergens_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "menu_item_allergens" ADD CONSTRAINT "menu_item_allergens_allergen_code_allergens_code_fk" FOREIGN KEY ("allergen_code") REFERENCES "public"."allergens"("code") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "menu_item_allergens" ADD CONSTRAINT "mia_item_same_restaurant_fk" FOREIGN KEY ("item_id","restaurant_id") REFERENCES "public"."menu_items"("id","restaurant_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "menu_item_modifier_groups" ADD CONSTRAINT "menu_item_modifier_groups_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "menu_item_modifier_groups" ADD CONSTRAINT "mimg_item_same_restaurant_fk" FOREIGN KEY ("item_id","restaurant_id") REFERENCES "public"."menu_items"("id","restaurant_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "menu_item_modifier_groups" ADD CONSTRAINT "mimg_group_same_restaurant_fk" FOREIGN KEY ("group_id","restaurant_id") REFERENCES "public"."modifier_groups"("id","restaurant_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "menu_items" ADD CONSTRAINT "menu_items_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "menu_items" ADD CONSTRAINT "menu_items_category_same_restaurant_fk" FOREIGN KEY ("category_id","restaurant_id") REFERENCES "public"."menu_categories"("id","restaurant_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "modifier_groups" ADD CONSTRAINT "modifier_groups_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "modifier_options" ADD CONSTRAINT "modifier_options_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "modifier_options" ADD CONSTRAINT "modifier_options_group_same_restaurant_fk" FOREIGN KEY ("group_id","restaurant_id") REFERENCES "public"."modifier_groups"("id","restaurant_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "item_variants_item_idx" ON "item_variants" USING btree ("item_id","sort");--> statement-breakpoint
CREATE UNIQUE INDEX "item_variants_one_default_uq" ON "item_variants" USING btree ("item_id") WHERE "item_variants"."is_default";--> statement-breakpoint
CREATE INDEX "menu_categories_restaurant_idx" ON "menu_categories" USING btree ("restaurant_id","sort");--> statement-breakpoint
CREATE INDEX "menu_imports_restaurant_idx" ON "menu_imports" USING btree ("restaurant_id","created_at");--> statement-breakpoint
CREATE INDEX "mimg_group_idx" ON "menu_item_modifier_groups" USING btree ("group_id");--> statement-breakpoint
CREATE INDEX "menu_items_restaurant_category_idx" ON "menu_items" USING btree ("restaurant_id","category_id","sort");--> statement-breakpoint
CREATE UNIQUE INDEX "menu_items_sku_uq" ON "menu_items" USING btree ("restaurant_id","sku") WHERE "menu_items"."sku" is not null and "menu_items"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "menu_items_sold_out_idx" ON "menu_items" USING btree ("sold_out_until") WHERE "menu_items"."sold_out_until" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "modifier_groups_code_uq" ON "modifier_groups" USING btree ("restaurant_id","code") WHERE "modifier_groups"."code" is not null;--> statement-breakpoint
CREATE INDEX "modifier_options_group_idx" ON "modifier_options" USING btree ("group_id","sort");--> statement-breakpoint
-- The 14 EU allergens (Regulation (EU) 1169/2011, Annex II). Danish names follow
-- Fødevarestyrelsen's terms; review before launch (F08 production checklist).
INSERT INTO "allergens" ("code", "name_da", "name_en", "sort") VALUES
  ('gluten', 'Glutenholdige kornprodukter', 'Cereals containing gluten', 10),
  ('crustaceans', 'Krebsdyr', 'Crustaceans', 20),
  ('eggs', 'Æg', 'Eggs', 30),
  ('fish', 'Fisk', 'Fish', 40),
  ('peanuts', 'Jordnødder', 'Peanuts', 50),
  ('soybeans', 'Soja', 'Soybeans', 60),
  ('milk', 'Mælk (herunder laktose)', 'Milk (including lactose)', 70),
  ('nuts', 'Nødder', 'Tree nuts', 80),
  ('celery', 'Selleri', 'Celery', 90),
  ('mustard', 'Sennep', 'Mustard', 100),
  ('sesame', 'Sesamfrø', 'Sesame seeds', 110),
  ('sulphites', 'Svovldioxid og sulfitter', 'Sulphur dioxide and sulphites', 120),
  ('lupin', 'Lupin', 'Lupin', 130),
  ('molluscs', 'Bløddyr', 'Molluscs', 140)
ON CONFLICT ("code") DO NOTHING;
