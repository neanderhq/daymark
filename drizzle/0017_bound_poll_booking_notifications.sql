CREATE TABLE "booking_notification_reservation" (
	"id" text PRIMARY KEY NOT NULL,
	"host_id" text NOT NULL,
	"recipient" text NOT NULL,
	"expires_at" timestamp NOT NULL
);
--> statement-breakpoint
ALTER TABLE "booking" ADD COLUMN "limit_notifications" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "booking_notification_host_idx" ON "booking_notification_reservation" USING btree ("host_id","expires_at");--> statement-breakpoint
CREATE INDEX "booking_notification_recipient_idx" ON "booking_notification_reservation" USING btree ("recipient","expires_at");--> statement-breakpoint
CREATE INDEX "booking_notification_expiry_idx" ON "booking_notification_reservation" USING btree ("expires_at");
--> statement-breakpoint
ALTER TABLE "booking_reminder" ADD COLUMN "installed_revision" integer,
  ADD COLUMN "claim_key" text, ADD COLUMN "claimed_at" timestamp;
--> statement-breakpoint
UPDATE "booking_reminder" SET "installed_revision" = "revision"
WHERE "status" IN ('scheduled', 'failed');
--> statement-breakpoint
-- Retain the booking's classification even if its host or poll changes later.
UPDATE "booking" AS b
SET "limit_notifications" = true
WHERE b."poll_id" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "poll_vote" AS v
    WHERE v."poll_id" = b."poll_id" AND v."email" = lower(b."invitee_email")
  )
  AND NOT EXISTS (
    SELECT 1 FROM "user" AS u
    WHERE u."id" = b."host_id" AND u."email_verified" AND lower(u."email") = lower(b."invitee_email")
  );
--> statement-breakpoint
-- Carry recent attempts and outstanding reminders into the new allowance.
INSERT INTO "booking_notification_reservation" ("id", "host_id", "recipient", "expires_at")
SELECT 'legacy-email:' || e."id", b."host_id", lower(e."recipient"), e."first_attempt_at" + interval '24 hours'
FROM "booking_email" AS e JOIN "booking" AS b ON b."id" = e."booking_id"
WHERE b."limit_notifications"
  AND e."first_attempt_at" > (clock_timestamp() AT TIME ZONE 'UTC') - interval '24 hours';
--> statement-breakpoint
INSERT INTO "booking_notification_reservation" ("id", "host_id", "recipient", "expires_at")
SELECT coalesce('reminder:' || e."id", 'legacy-reminder:' || b."id"), b."host_id",
       lower(b."invitee_email"), r."scheduled_for" + interval '24 hours'
FROM "booking_reminder" AS r JOIN "booking" AS b ON b."id" = r."booking_id"
LEFT JOIN "booking_email" AS e ON e."booking_id" = b."id" AND e."revision" = r."revision"
WHERE b."limit_notifications" AND r."status" IN ('scheduled', 'failed')
  AND r."scheduled_for" > (clock_timestamp() AT TIME ZONE 'UTC') - interval '24 hours';
