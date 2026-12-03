INSERT INTO "verification" ("id", "identifier", "value", "expires_at")
SELECT 'public-username:' || "username", 'public-username', "id", 'infinity'::timestamp
FROM "user"
WHERE "username" IS NOT NULL
ON CONFLICT ("id") DO NOTHING;
