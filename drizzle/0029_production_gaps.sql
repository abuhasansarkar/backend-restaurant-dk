CREATE TABLE "admin_invites" (
	"id" uuid PRIMARY KEY NOT NULL,
	"email" "citext" NOT NULL,
	"role" text NOT NULL,
	"first_name" text,
	"last_name" text,
	"locale" text DEFAULT 'da' NOT NULL,
	"token_hash" text,
	"expires_at" timestamp with time zone NOT NULL,
	"totp_secret_enc" text,
	"last_sent_at" timestamp with time zone,
	"accepted_at" timestamp with time zone,
	"accepted_user_id" uuid,
	"revoked_at" timestamp with time zone,
	"invited_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "notification_prefs" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "method" text;--> statement-breakpoint
ALTER TABLE "complaints" ADD COLUMN "source" text DEFAULT 'support' NOT NULL;--> statement-breakpoint
ALTER TABLE "admin_invites" ADD CONSTRAINT "admin_invites_accepted_user_id_users_id_fk" FOREIGN KEY ("accepted_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "admin_invites" ADD CONSTRAINT "admin_invites_invited_by_users_id_fk" FOREIGN KEY ("invited_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "admin_invites_token_uq" ON "admin_invites" USING btree ("token_hash") WHERE "admin_invites"."token_hash" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "admin_invites_pending_email_uq" ON "admin_invites" USING btree ("email") WHERE "admin_invites"."accepted_at" is null and "admin_invites"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX "terminal_transactions_device_idx" ON "terminal_transactions" USING btree ("pos_device_id","occurred_at" DESC NULLS LAST);