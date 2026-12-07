CREATE TABLE "merchant_statements" (
	"id" uuid PRIMARY KEY NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"merchant_id" uuid NOT NULL,
	"period" text NOT NULL,
	"figures" jsonb NOT NULL,
	"generated_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "merchant_statements" ADD CONSTRAINT "merchant_statements_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant_statements" ADD CONSTRAINT "merchant_statements_merchant_id_merchants_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."merchants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "merchant_statements_restaurant_period_uq" ON "merchant_statements" USING btree ("restaurant_id","period");--> statement-breakpoint
CREATE INDEX "merchant_statements_merchant_idx" ON "merchant_statements" USING btree ("merchant_id","period");--> statement-breakpoint
CREATE INDEX "restaurant_orders_restaurant_created_idx" ON "restaurant_orders" USING btree ("restaurant_id","created_at");--> statement-breakpoint
CREATE INDEX "refunds_restaurant_created_idx" ON "refunds" USING btree ("restaurant_id","created_at");