ALTER TABLE "media" ALTER COLUMN "restaurant_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "banners" ALTER COLUMN "image_url" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "cuisines" ADD COLUMN "id" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "cuisines" ADD CONSTRAINT "cuisines_id_unique" UNIQUE("id");--> statement-breakpoint
ALTER TABLE "media" ADD CONSTRAINT "media_owner_matches_purpose" CHECK (("media"."restaurant_id" is null) = ("media"."purpose" in ('banner', 'cuisine', 'platform')));