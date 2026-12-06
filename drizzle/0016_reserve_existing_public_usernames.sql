LOCK TABLE "user" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
CREATE FUNCTION "reserve_daymark_public_username"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."username" IS NULL THEN
    RETURN NEW;
  END IF;

  INSERT INTO public."verification" ("id", "identifier", "value", "expires_at")
  VALUES ('public-username:' || NEW."username", 'public-username', NEW."id", 'infinity'::timestamp)
  ON CONFLICT ("id") DO NOTHING;

  IF NOT EXISTS (
    SELECT 1 FROM public."verification"
    WHERE "id" = 'public-username:' || NEW."username" AND "identifier" = 'public-username' AND "value" = NEW."id"
  ) THEN
    RAISE unique_violation USING CONSTRAINT = 'user_username_unique', MESSAGE = 'That username is already reserved.';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "reserve_daymark_public_username"
BEFORE INSERT OR UPDATE OF "username" ON "user"
FOR EACH ROW EXECUTE FUNCTION "reserve_daymark_public_username"();
--> statement-breakpoint
-- The original demo link was published before a seeded workspace could be renamed.
INSERT INTO "verification" ("id", "identifier", "value", "expires_at")
VALUES ('public-username:maya-chen', 'public-username', 'template-calendly-maya', 'infinity'::timestamp)
ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint
INSERT INTO "verification" ("id", "identifier", "value", "expires_at")
SELECT 'public-username:' || "username", 'public-username', "id", 'infinity'::timestamp
FROM "user"
WHERE "username" IS NOT NULL
ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint
-- Backfill only when there is explicit evidence of local initialization.
-- Neander tracks completion of managed template seeding separately from the app schema.
INSERT INTO "verification" ("id", "identifier", "value", "expires_at")
SELECT 'daymark-seed:workspace', 'daymark-seed', "id", 'infinity'::timestamp
FROM "user"
WHERE "id" = 'template-calendly-maya'
ON CONFLICT ("id") DO NOTHING;
