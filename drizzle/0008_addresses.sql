CREATE TABLE "customer_addresses" (
	"id" uuid PRIMARY KEY NOT NULL,
	"customer_id" uuid NOT NULL,
	"label" text,
	"dar_id" text NOT NULL,
	"street" text NOT NULL,
	"house_no" text NOT NULL,
	"floor" text,
	"door" text,
	"postcode" text NOT NULL,
	"city" text NOT NULL,
	"location" geography(Point,4326) NOT NULL,
	"instructions" text,
	"is_default" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_addresses_instructions_len" CHECK (char_length("customer_addresses"."instructions") <= 300),
	CONSTRAINT "customer_addresses_label_len" CHECK (char_length("customer_addresses"."label") <= 40)
);
--> statement-breakpoint
CREATE TABLE "postcodes" (
	"code" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"municipality_code" text,
	"active" boolean DEFAULT true NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "postcodes_code_format" CHECK ("postcodes"."code" ~ '^[0-9]{4}$')
);
--> statement-breakpoint
ALTER TABLE "customer_addresses" ADD CONSTRAINT "customer_addresses_customer_id_customers_user_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_addresses" ADD CONSTRAINT "customer_addresses_postcode_postcodes_code_fk" FOREIGN KEY ("postcode") REFERENCES "public"."postcodes"("code") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "customer_addresses_customer_idx" ON "customer_addresses" USING btree ("customer_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "customer_addresses_one_default" ON "customer_addresses" USING btree ("customer_id") WHERE "customer_addresses"."is_default";