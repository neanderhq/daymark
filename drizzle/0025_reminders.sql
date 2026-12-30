CREATE TABLE "meeting_reminder" (
	"booking_id" text NOT NULL,
	"minutes" integer NOT NULL,
	"schedule_name" text NOT NULL,
	"revision" integer NOT NULL,
	"installed_revision" integer,
	"claim_key" text,
	"claimed_at" timestamp,
	"status" text NOT NULL,
	"scheduled_for" timestamp NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "meeting_reminder_booking_id_minutes_pk" PRIMARY KEY("booking_id","minutes")
);
--> statement-breakpoint
ALTER TABLE "booking" ADD COLUMN "reminders" jsonb;--> statement-breakpoint
ALTER TABLE "booking" ADD COLUMN "reminders_off" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "event_type" ADD COLUMN "reminders" jsonb DEFAULT '[{"minutes":1440,"host":false},{"minutes":60,"host":false}]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "reminder_emails" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "meeting_reminder" ADD CONSTRAINT "meeting_reminder_booking_id_booking_id_fk" FOREIGN KEY ("booking_id") REFERENCES "public"."booking"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Meetings that are booked already keep their one reminder, five minutes before.
INSERT INTO "meeting_reminder" ("booking_id", "minutes", "schedule_name", "revision", "installed_revision", "claim_key", "claimed_at", "status", "scheduled_for", "updated_at")
SELECT "old"."booking_id", 5, "old"."schedule_name", "old"."revision", "old"."installed_revision", "old"."claim_key", "old"."claimed_at", "old"."status",
	coalesce("old"."scheduled_for", "booking"."start_utc" - interval '5 minutes'), "old"."updated_at"
FROM "booking_reminder" "old" JOIN "booking" ON "booking"."id" = "old"."booking_id";
