CREATE TABLE "handed_page" (
	"user_id" text NOT NULL,
	"slug" text NOT NULL,
	"event_type_id" text NOT NULL,
	CONSTRAINT "handed_page_user_id_slug_pk" PRIMARY KEY("user_id","slug")
);
--> statement-breakpoint
CREATE TABLE "invitation" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"email" text NOT NULL,
	"role" text NOT NULL,
	"invited_by" text,
	"expires_at" timestamp NOT NULL,
	"sent_at" timestamp,
	"accepted_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "invitation_role_check" CHECK ("invitation"."role" in ('admin', 'member')),
	CONSTRAINT "invitation_email_lowercase_check" CHECK ("invitation"."email" = lower("invitation"."email"))
);
--> statement-breakpoint
CREATE TABLE "workspace" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"logo" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "workspace_id" text;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "role" text DEFAULT 'member' NOT NULL;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "deactivated_at" timestamp;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "email_unconfirmed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "team_emails" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "handed_page" ADD CONSTRAINT "handed_page_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "handed_page" ADD CONSTRAINT "handed_page_event_type_id_event_type_id_fk" FOREIGN KEY ("event_type_id") REFERENCES "public"."event_type"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitation" ADD CONSTRAINT "invitation_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitation" ADD CONSTRAINT "invitation_invited_by_user_id_fk" FOREIGN KEY ("invited_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "invitation_open_email_unique" ON "invitation" USING btree ("workspace_id","email") WHERE "invitation"."accepted_at" is null;--> statement-breakpoint
ALTER TABLE "user" ADD CONSTRAINT "user_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "user_workspaceId_idx" ON "user" USING btree ("workspace_id");--> statement-breakpoint
ALTER TABLE "user" ADD CONSTRAINT "user_role_check" CHECK ("user"."role" in ('admin', 'member'));--> statement-breakpoint
-- Every account keeps to itself: it gets a workspace of its own, with the name and the logo it had, and runs it.
-- The workspace takes the account's id, because the stored logo is filed under it. The sample host is nobody's account:
-- while only that one exists, the app still waits for its first person.
INSERT INTO "workspace" ("id", "name", "logo", "created_at") SELECT "id", "workspace_name", "workspace_logo", "created_at" FROM "user" WHERE "id" <> 'template-calendly-maya';--> statement-breakpoint
UPDATE "user" SET "workspace_id" = "id", "role" = 'admin' WHERE "id" <> 'template-calendly-maya';
