import { Client } from "pg";

let ready = false;
let checking = false;
let retryAfter = 0;

async function checkStartup() {
  const database = new Client({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 2000,
    statement_timeout: 2000,
    query_timeout: 2500,
  });
  try {
    await database.connect();
    // Confirm the booking schema and the migrated email snapshot column are readable.
    await database.query(`
      SELECT booking.id, booking_email.html_message
      FROM booking LEFT JOIN booking_email ON booking_email.booking_id = booking.id
      LIMIT 0
    `);
    // Signing in needs the workspaces, so wait for them too.
    await database.query('SELECT "user".id, workspace.id FROM "user" LEFT JOIN workspace ON workspace.id = "user".workspace_id LIMIT 0');
  } finally {
    await database.end();
  }
}

export function GET() {
  // Share one startup check across probes and keep its first successful result.
  if (!ready && !checking && process.env.DATABASE_URL && Date.now() >= retryAfter) {
    checking = true;
    void checkStartup()
      .then(
        () => { ready = true; },
        () => { retryAfter = Date.now() + 1000; },
      )
      .finally(() => { checking = false; });
  }

  return new Response(null, {
    status: ready ? 200 : 503,
    headers: { "Cache-Control": "no-store" },
  });
}
