CREATE TABLE "booking_share" (
	"owner_id" text NOT NULL,
	"viewer_id" text NOT NULL,
	"level" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "booking_share_owner_id_viewer_id_pk" PRIMARY KEY("owner_id","viewer_id"),
	CONSTRAINT "booking_share_level_check" CHECK ("booking_share"."level" in ('read', 'manage')),
	CONSTRAINT "booking_share_others_check" CHECK ("booking_share"."owner_id" <> "booking_share"."viewer_id")
);
--> statement-breakpoint
ALTER TABLE "event_type" ADD COLUMN "team" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "booking_share" ADD CONSTRAINT "booking_share_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_share" ADD CONSTRAINT "booking_share_viewer_id_user_id_fk" FOREIGN KEY ("viewer_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "booking_share_viewerId_idx" ON "booking_share" USING btree ("viewer_id");