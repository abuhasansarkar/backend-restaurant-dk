CREATE TABLE "cuisines" (
	"code" text PRIMARY KEY NOT NULL,
	"name_da" text NOT NULL,
	"name_en" text NOT NULL,
	"sort" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "opening_hours" (
	"id" uuid PRIMARY KEY NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"weekday" smallint NOT NULL,
	"service" text DEFAULT 'all' NOT NULL,
	"opens_at" time NOT NULL,
	"closes_at" time NOT NULL,
	CONSTRAINT "opening_hours_weekday" CHECK ("opening_hours"."weekday" between 1 and 7)
);
--> statement-breakpoint
CREATE TABLE "restaurant_cuisines" (
	"restaurant_id" uuid NOT NULL,
	"cuisine_code" text NOT NULL,
	CONSTRAINT "restaurant_cuisines_restaurant_id_cuisine_code_pk" PRIMARY KEY("restaurant_id","cuisine_code")
);
--> statement-breakpoint
CREATE TABLE "special_hours" (
	"id" uuid PRIMARY KEY NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"date" date NOT NULL,
	"service" text DEFAULT 'all' NOT NULL,
	"closed" boolean DEFAULT false NOT NULL,
	"opens_at" time,
	"closes_at" time,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "special_hours_shape" CHECK (("special_hours"."closed" and "special_hours"."opens_at" is null and "special_hours"."closes_at" is null) or (not "special_hours"."closed" and "special_hours"."opens_at" is not null and "special_hours"."closes_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "restaurants" ADD COLUMN "description_da" text;--> statement-breakpoint
ALTER TABLE "restaurants" ADD COLUMN "description_en" text;--> statement-breakpoint
ALTER TABLE "restaurants" ADD COLUMN "phone" text;--> statement-breakpoint
ALTER TABLE "restaurants" ADD COLUMN "address_street" text;--> statement-breakpoint
ALTER TABLE "restaurants" ADD COLUMN "address_postcode" text;--> statement-breakpoint
ALTER TABLE "restaurants" ADD COLUMN "address_city" text;--> statement-breakpoint
ALTER TABLE "restaurants" ADD COLUMN "location" geography(Point,4326);--> statement-breakpoint
ALTER TABLE "restaurants" ADD COLUMN "geocoded_location" geography(Point,4326);--> statement-breakpoint
ALTER TABLE "restaurants" ADD COLUMN "delivery_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "restaurants" ADD COLUMN "pickup_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "restaurants" ADD COLUMN "current_prep_minutes" integer DEFAULT 20 NOT NULL;--> statement-breakpoint
ALTER TABLE "restaurants" ADD COLUMN "last_order_minutes" integer DEFAULT 15 NOT NULL;--> statement-breakpoint
ALTER TABLE "restaurants" ADD COLUMN "paused_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "restaurants" ADD COLUMN "pause_reason" text;--> statement-breakpoint
ALTER TABLE "restaurants" ADD COLUMN "accept_scheduled_when_paused" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "opening_hours" ADD CONSTRAINT "opening_hours_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restaurant_cuisines" ADD CONSTRAINT "restaurant_cuisines_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restaurant_cuisines" ADD CONSTRAINT "restaurant_cuisines_cuisine_code_cuisines_code_fk" FOREIGN KEY ("cuisine_code") REFERENCES "public"."cuisines"("code") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "special_hours" ADD CONSTRAINT "special_hours_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "opening_hours_restaurant_idx" ON "opening_hours" USING btree ("restaurant_id");--> statement-breakpoint
CREATE INDEX "restaurant_cuisines_cuisine_idx" ON "restaurant_cuisines" USING btree ("cuisine_code");--> statement-breakpoint
CREATE INDEX "special_hours_restaurant_date_idx" ON "special_hours" USING btree ("restaurant_id","date");--> statement-breakpoint
CREATE INDEX "restaurants_location_gist" ON "restaurants" USING gist ("location");--> statement-breakpoint
CREATE INDEX "restaurants_paused_until_idx" ON "restaurants" USING btree ("paused_until") WHERE "restaurants"."paused_until" is not null;--> statement-breakpoint
ALTER TABLE "restaurants" ADD CONSTRAINT "restaurants_prep_minutes_range" CHECK ("restaurants"."current_prep_minutes" between 5 and 120);--> statement-breakpoint
ALTER TABLE "restaurants" ADD CONSTRAINT "restaurants_last_order_range" CHECK ("restaurants"."last_order_minutes" between 0 and 60);--> statement-breakpoint
-- Hand-written (F06): draft cuisine list (da/en). Approve before launch (F06 production checklist).
INSERT INTO "cuisines" ("code", "name_da", "name_en", "sort") VALUES
  ('pizza', 'Pizza', 'Pizza', 10),
  ('burger', 'Burger', 'Burgers', 20),
  ('sushi', 'Sushi', 'Sushi', 30),
  ('kebab', 'Kebab & shawarma', 'Kebab & shawarma', 40),
  ('danish', 'Dansk', 'Danish', 50),
  ('smorrebrod', 'Smørrebrød', 'Smørrebrød', 60),
  ('italian', 'Italiensk', 'Italian', 70),
  ('indian', 'Indisk', 'Indian', 80),
  ('thai', 'Thai', 'Thai', 90),
  ('chinese', 'Kinesisk', 'Chinese', 100),
  ('vietnamese', 'Vietnamesisk', 'Vietnamese', 110),
  ('japanese', 'Japansk', 'Japanese', 120),
  ('middle_eastern', 'Mellemøstlig', 'Middle Eastern', 130),
  ('mexican', 'Mexicansk', 'Mexican', 140),
  ('greek', 'Græsk', 'Greek', 150),
  ('turkish', 'Tyrkisk', 'Turkish', 160),
  ('vegetarian', 'Vegetarisk', 'Vegetarian', 170),
  ('vegan', 'Vegansk', 'Vegan', 180),
  ('salad', 'Salat & bowls', 'Salads & bowls', 190),
  ('chicken', 'Kylling', 'Chicken', 200),
  ('bakery', 'Bageri & café', 'Bakery & café', 210),
  ('dessert', 'Dessert & is', 'Desserts & ice cream', 220),
  ('breakfast', 'Morgenmad & brunch', 'Breakfast & brunch', 230),
  ('grill', 'Grill', 'Grill', 240)
ON CONFLICT ("code") DO NOTHING;
