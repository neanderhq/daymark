CREATE TABLE "hours_set" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"ranges" jsonb NOT NULL,
	"days" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "event_type" ADD COLUMN "hours_set_id" text;--> statement-breakpoint
ALTER TABLE "event_type" ADD COLUMN "limits" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "event_type" ADD COLUMN "questions" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "hours_set" ADD CONSTRAINT "hours_set_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "hours_set_userId_name_unique" ON "hours_set" USING btree ("user_id",lower("name"));--> statement-breakpoint
ALTER TABLE "event_type" ADD CONSTRAINT "event_type_hours_set_id_hours_set_id_fk" FOREIGN KEY ("hours_set_id") REFERENCES "public"."hours_set"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- Every event type starts with the list that all of them shared until now. Hours and limits stay as usual.
UPDATE "event_type" SET "questions" = "shared"."questions" FROM (
	SELECT "user_id", jsonb_agg(jsonb_build_object('id', "id", 'label', "label", 'questionType', "question_type", 'options', "options", 'required', "required") ORDER BY "position", "created_at", "id") AS "questions"
	FROM "booking_question" GROUP BY "user_id"
) AS "shared" WHERE "shared"."user_id" = "event_type"."user_id";
