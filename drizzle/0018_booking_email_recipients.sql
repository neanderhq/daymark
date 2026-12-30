DROP INDEX IF EXISTS "booking_email_revision_idx";--> statement-breakpoint
ALTER TABLE "booking_attendee" ADD COLUMN IF NOT EXISTS "timezone" text;--> statement-breakpoint
ALTER TABLE "booking_email" ADD COLUMN IF NOT EXISTS "audience" text DEFAULT 'guest' NOT NULL;--> statement-breakpoint
ALTER TABLE "booking_email" ADD COLUMN IF NOT EXISTS "calendar_file" text;--> statement-breakpoint
ALTER TABLE "poll_vote" ADD COLUMN IF NOT EXISTS "timezone" text;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "booking_emails" boolean DEFAULT true NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "booking_email_recipient_idx" ON "booking_email" USING btree ("booking_id","revision","recipient");