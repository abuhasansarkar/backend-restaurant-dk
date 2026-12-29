CREATE TABLE "delivery_assignments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"restaurant_order_id" uuid NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"driver_user_id" uuid NOT NULL,
	"shift_id" uuid,
	"status" text DEFAULT 'assigned' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"assigned_by" uuid,
	"assigned_at" timestamp with time zone NOT NULL,
	"accepted_at" timestamp with time zone,
	"picked_up_at" timestamp with time zone,
	"out_for_delivery_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"failed_at" timestamp with time zone,
	"fail_reason" text,
	"fail_note" text,
	"unassigned_at" timestamp with time zone,
	"unassign_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "delivery_status_history" (
	"id" uuid PRIMARY KEY NOT NULL,
	"assignment_id" uuid NOT NULL,
	"from_status" text,
	"to_status" text NOT NULL,
	"actor_user_id" uuid,
	"actor_role" text NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "driver_shifts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"driver_user_id" uuid NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"ended_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payment_transactions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"payment_id" uuid NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"type" text NOT NULL,
	"amount_ore" integer NOT NULL,
	"terminal_ref" text,
	"shift_id" uuid,
	"assignment_id" uuid,
	"recorded_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_transactions_amount" CHECK ("payment_transactions"."amount_ore" between -10000000 and 10000000)
);
--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "collection_method" text;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "collection_difference_ore" integer;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "paid_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "delivery_assignments" ADD CONSTRAINT "delivery_assignments_restaurant_order_id_restaurant_orders_id_fk" FOREIGN KEY ("restaurant_order_id") REFERENCES "public"."restaurant_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_assignments" ADD CONSTRAINT "delivery_assignments_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_assignments" ADD CONSTRAINT "delivery_assignments_driver_user_id_users_id_fk" FOREIGN KEY ("driver_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_assignments" ADD CONSTRAINT "delivery_assignments_shift_id_driver_shifts_id_fk" FOREIGN KEY ("shift_id") REFERENCES "public"."driver_shifts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_assignments" ADD CONSTRAINT "delivery_assignments_assigned_by_users_id_fk" FOREIGN KEY ("assigned_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_status_history" ADD CONSTRAINT "delivery_status_history_assignment_id_delivery_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."delivery_assignments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_shifts" ADD CONSTRAINT "driver_shifts_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_shifts" ADD CONSTRAINT "driver_shifts_driver_user_id_users_id_fk" FOREIGN KEY ("driver_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_payment_id_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_shift_id_driver_shifts_id_fk" FOREIGN KEY ("shift_id") REFERENCES "public"."driver_shifts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_assignment_id_delivery_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."delivery_assignments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_recorded_by_users_id_fk" FOREIGN KEY ("recorded_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "delivery_assignments_one_active_uq" ON "delivery_assignments" USING btree ("restaurant_order_id") WHERE "delivery_assignments"."status" in ('assigned', 'accepted', 'picked_up', 'out_for_delivery');--> statement-breakpoint
CREATE INDEX "delivery_assignments_driver_idx" ON "delivery_assignments" USING btree ("driver_user_id","status","assigned_at");--> statement-breakpoint
CREATE INDEX "delivery_assignments_order_idx" ON "delivery_assignments" USING btree ("restaurant_order_id");--> statement-breakpoint
CREATE INDEX "delivery_status_history_assignment_idx" ON "delivery_status_history" USING btree ("assignment_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "driver_shifts_one_open_uq" ON "driver_shifts" USING btree ("driver_user_id","restaurant_id") WHERE "driver_shifts"."ended_at" is null;--> statement-breakpoint
CREATE INDEX "driver_shifts_restaurant_idx" ON "driver_shifts" USING btree ("restaurant_id","started_at");--> statement-breakpoint
CREATE INDEX "payment_transactions_payment_idx" ON "payment_transactions" USING btree ("payment_id");--> statement-breakpoint
CREATE INDEX "payment_transactions_shift_idx" ON "payment_transactions" USING btree ("shift_id");--> statement-breakpoint
-- Hand-added: merchant lists now tell finished orders by closed_at (F16); set it where missing.
UPDATE "restaurant_orders" SET "closed_at" = "updated_at"
  WHERE "closed_at" IS NULL
    AND "status" IN ('completed', 'rejected', 'cancelled_by_customer', 'cancelled_by_restaurant',
                     'cancelled_by_admin', 'expired', 'delivery_failed');
