ALTER TABLE "restaurant_orders" ADD COLUMN "released_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "restaurant_orders" ADD COLUMN "escalated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "restaurant_orders" ADD COLUMN "estimated_ready_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "restaurant_orders" ADD COLUMN "estimated_delivery_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "restaurant_orders" ADD COLUMN "cancel_note" text;--> statement-breakpoint
ALTER TABLE "restaurant_orders" ADD COLUMN "closed_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "restaurant_orders_placed_released_idx" ON "restaurant_orders" USING btree ("released_at") WHERE "restaurant_orders"."status" = 'placed';--> statement-breakpoint
CREATE INDEX "restaurant_orders_unreleased_idx" ON "restaurant_orders" USING btree ("scheduled_for") WHERE "restaurant_orders"."released_at" is null;--> statement-breakpoint
-- Orders placed before F14: ASAP orders were active from the start.
UPDATE "restaurant_orders" SET "released_at" = "created_at" WHERE "scheduled_for" IS NULL AND "released_at" IS NULL;
