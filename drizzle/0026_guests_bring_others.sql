ALTER TABLE "booking" ADD COLUMN "brought_ever" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "booking" ADD COLUMN "brought_left" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "booking_attendee" ADD COLUMN "token" text;--> statement-breakpoint
ALTER TABLE "event_type" ADD COLUMN "brings_others" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "booking_attendee_token_unique" ON "booking_attendee" USING btree ("token");