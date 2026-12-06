CREATE TABLE "membership_restaurant_roles" (
	"membership_id" uuid NOT NULL,
	"merchant_id" uuid NOT NULL,
	"restaurant_id" uuid NOT NULL,
	"role" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "membership_restaurant_roles_membership_id_restaurant_id_role_pk" PRIMARY KEY("membership_id","restaurant_id","role")
);
--> statement-breakpoint
CREATE TABLE "merchant_memberships" (
	"id" uuid PRIMARY KEY NOT NULL,
	"merchant_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"is_owner" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "merchant_memberships_merchant_user_uq" UNIQUE("merchant_id","user_id"),
	CONSTRAINT "merchant_memberships_id_merchant_uq" UNIQUE("id","merchant_id")
);
--> statement-breakpoint
CREATE TABLE "merchants" (
	"id" uuid PRIMARY KEY NOT NULL,
	"legal_name" text NOT NULL,
	"cvr" text NOT NULL,
	"status" text DEFAULT 'applied' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "merchants_cvr_format" CHECK ("merchants"."cvr" ~ '^[0-9]{8}$')
);
--> statement-breakpoint
CREATE TABLE "restaurants" (
	"id" uuid PRIMARY KEY NOT NULL,
	"merchant_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "restaurants_id_merchant_uq" UNIQUE("id","merchant_id")
);
--> statement-breakpoint
ALTER TABLE "membership_restaurant_roles" ADD CONSTRAINT "mrr_membership_same_merchant_fk" FOREIGN KEY ("membership_id","merchant_id") REFERENCES "public"."merchant_memberships"("id","merchant_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "membership_restaurant_roles" ADD CONSTRAINT "mrr_restaurant_same_merchant_fk" FOREIGN KEY ("restaurant_id","merchant_id") REFERENCES "public"."restaurants"("id","merchant_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant_memberships" ADD CONSTRAINT "merchant_memberships_merchant_id_merchants_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."merchants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merchant_memberships" ADD CONSTRAINT "merchant_memberships_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restaurants" ADD CONSTRAINT "restaurants_merchant_id_merchants_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."merchants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mrr_restaurant_idx" ON "membership_restaurant_roles" USING btree ("restaurant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "merchant_memberships_one_active_per_user_uq" ON "merchant_memberships" USING btree ("user_id") WHERE "merchant_memberships"."status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "merchants_cvr_uq" ON "merchants" USING btree ("cvr");--> statement-breakpoint
CREATE UNIQUE INDEX "restaurants_slug_uq" ON "restaurants" USING btree ("slug");--> statement-breakpoint
CREATE INDEX "restaurants_merchant_idx" ON "restaurants" USING btree ("merchant_id");