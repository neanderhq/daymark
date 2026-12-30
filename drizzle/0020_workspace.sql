ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "workspace_name" text DEFAULT 'My workspace' NOT NULL;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "workspace_logo" text;