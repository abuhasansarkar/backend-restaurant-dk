CREATE TABLE "order_item_progress" (
	"order_item_id" uuid PRIMARY KEY NOT NULL,
	"restaurant_order_id" uuid NOT NULL,
	"done_at" timestamp with time zone NOT NULL,
	"done_by" uuid
);
--> statement-breakpoint
ALTER TABLE "restaurant_orders" ADD COLUMN "kitchen_ack_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "order_item_progress" ADD CONSTRAINT "order_item_progress_order_item_id_order_items_id_fk" FOREIGN KEY ("order_item_id") REFERENCES "public"."order_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_item_progress" ADD CONSTRAINT "order_item_progress_restaurant_order_id_restaurant_orders_id_fk" FOREIGN KEY ("restaurant_order_id") REFERENCES "public"."restaurant_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_item_progress" ADD CONSTRAINT "order_item_progress_done_by_users_id_fk" FOREIGN KEY ("done_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "order_item_progress_order_idx" ON "order_item_progress" USING btree ("restaurant_order_id");