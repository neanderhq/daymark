DROP INDEX "event_type_userId_slug_unique";--> statement-breakpoint
ALTER TABLE "booking" ADD COLUMN "location" text;--> statement-breakpoint
ALTER TABLE "booking" ADD COLUMN "place_changes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "event_type" ADD COLUMN "deleted_at" timestamp;--> statement-breakpoint
ALTER TABLE "poll" ADD COLUMN "location" text;--> statement-breakpoint
CREATE UNIQUE INDEX "event_type_userId_slug_unique" ON "event_type" USING btree ("user_id","slug") WHERE "event_type"."deleted_at" is null;