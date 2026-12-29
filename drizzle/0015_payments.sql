CREATE TABLE "refunds" (
	"id" uuid PRIMARY KEY NOT NULL,
	"payment_id" uuid NOT NULL,
	"restaurant_order_id" uuid NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"amount_ore" integer NOT NULL,
	"reason" text NOT NULL,
	"handled" text DEFAULT 'offline' NOT NULL,
	"recorded_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "refunds_amount" CHECK ("refunds"."amount_ore" > 0)
);
--> statement-breakpoint
ALTER TABLE "payment_transactions" ALTER COLUMN "payment_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "needs_review" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "amount_refunded_ore" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "driver_shifts" ADD COLUMN "started_by" text DEFAULT 'driver' NOT NULL;--> statement-breakpoint
ALTER TABLE "driver_shifts" ADD COLUMN "expected_cash_ore" integer;--> statement-breakpoint
ALTER TABLE "driver_shifts" ADD COLUMN "handed_in_cash_ore" integer;--> statement-breakpoint
ALTER TABLE "driver_shifts" ADD COLUMN "difference_ore" integer;--> statement-breakpoint
ALTER TABLE "driver_shifts" ADD COLUMN "reconciliation_note" text;--> statement-breakpoint
ALTER TABLE "driver_shifts" ADD COLUMN "reconciled_by" uuid;--> statement-breakpoint
ALTER TABLE "driver_shifts" ADD COLUMN "reconciled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "driver_shifts" ADD COLUMN "needs_review" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "payment_transactions" ADD COLUMN "reason" text;--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_payment_id_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_restaurant_order_id_restaurant_orders_id_fk" FOREIGN KEY ("restaurant_order_id") REFERENCES "public"."restaurant_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_recorded_by_users_id_fk" FOREIGN KEY ("recorded_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "refunds_payment_idx" ON "refunds" USING btree ("payment_id");--> statement-breakpoint
ALTER TABLE "driver_shifts" ADD CONSTRAINT "driver_shifts_reconciled_by_users_id_fk" FOREIGN KEY ("reconciled_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_refunds" CHECK ("payments"."amount_refunded_ore" >= 0 and "payments"."amount_refunded_ore" <= "payments"."amount_paid_ore");--> statement-breakpoint
ALTER TABLE "driver_shifts" ADD CONSTRAINT "driver_shifts_reconciled_after_end" CHECK ("driver_shifts"."reconciled_at" is null or "driver_shifts"."ended_at" is not null);--> statement-breakpoint
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_payment_or_adjustment" CHECK ("payment_transactions"."payment_id" is not null or "payment_transactions"."type" = 'adjustment');