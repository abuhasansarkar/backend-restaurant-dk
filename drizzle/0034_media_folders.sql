ALTER TABLE "restaurants" ADD COLUMN "media_folder" text;--> statement-breakpoint
CREATE UNIQUE INDEX "restaurants_media_folder_uq" ON "restaurants" USING btree ("media_folder");