CREATE TABLE "native_devices" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"family_id" uuid NOT NULL,
	"token" text NOT NULL,
	"locale" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "native_devices_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "native_tickets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"device_id" uuid NOT NULL,
	"notification_id" uuid NOT NULL,
	"receipt" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "native_devices" ADD CONSTRAINT "native_devices_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "native_tickets" ADD CONSTRAINT "native_tickets_device_id_native_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."native_devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "native_devices_user_idx" ON "native_devices" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "native_devices_session_uq" ON "native_devices" USING btree ("family_id");--> statement-breakpoint
CREATE INDEX "native_tickets_time_idx" ON "native_tickets" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "native_ticket_once" ON "native_tickets" USING btree ("device_id","notification_id");