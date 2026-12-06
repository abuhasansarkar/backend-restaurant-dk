CREATE TABLE "delivery_zones" (
	"id" uuid PRIMARY KEY NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"radius_m" integer,
	"area" geography(MultiPolygon,4326) NOT NULL,
	"delivery_fee_ore" integer NOT NULL,
	"min_order_ore" integer DEFAULT 0 NOT NULL,
	"extra_minutes" integer DEFAULT 0 NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"needs_review" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "delivery_zones_radius" CHECK (("delivery_zones"."kind" = 'radius') = ("delivery_zones"."radius_m" IS NOT NULL) AND ("delivery_zones"."radius_m" IS NULL OR "delivery_zones"."radius_m" BETWEEN 300 AND 15000)),
	CONSTRAINT "delivery_zones_fee" CHECK ("delivery_zones"."delivery_fee_ore" BETWEEN 0 AND 20000),
	CONSTRAINT "delivery_zones_min_order" CHECK ("delivery_zones"."min_order_ore" BETWEEN 0 AND 100000),
	CONSTRAINT "delivery_zones_extra_minutes" CHECK ("delivery_zones"."extra_minutes" BETWEEN 0 AND 90),
	CONSTRAINT "delivery_zones_priority" CHECK ("delivery_zones"."priority" BETWEEN 0 AND 100)
);
--> statement-breakpoint
ALTER TABLE "delivery_zones" ADD CONSTRAINT "delivery_zones_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "delivery_zones_restaurant_idx" ON "delivery_zones" USING btree ("restaurant_id","priority");--> statement-breakpoint
CREATE INDEX "delivery_zones_area_gist" ON "delivery_zones" USING gist ("area");