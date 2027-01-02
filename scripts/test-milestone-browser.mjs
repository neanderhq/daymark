import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, request, expect as playwrightExpect } from '@playwright/test';
import { SESv2Client } from '@aws-sdk/client-sesv2';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Client } from 'pg';
import { handler } from '../lambda/booking-reminder.mjs';
import { DEMO_HOST_ID, seed } from '../.neander/seed.mjs';
import { controlledProviders } from './test-milestone-providers.mjs';
import { startAuthEmulator, nativeLogin } from './test-native-auth.mjs';
import { bookWithProof, deliveredVerificationCode, requestBookingProof } from './booking-verification-fixture.mjs';
import { firstUseJourney } from './test-first-use-browser.mjs';
import { peopleJourney } from './test-people.mjs';

// A busy machine may need longer than the default five seconds.
const expect = playwrightExpect.configure({ timeout: 20_000 });

const exec = promisify(execFile);
const origin = new URL(process.env.DAYMARK_APP_URL);
const image = process.env.NEANDER_TEMPLATE_IMAGE;
const databaseUrl = process.env.NEANDER_TEMPLATE_TEST_DATABASE_URL;
assert.ok(image);
assert.ok(databaseUrl);
assert.equal(process.env.DATABASE_URL, databaseUrl);
assert.equal(origin.protocol, 'http:');
assert.ok(['127.0.0.1', 'localhost'].includes(origin.hostname));
const suffix = randomUUID().slice(0, 8);
const name = `daymark-milestone-${suffix}`;
const directory = await mkdtemp(join(tmpdir(), 'daymark-milestone-'));
const evidence = resolve(process.env.DAYMARK_MILESTONE_EVIDENCE || '.cache/milestone');
await mkdir(evidence, { recursive: true });
const db = new Client({ connectionString: databaseUrl });
await db.connect();
const provider = await controlledProviders();
const checks = [];
const measurements = [];
const hosts = [];
const pageErrors = [];
const username = `milestone-${suffix}`;
const day = new Date();
day.setUTCDate(day.getUTCDate() + 14 + (8 - day.getUTCDay()) % 7);
const at = (dayOffset, hour = 9, minute = 0) => {
  const value = new Date(day);
  value.setUTCDate(value.getUTCDate() + dayOffset);
  value.setUTCHours(hour, minute, 0, 0);
  return value.toISOString();
};
const date = at(0).slice(0, 10);
const end = (start, minutes) => new Date(Date.parse(start) + minutes * 60_000).toISOString();
const busy = (start, minutes = 60) => ({ start, end: end(start, minutes), summary: 'Private provider fixture' });
const email = (label) => `${label}-${suffix}@example.invalid`;
// Asking for an email code is a choice for each event type. The default one asks, the long one books at once.
const defaultEvent = { name: 'Project discussion', slug: 'project-discussion', durationMinutes: 30, location: 'Video call', active: true, requireEmailCode: true };
const shortEvent = { name: 'Project introduction', slug: 'project-intro', durationMinutes: 15, location: 'Studio 1', active: true, requireEmailCode: true };
const longEvent = { name: 'Project consultation', slug: 'project-consult', durationMinutes: 45, location: 'Studio 2', active: true };
const input = (slug, startUtc, label) => ({ username, eventSlug: slug, startUtc, timezone: 'UTC', name: 'Morgan Ellis', email: email(label), answers: [] });
const originHeader = { origin: origin.origin };

let browser, owner, other, visitor, authFixture;
let running = false;

async function data(response, status = 200) {
  assert.equal(response.status(), status, await response.text());
  return response.json();
}

async function check(id, fn) {
  await fn();
  checks.push({ id, outcome: 'passed' });
  console.log(`PASS ${id}`);
}

async function ready() {
  for (let index = 0; index < 120; index++) {
    try { if ((await fetch(new URL('/api/health', origin))).ok) return; } catch {}
    await delay(500);
  }
  throw new Error('Milestone app did not become ready.');
}

async function restart() {
  await exec('docker', ['restart', name], { timeout: 60_000 });
  await ready();
}

async function stopApp() {
  if (!running) return;
  await exec('docker', ['rm', '--force', name]);
  running = false;
}

async function ownerSession(label) {
  const context = await request.newContext({ baseURL: origin.origin, extraHTTPHeaders: originHeader });
  const { user } = await nativeLogin(context, origin.origin, {name:'Taylor Morgan',email:email(label),password:'Fictional-'+randomUUID(),timezone:'UTC'}, true);
  hosts.push(user.id);
  await context.get('/dashboard');
  return { context, id: user.id };
}

async function capture(page, path) {
  await page.screenshot({ path: join(evidence, `${path}.png`), fullPage: true, animations: 'disabled' });
}

async function fit(page, state) {
  const size = await page.evaluate(() => ({ viewport: innerWidth, content: document.documentElement.scrollWidth }));
  assert.equal(size.viewport, 375);
  assert.ok(size.content <= 375, `${state}: ${JSON.stringify(size)}`);
  measurements.push({ state, ...size });
}

async function tabTo(page, item) {
  await expect(item).toBeVisible();
  for (let index = 0; index < 64; index++) {
    if (await item.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  throw new Error(`Keyboard could not reach ${await item.getAttribute('id') ?? await item.textContent()}`);
}

async function dates(page, day = date) {
  try {
    await expect(page.locator('[data-calendar-nav] h3')).toBeVisible({ timeout: 30_000 });
  } catch (error) {
    throw new Error(`Booking calendar unavailable at ${page.url()}: ${await page.locator('body').innerText()}`, { cause: error });
  }
  const expected = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${day}T12:00:00Z`));
  for (let index = 0; index < 3 && await page.locator('[data-calendar-nav] h3').innerText() !== expected; index++) {
    const next = page.getByRole('button', { name: 'Next month', exact: true });
    await tabTo(page, next);
    await page.keyboard.press('Enter');
  }
  return page.locator(`[data-calendar-date="${day}"]`);
}

async function historicalMigration(startApp) {
  const isolated = `daymark_history_${suffix}`;
  const schemaDir = join(directory, 'historical-drizzle');
  await mkdir(join(schemaDir, 'meta'), { recursive: true });
  const journal = JSON.parse(await readFile('drizzle/meta/_journal.json', 'utf8'));
  journal.entries = journal.entries.filter(({ idx }) => idx <= 10);
  await writeFile(join(schemaDir, 'meta/_journal.json'), JSON.stringify(journal));
  for (const { tag } of journal.entries) await copyFile(`drizzle/${tag}.sql`, join(schemaDir, `${tag}.sql`));

  await db.query(`CREATE DATABASE "${isolated}"`);
  const url = new URL(databaseUrl);
  url.pathname = `/${isolated}`;
  const historical = new Client({ connectionString: url.href, options: '-c timezone=UTC' });
  const seedCommand = (await readFile('.neander/template.yaml', 'utf8'))
    .match(/^  command: \[(pnpm, run, db:seed, --initialize)\]$/m)?.[1].split(', ');
  assert.ok(seedCommand, 'Use the same initialization command as the Neander template');
  const seedFromManifest = () => exec(seedCommand[0], seedCommand.slice(1), {
    env: { ...process.env, DATABASE_URL: url.href }, timeout: 30_000,
  });
  try {
    await historical.connect();
    await migrate(drizzle(historical), { migrationsFolder: schemaDir });
    await historical.query(`INSERT INTO "user" (id,name,email,username,timezone) VALUES
      ('legacy-host','Legacy Host','legacy@example.invalid','legacy','UTC'),
      ('retired-host','Retired Host','retired@example.invalid','retired-legacy','UTC');
      INSERT INTO event_type (id,user_id,name,slug,duration_minutes) VALUES ('legacy-page','legacy-host','Legacy meeting','existing-link',30);
      INSERT INTO booking (id,host_id,event_type_id,invitee_name,invitee_email,invitee_timezone,start_utc,end_utc,confirmation_token)
      VALUES ('legacy-booking','legacy-host','legacy-page','Legacy guest','legacy-guest@example.invalid','UTC','2030-01-01 10:00','2030-01-01 10:30','legacy-token');`);
    await historical.query('INSERT INTO "user" (id,name,email,username,timezone) VALUES ($1,$2,$3,$4,$5)',
      [DEMO_HOST_ID, 'Renamed fixture', 'renamed@example.invalid', 'renamed-demo', 'UTC']);
    await historical.query('DELETE FROM "user" WHERE id=$1', [DEMO_HOST_ID]);
    await historical.query('INSERT INTO "user" (id,name,email,username) VALUES ($1,$2,$3,$4)',
      ['other-legacy-owner', 'Unrelated fixture', 'unrelated@example.invalid', 'maya-chen']);
    await historical.query(`
      INSERT INTO event_type (id,user_id,name,slug,duration_minutes) VALUES
        ('overlaps-demo-page','other-legacy-owner','Incumbent discovery','discovery-call',30)`);
    await historical.query(`INSERT INTO availability_range (id,user_id,weekday,start_minute,end_minute)
      VALUES ('incumbent-hours','other-legacy-owner',$1,540,720)`, [day.getUTCDay()]);
    await historical.query(`
      INSERT INTO booking (id,host_id,event_type_id,invitee_name,invitee_email,invitee_timezone,start_utc,end_utc,confirmation_token)
      VALUES ('overlap-booking','other-legacy-owner','overlaps-demo-page','Historic guest','historic@example.invalid','UTC',$1,$2,'overlap-reschedule')`,
    [at(0,10), end(at(0,10),30)]);
    await migrate(drizzle(historical), { migrationsFolder: 'drizzle' });
    await historical.query(`
      INSERT INTO event_type (id,user_id,name,slug,duration_minutes) VALUES
        ('incumbent-page','other-legacy-owner','Incumbent studio visit','studio-visit',30)`);
    await historical.query(`
      INSERT INTO booking (id,host_id,event_type_id,invitee_name,invitee_email,invitee_timezone,start_utc,end_utc,confirmation_token)
      VALUES ('incumbent-booking','other-legacy-owner','incumbent-page','Incumbent guest','incumbent@example.invalid','UTC',$1,$2,'incumbent-reschedule')`,
    [at(0), end(at(0),30)]);
    await historical.query(`
      INSERT INTO booking_link (id,host_id,token,kind,status,meeting_name,duration_minutes,proposed_starts)
      VALUES ('one-off-link','other-legacy-owner','one-off-fixture','one_off','used','One-off fixture',30,ARRAY[$1::timestamp]);
      `,[at(0,11)]);
    await historical.query(`
      INSERT INTO booking (id,host_id,booking_link_id,invitee_name,invitee_email,invitee_timezone,start_utc,end_utc,confirmation_token)
      VALUES ('one-off-booking','other-legacy-owner','one-off-link','One-off guest','one-off@example.invalid','UTC',$1,$2,'one-off-receipt')`,
      [at(0,11), end(at(0,11),30)]);
    const result = await historical.query(`SELECT u.username, e.slug, e.is_default, b.id, b.confirmation_token
      FROM "user" u JOIN event_type e ON e.user_id=u.id JOIN booking b ON b.event_type_id=e.id
      WHERE u.id='legacy-host'`);
    assert.deepEqual(result.rows, [{ username: 'legacy', slug: 'existing-link', is_default: true, id: 'legacy-booking', confirmation_token: 'legacy-token' }]);
    await historical.query('DELETE FROM "user" WHERE id = $1', ['retired-host']);
    await assert.rejects(historical.query('INSERT INTO "user" (id,name,email,username) VALUES ($1,$2,$3,$4)',
      ['fixture-owner', 'Fixture owner', 'fixture-owner@example.invalid', 'retired-legacy']), { code: '23505' });
    assert.deepEqual((await historical.query('SELECT value FROM verification WHERE id = $1',
      ['public-username:retired-legacy'])).rows, [{ value: 'retired-host' }]);
    const originalDemoLink = await historical.query(`SELECT v.value AS owner_id, u.id AS active_owner
      FROM verification v LEFT JOIN "user" u ON u.id=v.value AND u.username='maya-chen'
      WHERE v.id='public-username:maya-chen'`);
    assert.deepEqual(originalDemoLink.rows, [{ owner_id: 'other-legacy-owner', active_owner: 'other-legacy-owner' }]);
    assert.deepEqual((await historical.query('SELECT username FROM "user" WHERE id=$1', ['other-legacy-owner'])).rows,
      [{ username: 'maya-chen' }]);
    try {
      await startApp(url);
      const incumbent = await fetch(new URL('/maya-chen/studio-visit', origin));
      assert.equal(incumbent.status, 200);
      assert.match(await incumbent.text(), /Incumbent studio visit/);
      const reschedule = await fetch(new URL(`/api/public/availability?username=maya-chen&eventSlug=studio-visit&date=${date}&tz=UTC&rescheduleToken=incumbent-reschedule`, origin));
      assert.equal(reschedule.status, 200, await reschedule.text());
      const retired = await fetch(new URL(`/api/public/availability?username=maya-chen&eventSlug=discovery-call&date=${date}&tz=UTC`, origin));
      assert.equal(retired.status, 410);
      assert.match((await retired.json()).error, /has been retired/);
      const available = `/api/public/availability?username=maya-chen&eventSlug=discovery-call&date=${date}&tz=UTC`;
      const viaInvite = await fetch(new URL(available + '&rescheduleToken=overlap-reschedule', origin));
      assert.equal(viaInvite.status, 200, await viaInvite.clone().text());
      const inviteSlots = (await viaInvite.json()).slots;
      assert.ok(!inviteSlots.includes(at(0, 10)), 'Guest availability excludes the current start');
      assert.ok(inviteSlots.includes(at(0, 9, 30)), 'Guest availability includes the nearby start');
      assert.equal((await fetch(new URL(available + '&rescheduleToken=one-off-receipt', origin))).status, 404);

      const password = 'Fictional-' + randomUUID();
      const ownerContext = await request.newContext({ baseURL: origin.origin, extraHTTPHeaders: originHeader });
      const otherContext = await request.newContext({ baseURL: origin.origin, extraHTTPHeaders: originHeader });
      try {
        await authFixture.auth.createUser({ uid:'other-legacy-owner', email:'unrelated@example.invalid', password, emailVerified:true });
        await nativeLogin(ownerContext, origin.origin, { name:'Fixture incumbent', email:'unrelated@example.invalid', password });
        await nativeLogin(otherContext, origin.origin, { name:'Other fixture', email:email('wrong-historical-host'), password, databaseUrl: url.href }, true);
        const withBookingId = available + '&rescheduleBookingId=overlap-booking';
        const ownerSlots = (await data(await ownerContext.get(withBookingId))).slots;
        assert.ok(!ownerSlots.includes(at(0, 10)), 'Host availability excludes the current start');
        assert.ok(ownerSlots.includes(at(0, 9, 30)), 'Host availability includes the nearby start');
        assert.equal((await ownerContext.get(available + '&rescheduleBookingId=one-off-booking')).status(), 404);
        assert.equal((await otherContext.get(withBookingId)).status(), 404);
        assert.equal((await fetch(new URL(withBookingId, origin))).status, 404);
      } finally {
        await Promise.all([ownerContext.dispose(), otherContext.dispose()]);
      }
    } finally {
      await stopApp();
    }
    await historical.query('DELETE FROM "user" WHERE id=$1', ['other-legacy-owner']);
    await assert.rejects(historical.query('UPDATE "user" SET username=$1 WHERE id=$2',
      ['maya-chen', 'legacy-host']), { code: '23505' });
    assert.deepEqual(await seed({ databaseUrl: url.href }), { created: false });
    assert.match((await seedFromManifest()).stdout, /Scheduling workspace data preserved/);
    assert.equal((await historical.query('SELECT id FROM "user" WHERE id=$1', [DEMO_HOST_ID])).rowCount, 0);
    // A workspace fixture restored after migration can have a profile without its seed marker.
    await historical.query('INSERT INTO "user" (id,name,email,username) VALUES ($1,$2,$3,$4)',
      [DEMO_HOST_ID, 'Restored fixture', 'restored@example.invalid', 'restored-demo']);
    assert.deepEqual(await seed({ databaseUrl: url.href }), { created: false });
    assert.deepEqual((await historical.query('SELECT username FROM "user" WHERE id=$1', [DEMO_HOST_ID])).rows,
      [{ username: 'restored-demo' }]);
    assert.deepEqual((await historical.query("SELECT value FROM verification WHERE id='daymark-seed:workspace'")).rows,
      [{ value: DEMO_HOST_ID }]);
    await historical.query("INSERT INTO event_type (id,user_id,name,slug,duration_minutes) VALUES ('another','legacy-host','Another','second-link',15)");
    await assert.rejects(historical.query("UPDATE event_type SET is_default=true WHERE id='another'"), { code: '23505' });
  } finally {
    await historical.end();
    await db.query(`DROP DATABASE "${isolated}"`);
  }

  const emptied = `daymark_emptied_${suffix}`;
  await db.query(`CREATE DATABASE "${emptied}"`);
  url.pathname = `/${emptied}`;
  const legacy = new Client({ connectionString: url.href });
  try {
    await legacy.connect();
    await migrate(drizzle(legacy), { migrationsFolder: schemaDir });
    await legacy.query('INSERT INTO "user" (id,name,email,username) VALUES ($1,$2,$3,$4)',
      [DEMO_HOST_ID, 'Retired demo', 'retired-demo@example.invalid', 'maya-chen']);
    await legacy.query('DELETE FROM "user" WHERE id=$1', [DEMO_HOST_ID]);
    await migrate(drizzle(legacy), { migrationsFolder: 'drizzle' });
    assert.equal((await legacy.query("SELECT id FROM verification WHERE id='daymark-seed:workspace'")).rowCount, 0);
    // Ordinary Neander Publish runs migrations and starts the new image without the initial seed command.
    await startApp(url);
    const retired = await fetch(new URL(`/api/public/availability?username=maya-chen&eventSlug=discovery-call&date=${date}&tz=UTC`, origin));
    assert.equal(retired.status, 410);
    assert.equal((await legacy.query('SELECT id FROM "user"')).rowCount, 0);
    assert.deepEqual(await seed({ databaseUrl: url.href }), { created: false });
  } finally {
    await stopApp();
    await legacy.end();
    await db.query(`DROP DATABASE "${emptied}"`);
  }

  const unseeded = `daymark_unseeded_${suffix}`;
  await db.query(`CREATE DATABASE "${unseeded}"`);
  url.pathname = `/${unseeded}`;
  const older = new Client({ connectionString: url.href, options: '-c timezone=UTC' });
  try {
    await older.connect();
    await migrate(drizzle(older), { migrationsFolder: schemaDir });
    await migrate(drizzle(older), { migrationsFolder: 'drizzle' });
    assert.deepEqual(await seed({ databaseUrl: url.href }), { created: false });
    assert.match((await seedFromManifest()).stdout, /Fictional scheduling workspace initialized/);
    assert.deepEqual((await older.query('SELECT username FROM "user" WHERE id=$1', [DEMO_HOST_ID])).rows,
      [{ username: 'maya-chen' }]);
    await older.query('DELETE FROM "user" WHERE id=$1', [DEMO_HOST_ID]);
    assert.match((await seedFromManifest()).stdout, /Scheduling workspace data preserved/);
  } finally {
    await older.end();
    await db.query(`DROP DATABASE "${unseeded}"`);
  }
}

const availability = (slug, options = {}) => visitor.get('/api/public/availability', {
  params: { username, eventSlug: slug, date, tz: 'UTC', ...options },
});
const postBooking = data => visitor.post('/api/public/bookings', { data });
const readCode = email => deliveredVerificationCode(provider.state.deliveries, email);
const book = (slug, start, label) => bookWithProof(postBooking, input(slug, start, label), readCode);
const forBookingRecipient = recipient => ({ payload }) => payload.to.includes(recipient) && payload.subject.startsWith('Booking ');
const authorize = async (context = owner) => {
  const result = await context.post('/api/settings/google-calendar', { maxRedirects: 0 });
  assert.equal(result.status(), 303);
  return new URL(result.headers().location);
};
const callback = (context, params) => context.get('/api/settings/google-calendar/callback', { params, maxRedirects: 0 });
const assertCallback = async (result, expected) => {
  assert.equal(result.status(), 303);
  assert.equal(result.headers().location, `/settings?calendar=${expected}#google-calendar`);
};

try {
  authFixture = await startAuthEmulator();
  const env = {
    ...authFixture.runtimeEnvironment,
    DAYMARK_APP_URL: origin.origin, DAYMARK_APP_SECRET: process.env.DAYMARK_APP_SECRET,
    PORT: process.platform === 'linux' ? origin.port : '8080',
    DAYMARK_TEST_SES_ORIGIN:provider.mailOrigin, AWS_REGION:'ap-south-1', AWS_ACCESS_KEY_ID:'fixture-daymark', AWS_SECRET_ACCESS_KEY:'fictional-test-secret-only',
    NEANDER_EMAIL_FROM:'daymark@example.invalid', AWS_SES_CONFIGURATION_SET:'fixture-config', DAYMARK_GOOGLE_CLIENT_ID: 'fictional-google-client',
    AWS_SCHEDULER_GROUP:'fixture-schedules', AWS_SCHEDULER_EXECUTION_ROLE_ARN:'arn:aws:iam::123456789012:role/fixture-execution',
    DAYMARK_REMINDER_FUNCTION_ARN:'arn:aws:lambda:ap-south-1:123456789012:function:fixture-reminder',
    DAYMARK_GOOGLE_CLIENT_SECRET: 'fictional-google-secret',
    NEANDER_PREVIEW_ACCOUNT_LINK_HELPER: '/fixture/preview-owner.cjs',
  };
  // Stands in for Neander's answer to who opened this preview.
  await writeFile(join(directory, 'preview-owner.cjs'), "exports.requestPreviewOwner = async () => 'maya.rowan@example.invalid';\n", { mode: 0o644 });
  const envFile = join(directory, 'runtime.env');
  const network = process.platform === 'linux' ? ['--network', 'host'] : ['--publish', `127.0.0.1:${origin.port}:8080`];
  async function startApp(url, providerOrigin = provider.origin) {
    const runtimeDb = new URL(url);
    if (process.platform === 'darwin') runtimeDb.hostname = 'host.docker.internal';
    const values = { ...env, DATABASE_URL: runtimeDb.href, DAYMARK_TEST_PROVIDER_ORIGIN: providerOrigin };
    await writeFile(envFile, Object.entries(values).map(([k, v]) => `${k}=${v}`).join('\n')+'\n', { mode: 0o600 });
    await exec('docker', ['run', '--detach', '--name', name, '--env-file', envFile, '--volume', join(directory, 'preview-owner.cjs') + ':/fixture/preview-owner.cjs:ro', ...network, image], { timeout: 60_000 });
    running = true;
    await ready();
  }

  await check('historical-migration', () => historicalMigration(startApp));
  browser = await chromium.launch();
  const databaseName = `daymark_first_use_${suffix}`;
  const firstUseUrl = new URL(databaseUrl);
  firstUseUrl.pathname = '/' + databaseName;
  const firstUseDb = new Client({ connectionString: firstUseUrl.href });
  await db.query(`CREATE DATABASE "${databaseName}"`);
  try {
    await firstUseDb.connect();
    await migrate(drizzle(firstUseDb), { migrationsFolder: 'drizzle' });
    await startApp(firstUseUrl);
    await check('first-host-and-invitee', () => firstUseJourney({
      browser, origin: origin.origin, database: firstUseDb, auth: authFixture.auth, projectId: authFixture.environment.NEANDER_AUTH_PROJECT_ID, provider, restart, capture, fit, tabTo, dates, evidence,
    }));
    await check('people-and-handover', () => peopleJourney({ origin: origin.origin, database: firstUseDb, databaseUrl: firstUseUrl.href, auth: authFixture.auth, provider }));
    await check('first-host-and-invitee-access', async () => {
      assert.equal(measurements.filter(({state}) => state.startsWith('first-use')).length, 7);
    });
  } finally {
    await stopApp();
    await firstUseDb.end();
    await db.query(`DROP DATABASE "${databaseName}"`);
  }
  provider.state.deliveries.clear();
  provider.state.attempts.length = 0;
  provider.state.scheduleCalls.length = 0;
  await startApp(databaseUrl);
  const host = await ownerSession('owner');
  owner = host.context;
  const secondHost = await ownerSession('other');
  other = secondHost.context;
  visitor = await request.newContext({ baseURL: origin.origin });
  await data(await owner.patch('/api/event-type', { data: { ...defaultEvent, username } }));
  await data(await owner.put('/api/availability/rules', { data: {
    bufferBeforeMinutes: 0, bufferAfterMinutes: 0, minimumNoticeHours: 0, bookingHorizonDays: 60,
    startTimeIncrementMinutes: 15, dailyMeetingLimit: null, weeklyMeetingLimit: null, monthlyMeetingLimit: null,
  } }));
  const long = await data(await owner.post('/api/event-type', { data: longEvent }), 201);
  const hostPhone = await browser.newContext({ storageState: await owner.storageState(), viewport: { width: 375, height: 900 },
    timezoneId: 'UTC', permissions: ['clipboard-read', 'clipboard-write'] });
  const guestPhone = await browser.newContext({ viewport: { width: 375, height: 900 }, timezoneId: 'UTC', acceptDownloads: true });
  const hostDesktop = await browser.newContext({ storageState: await owner.storageState(), viewport: { width: 1440, height: 1000 }, timezoneId: 'UTC' });
  const editor = await hostPhone.newPage();
  const guest = await guestPhone.newPage();
  const desktop = await hostDesktop.newPage();
  for (const page of [editor, guest, desktop]) page.on('pageerror', error => pageErrors.push(error.message));
  let short;

  await check('multiple-reusable-booking-pages-access', async () => {
    await editor.goto(new URL('/dashboard/event-type', origin).href);
    await tabTo(editor, editor.getByRole('button', { name: 'New event type', exact: true }));
    await editor.keyboard.press('Enter');
    const form = editor.getByRole('dialog', { name: 'New event type', exact: true });
    await expect(form).toBeVisible();
    const eventName = form.getByLabel('Name', { exact: true });
    const slug = form.getByLabel('End of the link', { exact: true });
    const location = form.getByLabel(/^Where/);
    await tabTo(editor, eventName);
    await editor.keyboard.type(shortEvent.name);
    await tabTo(editor, form.getByRole('combobox', { name: 'Length' }));
    await editor.keyboard.press('Enter');
    await expect(editor.getByRole('listbox')).toBeVisible();
    await editor.keyboard.type('15');
    await expect(editor.getByRole('option', { name: '15 minutes', exact: true })).toBeFocused();
    await editor.keyboard.press('Enter');
    await tabTo(editor, location);
    await editor.keyboard.type(shortEvent.location);
    await tabTo(editor, slug);
    await editor.keyboard.press('ControlOrMeta+a');
    await editor.keyboard.type(longEvent.slug);
    const asksForCode = form.getByRole('switch', { name: /^Ask for an email code/ });
    await expect(asksForCode).not.toBeChecked();
    await tabTo(editor, asksForCode);
    await editor.keyboard.press('Space');
    const submit = form.getByRole('button', { name: 'Create event type', exact: true });
    await tabTo(editor, submit);
    await editor.keyboard.press('Enter');
    await expect(form.getByText('Another event type already uses this link. Choose another ending.', { exact: true })).toBeVisible();
    await expect(slug).toBeFocused();
    await expect(eventName).toHaveValue(shortEvent.name);
    await fit(editor, 'duplicate slug');
    await capture(editor, 'pages-duplicate-phone');
    await editor.keyboard.press('ControlOrMeta+a');
    await editor.keyboard.type(shortEvent.slug);
    await tabTo(editor, submit);
    await editor.keyboard.press('Enter');
    await expect(form).toHaveCount(0);
    const [saved] = (await db.query('SELECT id, duration_minutes, location, require_email_code FROM event_type WHERE user_id=$1 AND slug=$2', [host.id, shortEvent.slug])).rows;
    assert.deepEqual([saved.duration_minutes, saved.location, saved.require_email_code], [15, shortEvent.location, true]);
    short = { ...shortEvent, id: saved.id };
    // The copy button of each row moves into its menu on a phone.
    await tabTo(editor, editor.getByRole('button', { name: 'More actions for ' + shortEvent.name, exact: true }));
    await editor.keyboard.press('Enter');
    await expect(editor.getByRole('menuitem', { name: 'Edit', exact: true })).toBeFocused();
    await editor.keyboard.press('ArrowDown');
    await expect(editor.getByRole('menuitem', { name: 'Copy link', exact: true })).toBeFocused();
    await editor.keyboard.press('Enter');
    await expect(editor.getByRole('status').filter({ hasText: 'Link copied' })).toBeVisible();
    const url = await editor.evaluate(() => navigator.clipboard.readText());
    assert.equal(url, `${origin.origin}/${username}/${shortEvent.slug}`);
    await fit(editor, 'event type list');
    await guest.goto(url);
    const day = await dates(guest);
    await expect(day).toBeEnabled();
    await tabTo(guest, guest.locator('[data-calendar-date][tabindex="0"]:enabled'));
    for (let index = 0; index < 31 && !await day.evaluate(el => el === document.activeElement); index++) {
      const focusedDate = await guest.locator('[data-calendar-date]:focus').getAttribute('data-calendar-date');
      await guest.keyboard.press(focusedDate < date ? 'ArrowRight' : 'ArrowLeft');
    }
    await expect(day).toBeFocused();
    await expect(day).toHaveCSS('outline-style', 'solid');
    await guest.keyboard.press('Enter');
    const slot = guest.getByRole('button', { name: 'Choose 10:00 AM', exact: true });
    await tabTo(guest, slot);
    await guest.keyboard.press('Enter');
    const guestName = guest.getByLabel('Your name', { exact: true });
    await tabTo(guest, guestName);
    await guest.keyboard.type('Morgan Ellis');
    const guestEmail = guest.getByLabel('Email', { exact: true });
    await tabTo(guest, guestEmail);
    await guest.keyboard.type(email('phone'));
    await tabTo(guest, guest.getByRole('button', { name: 'Send email code' }));
    await guest.keyboard.press('Enter');
    await tabTo(guest, guest.getByLabel('Email code'));
    await guest.keyboard.type(readCode(email('phone')));
    await tabTo(guest, guest.getByRole('button', { name: 'Book meeting' }));
    await guest.keyboard.press('Enter');
    await expect(guest.getByText('Confirmed', { exact: true })).toBeVisible();
    await fit(guest, 'secondary booking receipt');
    await capture(guest, 'pages-booking-phone');
  });

  await check('multiple-reusable-booking-pages', async () => {
    assert.equal((await owner.post('/api/event-type', { data: { ...shortEvent, slug: 'bad slug!' } })).status(), 400);
    assert.equal((await other.patch('/api/event-type', { data: short })).status(), 404);
    const foreign = await other.get(`/dashboard/event-type?page=${short.id}`);
    assert.equal(foreign.status(), 200);
    assert.ok(!(await foreign.text()).includes(shortEvent.name), 'Another host never sees the event type');
    assert.equal((await owner.patch('/api/event-type', { data: { ...short, slug: 'changed' } })).status(), 400);
    await desktop.goto(`${origin.origin}/dashboard/event-type?page=${short.id}`);
    const opened = desktop.getByRole('form', { name: 'Details', exact: true });
    await expect(opened.getByLabel(/^Where/)).toHaveValue(shortEvent.location);
    await desktop.goto(`${origin.origin}/dashboard/event-type`);
    await expect(desktop.locator('[data-row-open]')).toHaveText([defaultEvent.name, longEvent.name, shortEvent.name]);
    await capture(desktop, 'pages-desktop');
    const [first, second] = await Promise.all([book(short.slug, at(0, 9), 'race-short'), book(long.slug, at(0, 9), 'race-long')]);
    const statuses = [first.status(), second.status()].sort();
    assert.equal(statuses[0], 201);
    // The second request may see the unavailable slot before reaching the locked write.
    assert.ok([400, 409].includes(statuses[1]), `Unexpected concurrent booking responses: ${statuses}`);
    assert.equal((await db.query('SELECT count(*)::int AS count FROM booking WHERE host_id=$1 AND start_utc=$2', [host.id, at(0, 9)])).rows[0].count, 1);
    assert.ok((await data(await availability(long.slug))).slots.includes(at(0, 11)));
    const savedContactEmail = email('long');
    const savedContact = await data(await owner.post('/api/contacts', {
      data: { name: 'Morgan Ellis (Studio)', email: savedContactEmail },
    }), 201);
    const contactSnapshot = async () => (await db.query(
      'SELECT id, name, updated_at::text FROM contact WHERE host_id=$1 AND email=$2', [host.id, savedContactEmail],
    )).rows;
    const beforeBooking = await contactSnapshot();
    assert.equal(beforeBooking.length, 1);
    assert.equal(beforeBooking[0].id, savedContact.id);
    const longer = await data(await book(long.slug, at(0, 11), 'long'), 201);
    assert.deepEqual(await contactSnapshot(), beforeBooking);
    let duration = (await db.query('SELECT extract(epoch from end_utc-start_utc)::int/60 AS duration FROM booking WHERE id=$1', [longer.id])).rows[0].duration;
    assert.equal(duration, 45);
    await data(await owner.patch('/api/event-type', { data: { ...longEvent, id: long.id, active: false, durationMinutes: 60 } }));
    assert.equal((await availability(long.slug)).status(), 404);
    assert.equal((await book(long.slug, at(0, 12), 'paused')).status(), 404);
    await guest.goto(`${origin.origin}/${username}/${long.slug}`);
    await expect(guest.getByRole('heading', { name: /booking page isn’t available/ })).toBeVisible();
    assert.ok((await data(await availability(long.slug, { rescheduleToken: longer.confirmationToken }))).slots.includes(at(0, 12)));
    await data(await visitor.post(`/api/public/bookings/${longer.confirmationToken}/reschedule`, { data: { startUtc: at(0, 12) } }));
    duration = (await db.query('SELECT extract(epoch from end_utc-start_utc)::int/60 AS duration FROM booking WHERE id=$1', [longer.id])).rows[0].duration;
    assert.equal(duration, 45);
    await data(await visitor.post(`/api/public/bookings/${longer.confirmationToken}/cancel`, { data: {} }));
  });

  await check('public-booking-recipient-verification', async () => {
    const namespace = 'daymark.booking-recipient:';
    const hostDigest = id => createHash('sha256').update(id).digest('hex');
    const challengeId = (address, hostId = host.id) => {
      const recipientDigest = createHmac('sha256', env.DAYMARK_APP_SECRET).update(address).digest('hex');
      return `${namespace}${recipientDigest}:${hostDigest(hostId)}`;
    };
    const hostScope = namespace + hostDigest(host.id);
    const startUtc = at(4, 10);
    const link = await data(await owner.post('/api/booking-links', {
      data: { kind: 'event_type' },
    }), 201);
    const path = `/api/public/booking-links/${link.token}`;
    const postLink = data => visitor.post(path, { data });
    const pendingRows = () => db.query(`SELECT
      (SELECT count(*) FROM booking WHERE host_id=$1) AS bookings,
      (SELECT count(*) FROM booking_email JOIN booking ON booking.id=booking_email.booking_id WHERE host_id=$1) AS outbox,
      (SELECT count(*) FROM meeting_reminder JOIN booking ON booking.id=meeting_reminder.booking_id WHERE host_id=$1) AS reminders`, [host.id]);
    const sends = () => provider.state.attempts.length;
    const before = (await pendingRows()).rows;
    const scheduledBefore = provider.state.scheduleCalls.length;
    for (const [post, details] of [
      [postBooking, input(defaultEvent.slug, startUtc, 'verify-public')],
      [postLink, { name: 'Fictional guest', email: email('verify-link'), timezone: 'UTC', startUtc, answers: [] }],
    ]) {
      const beforeSend = sends();
      const pending = await Promise.all([post(details), post({ ...details, email: details.email.toUpperCase() })]);
      for (const response of pending) assert.deepEqual(await data(response, 202), { verificationRequired: true });
      assert.equal(sends(), beforeSend + 1);
      assert.equal(provider.state.attempts.at(-1).payload.subject, 'Verify your email for Neander Meeting Booking');
      assert.ok((await data(await availability(defaultEvent.slug, { date: startUtc.slice(0, 10) }))).slots.includes(startUtc));
      assert.equal((await visitor.get(path)).status(), 200, 'Pending proof leaves the single-use link active');
      assert.deepEqual((await pendingRows()).rows, before);
      assert.equal(provider.state.scheduleCalls.length, scheduledBefore);
    }

    const details = input(defaultEvent.slug, startUtc, 'verify-public');
    const beforeCrossRoute = sends();
    await data(await postLink({ name: details.name, email: details.email, timezone: details.timezone, startUtc, answers: [] }), 202);
    assert.equal(sends(), beforeCrossRoute, 'The two public routes share the recipient mail budget');
    const proof = readCode(details.email);
    const challenge = challengeId(details.email);
    assert.equal((await postBooking({ ...details, email: email('different-recipient'), verificationCode: proof })).status(), 422);
    const expired = await db.query("UPDATE verification SET expires_at=(now() AT TIME ZONE 'UTC')-interval '1 second' WHERE id=$1", [challenge]);
    assert.equal(expired.rowCount, 1);
    assert.equal((await postBooking({ ...details, verificationCode: proof })).status(), 422);
    assert.deepEqual((await pendingRows()).rows, before);
    const direct = await data(await bookWithProof(postBooking, details, readCode), 201);
    const directReceipt = `/api/public/bookings/${direct.confirmationToken}`;
    assert.equal((await postBooking({ ...details, startUtc: at(4, 11), verificationCode: readCode(details.email) })).status(), 422);

    // The next booking gets its own code. The guest can ask again after a pause, up to four emails for one address.
    const later = async (address, hostId) => {
      const aged = await db.query("UPDATE verification SET expires_at=expires_at-interval '31 seconds' WHERE id=$1", [challengeId(address, hostId)]);
      assert.equal(aged.rowCount, 1);
    };
    const next = { ...details, startUtc: at(4, 11) };
    const resend = { ...next, resendCode: true };
    const beforeNext = sends();
    await data(await postBooking(next), 202);
    const olderCode = readCode(details.email);
    assert.equal((await postBooking(resend)).status(), 429, 'A second code needs a short pause');
    assert.equal(sends(), beforeNext + 1);
    await later(details.email);
    await data(await postBooking(resend), 202);
    const newerCode = readCode(details.email);
    assert.equal(sends(), beforeNext + 2);
    const wrongCode = newerCode === '000000' ? '000001' : '000000';
    for (const code of [olderCode, wrongCode, wrongCode, wrongCode, wrongCode]) {
      if (code !== newerCode) assert.equal((await postBooking({ ...next, verificationCode: code })).status(), 422);
    }
    assert.equal((await db.query('SELECT value FROM verification WHERE id=$1', [challenge])).rows[0].value, 'locked');
    assert.equal((await postBooking({ ...next, verificationCode: newerCode })).status(), 422, 'Five wrong codes close the code');
    await later(details.email);
    await data(await postBooking(resend), 202);
    assert.equal(sends(), beforeNext + 3);
    await later(details.email);
    assert.equal((await postBooking(resend)).status(), 429, 'One address gets at most four codes in the window');
    assert.equal(sends(), beforeNext + 3);
    await data(await visitor.post(directReceipt + '/cancel', { data: {} }));

    const once = await data(await postLink({
      name: 'Fictional guest', email: email('verify-link'), timezone: 'UTC', startUtc, answers: [],
      verificationCode: readCode(email('verify-link')),
    }), 201);
    assert.equal((await visitor.get(path)).status(), 410);
    assert.equal(provider.state.scheduleCalls.length, scheduledBefore + 6, 'Two reminders for each booking, and both taken back once');
    assert.equal(provider.state.attempts.filter(forBookingRecipient(details.email)).length, 2);
    assert.equal(provider.state.attempts.filter(forBookingRecipient(email('verify-link'))).length, 1);
    await data(await visitor.post(`/api/public/bookings/${once.confirmationToken}/cancel`, { data: {} }));

    const secondUsername = `other-${suffix}`;
    await data(await other.patch('/api/event-type', { data: { ...defaultEvent, username: secondUsername } }));
    const sharedMailbox = input(defaultEvent.slug, startUtc, 'shared-mailbox');
    const otherBooking = { ...sharedMailbox, username: secondUsername, email: sharedMailbox.email.toUpperCase() };
    const sharedStart = sends();
    await data(await postBooking(sharedMailbox), 202);
    const firstCode = readCode(sharedMailbox.email);
    await data(await postBooking(otherBooking), 202);
    const secondCode = readCode(sharedMailbox.email);
    assert.equal(sends(), sharedStart + 2, 'Each host sends one verification email to the shared mailbox');
    await data(await postBooking(sharedMailbox), 202);
    await data(await postBooking(otherBooking), 202);
    assert.equal(sends(), sharedStart + 2, 'Each host deduplicates its own pending challenge');
    assert.equal((await postBooking({ ...sharedMailbox, verificationCode: secondCode })).status(), 422);
    assert.equal((await postBooking({ ...otherBooking, verificationCode: firstCode })).status(), 422);
    const firstBooking = await data(await postBooking({ ...sharedMailbox, verificationCode: firstCode }), 201);
    const secondBooking = await data(await postBooking({ ...otherBooking, verificationCode: secondCode }), 201);
    for (const booking of [firstBooking, secondBooking]) {
      await data(await visitor.post(`/api/public/bookings/${booking.confirmationToken}/cancel`, { data: {} }));
    }

    const advanceBackoff = async address => {
      const { rows } = await db.query('SELECT value FROM verification WHERE id=$1', [challengeId(address)]);
      assert.match(rows[0].value, /^retry:\d+$/);
      assert.ok(Number(rows[0].value.slice('retry:'.length)) > Date.now(), 'A throttle records a future retry time');
      await db.query("UPDATE verification SET value='retry:0' WHERE id=$1", [challengeId(address)]);
    };
    const retry = input(defaultEvent.slug, startUtc, 'verify-retry');
    const retryStart = sends();
    const beforeRetry = (await pendingRows()).rows;
    const schedulesBeforeRetry = provider.state.scheduleCalls.length;
    provider.state.mail = 'rate-limited';
    try { assert.equal((await postBooking(retry)).status(), 503); }
    finally { provider.state.mail = 'ok'; }
    assert.equal((await postBooking(retry)).status(), 503, 'A retry during backoff does not send');
    assert.equal(sends(), retryStart + 1);
    await advanceBackoff(retry.email);
    for (const response of await Promise.all([postBooking(retry), postBooking(retry)])) {
      assert.deepEqual(await data(response, 202), { verificationRequired: true });
    }
    assert.equal(sends(), retryStart + 2, 'Concurrent retries share a single delivery attempt');
    const retryCode = readCode(retry.email);
    await data(await postBooking({ ...retry, username: secondUsername }), 202);
    await later(retry.email, secondHost.id);
    await data(await postBooking({ ...retry, username: secondUsername, resendCode: true }), 202);
    assert.equal(sends(), retryStart + 4);
    await later(retry.email);
    assert.equal((await postBooking({ ...retry, resendCode: true })).status(), 429,
      'Every send and retry uses the recipient budget across hosts');
    assert.equal(sends(), retryStart + 4);
    assert.deepEqual((await pendingRows()).rows, beforeRetry);
    assert.equal(provider.state.scheduleCalls.length, schedulesBeforeRetry);
    const recovered = await data(await postBooking({ ...retry, verificationCode: retryCode }), 201);
    assert.equal(provider.state.attempts.filter(forBookingRecipient(retry.email)).length, 1);
    await data(await visitor.post(`/api/public/bookings/${recovered.confirmationToken}/cancel`, { data: {} }));

    const bounded = { name: 'Fictional guest', email: email('verify-bounded'), timezone: 'UTC', startUtc, answers: [] };
    const retryLink = await data(await owner.post('/api/booking-links', {
      data: { kind: 'event_type' },
    }), 201);
    const postRetryLink = body => visitor.post(`/api/public/booking-links/${retryLink.token}`, { data: body });
    const boundedStart = sends();
    provider.state.mail = 'rate-limited';
    try {
      assert.equal((await postRetryLink(bounded)).status(), 503);
      await advanceBackoff(bounded.email);
      assert.equal((await postRetryLink(bounded)).status(), 503);
    } finally { provider.state.mail = 'ok'; }
    assert.equal((await postRetryLink(bounded)).status(), 503);
    assert.equal(sends(), boundedStart + 2, 'A second throttle pauses sending to this recipient');

    const unknown = { ...bounded, email: email('verify-unknown') };
    const unknownStart = sends();
    await provider.loseMailReplies();
    try { await data(await postRetryLink(unknown), 202); }
    finally { await provider.restoreMail(); }
    await data(await postRetryLink(unknown), 202);
    assert.equal(sends(), unknownStart + 1, 'An uncertain provider outcome cannot trigger a resend');
    const delivered = await data(await postRetryLink({ ...unknown, verificationCode: readCode(unknown.email) }), 201);
    await data(await visitor.post(`/api/public/bookings/${delivered.confirmationToken}/cancel`, { data: {} }));

    const otherDetails = { ...input(defaultEvent.slug, startUtc, 'other-host-budget'), username: secondUsername };
    const fixturePrefix = `verification-budget-${suffix}-`;
    try {
      await db.query(`INSERT INTO verification (id, identifier, value, expires_at)
        SELECT $1::text || 'host-' || n::text, $2, 'attempt', (now() AT TIME ZONE 'UTC')+interval '10 minutes'
        FROM generate_series(1, 25) AS budget(n)`, [fixturePrefix, hostScope]);
      const beforeBudget = sends();
      assert.equal((await postBooking(input(defaultEvent.slug, startUtc, 'limited'))).status(), 429);
      assert.equal(sends(), beforeBudget);
      await data(await postBooking(otherDetails), 202);
      assert.equal(sends(), beforeBudget + 1, 'Another host can still send a booking code');
      const wrongHost = await postBooking({ ...otherDetails, username, verificationCode: readCode(otherDetails.email) });
      assert.equal(wrongHost.status(), 422, 'The proof only authorizes booking with the issuing host');

      await db.query(`INSERT INTO verification (id, identifier, value, expires_at)
        SELECT $1::text || 'deployment-' || n::text, $2::text || n::text, 'attempt',
          (now() AT TIME ZONE 'UTC')+interval '10 minutes'
        FROM generate_series(1, 100) AS budget(n)`, [fixturePrefix, namespace]);
      assert.equal((await postBooking({ ...otherDetails, email: email('global-limit') })).status(), 429);
      assert.equal(sends(), beforeBudget + 1);
    } finally {
      await db.query('DELETE FROM verification WHERE id LIKE $1', [fixturePrefix + '%']);
    }
  });

  let emailed;
  const delivery = async () => (await db.query("SELECT * FROM booking_email WHERE booking_id=$1 AND audience='guest' ORDER BY revision", [emailed.id])).rows;
  await check('booking-emails-calendar-download', async () => {
    const details = { ...input(defaultEvent.slug, at(1, 9), 'mail'), timezone: 'America/New_York' };
    const { verified } = await requestBookingProof(postBooking, details, readCode);
    assert.ok(verified);
    provider.state.mail = 'rate-limited';
    try { emailed = await data(await postBooking(verified), 201); }
    finally { provider.state.mail = 'ok'; }
    assert.equal((await delivery())[0].status, 'pending');
    const receipt = `${origin.origin}/booking/${emailed.confirmationToken}`;
    const ics = `/api/public/bookings/${emailed.confirmationToken}/calendar`;
    const file = await visitor.get(ics);
    assert.equal(file.status(), 200);
    assert.match(file.headers()['content-type'], /^text\/calendar/);
    const original = await file.text();
    assert.match(original, /SUMMARY:Project discussion/);
    assert.match(original, /SEQUENCE:0/);
    assert.match(original, new RegExp(at(1, 9).replace(/[-:]|\.\d{3}/g, '')));
    await guest.goto(receipt);
    await expect(guest.getByText('We’ll email these details shortly.')).toBeVisible();
    await capture(guest, 'receipt-queued-phone');

    await restart();
    await db.query("UPDATE booking_email SET next_attempt_at=NOW()-interval '1 second' WHERE booking_id=$1", [emailed.id]);
    assert.equal((await data(await other.post('/api/settings/booking-emails'))).attempted, 0);
    assert.equal((await visitor.post('/api/settings/booking-emails', { headers: originHeader })).status(), 401);
    await Promise.all([owner.post('/api/settings/booking-emails'), owner.post('/api/settings/booking-emails')]);
    assert.equal((await delivery())[0].status, 'accepted');
    const records = provider.state.attempts.filter(forBookingRecipient(email('mail')));
    assert.equal(records.length, 2);
    assert.notEqual(records[0].key, records[1].key, 'Only a rejected rate-limited request is eligible for a new send');
    assert.deepEqual(records[0].native, records[1].native);
    assert.equal(records[0].payload.html, (await delivery())[0].html_message);
    assert.match(records[0].payload.text, /4:00 AM.*America\/New_York/);
    assert.ok(records[0].payload.text.includes(receipt));
    assert.match(records[0].payload.html, /Booking confirmed/);
    assert.match(records[0].payload.html, /4:00 AM.*America\/New_York/);
    assert.ok(records[0].payload.html.includes('href="' + receipt + '"'));
    assert.equal([...provider.state.deliveries.values()].filter(forBookingRecipient(email('mail'))).length, 1);
    await data(await visitor.post(`/api/public/bookings/${emailed.confirmationToken}/reschedule`, { data: { startUtc: at(1, 10) } }));
    const rescheduled = await (await visitor.get(ics)).text();
    assert.equal(rescheduled.match(/^UID:.*$/m)[0], original.match(/^UID:.*$/m)[0]);
    assert.match(rescheduled, /SEQUENCE:1/);
    assert.match(rescheduled, new RegExp(at(1, 10).replace(/[-:]|\.\d{3}/g, '')));
    const rescheduledMail = provider.state.attempts.filter(forBookingRecipient(email('mail'))).at(-1).payload;
    assert.match(rescheduledMail.text, /5:00 AM.*America\/New_York/);
    assert.match(rescheduledMail.html, /5:00 AM.*America\/New_York/);
    assert.equal((await visitor.get('/api/public/bookings/invalid/calendar')).status(), 404);
    await desktop.goto(receipt);
    await expect(desktop.getByText('We emailed these details to ' + email('mail'))).toBeVisible();
    await capture(desktop, 'receipt-calendar-desktop');
  });

  await check('legacy-reminder-claim-bridge', async () => {
    const eventId = (await db.query('SELECT id FROM event_type WHERE user_id=$1 AND slug=$2', [host.id, defaultEvent.slug])).rows[0].id;
    const ids = [], unique = () => randomUUID().replaceAll('-', '');
    const make = async (expires = false) => {
      const bookingId = randomUUID(), token = unique(), recipient = email('legacy-' + ids.length), claimKey = unique() + unique();
      const startsAt = new Date(Date.now() + (expires ? -1 : 4) * 60_000).toISOString();
      ids.push(bookingId);
      await db.query('INSERT INTO booking (id,host_id,event_type_id,invitee_name,invitee_email,invitee_timezone,start_utc,end_utc,confirmation_token) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [bookingId,host.id,eventId,'Fixture guest',recipient,'UTC',startsAt,new Date(Date.parse(startsAt)+30*60_000).toISOString(),token]);
      const scheduledFor = new Date(Date.parse(startsAt)-5*60_000).toISOString();
      await db.query("INSERT INTO booking_reminder (booking_id,schedule_name,revision,installed_revision,claim_key,status,scheduled_for) VALUES ($1,$2,0,0,$3,'scheduled',$4)",[bookingId,'fixture-'+bookingId,claimKey,scheduledFor]);
      await db.query("INSERT INTO meeting_reminder (booking_id,minutes,schedule_name,revision,installed_revision,claim_key,status,scheduled_for,updated_at) SELECT booking_id,5,schedule_name,revision,installed_revision,claim_key,status,scheduled_for,updated_at FROM booking_reminder WHERE booking_id=$1",[bookingId]);
      return { bookingId, token, recipient, startsAt, claimKey };
    };
    const claim = async (payload) => (await visitor.post('/api/public/booking-reminder/claim',{data:payload})).status();
    // Earlier app versions lock this same booking and claim their own table.
    const oldClaim = async ({ bookingId, token, recipient, startsAt, claimKey }) => {
      await db.query('BEGIN');
      try {
        const locked = await db.query("SELECT reschedule_history,place_changes FROM booking WHERE id=$1 AND confirmation_token=$2 AND invitee_email=$3 AND status='active' AND start_utc=$4 AND start_utc>now() AT TIME ZONE 'UTC' FOR UPDATE",[bookingId,token,recipient,startsAt]);
        if (!locked.rowCount) return 404;
        const row=locked.rows[0], revision=row.reschedule_history.length+row.place_changes;
        const claimed=await db.query("UPDATE booking_reminder SET claimed_at=now() AT TIME ZONE 'UTC' WHERE booking_id=$1 AND installed_revision=$2 AND claim_key=$3 AND claimed_at IS NULL RETURNING booking_id",[bookingId,revision,claimKey]);
        return claimed.rowCount?204:404;
      } finally { await db.query('COMMIT'); }
    };
    try {
      const first=await make(), second=await make(), concurrent=await make(), wrong=await make(), off=await make(), expired=await make(true), newPayload=await make(), moved=await make();
      assert.deepEqual([await oldClaim(first),await claim(first)],[204,404],'An earlier worker claimed it first');
      assert.deepEqual([await claim(second),await oldClaim(second)],[204,404],'A new worker claimed it first');
      assert.deepEqual((await Promise.all([oldClaim(concurrent),claim(concurrent)])).sort(),[204,404]);
      assert.equal(await claim({...wrong,claimKey:'0'.repeat(64)}),404);
      assert.deepEqual([await oldClaim(wrong),await claim(wrong)],[204,404],'Wrong key must not consume the legacy row');
      await data(await visitor.post('/api/public/bookings/'+off.token+'/reminders',{data:{on:false}}));
      assert.equal(await claim(off),404);
      await data(await visitor.post('/api/public/bookings/'+off.token+'/reminders',{data:{on:true}}));
      assert.deepEqual([await claim(off),await oldClaim(off)],[204,404]);
      assert.deepEqual([await claim(expired),await oldClaim(expired)],[404,404]);
      assert.deepEqual([await claim({bookingId:newPayload.bookingId,minutes:5,claimKey:newPayload.claimKey}),await oldClaim(newPayload)],[200,404]);
      assert.equal(await oldClaim(moved),204);
      const start=new Date(Date.parse(moved.startsAt)+30*60_000).toISOString(), end=new Date(Date.parse(start)+30*60_000).toISOString(), key=unique()+unique();
      await db.query('UPDATE booking SET start_utc=$2,end_utc=$3,reschedule_history=$4 WHERE id=$1',[moved.bookingId,start,end,JSON.stringify([{startUtc:moved.startsAt,endUtc:new Date(Date.parse(moved.startsAt)+30*60_000).toISOString()}])]);
      await db.query('UPDATE meeting_reminder SET revision=1,installed_revision=1,claim_key=$2,claimed_at=NULL,scheduled_for=$3,updated_at=now() WHERE booking_id=$1',[moved.bookingId,key,new Date(Date.parse(start)-5*60_000).toISOString()]);
      assert.deepEqual([await claim(moved),await oldClaim(moved),await claim({bookingId:moved.bookingId,minutes:5,claimKey:key}),await claim({bookingId:moved.bookingId,minutes:5,claimKey:key})],[404,404,200,404],'A genuinely moved meeting has a new eligible reminder');
    } finally {
      if(ids.length) await db.query('DELETE FROM booking WHERE id=ANY($1)',[ids]);
    }
  });

  await check('native-scheduler-create-reschedule-cancel', async () => {
    const event = (await db.query('SELECT id, reminders FROM event_type WHERE user_id=$1 AND slug=$2', [host.id, defaultEvent.slug])).rows[0];
    assert.deepEqual(event.reminders, [{ minutes: 1440, host: false }, { minutes: 60, host: false }], 'A day and an hour before, from the start');
    const choose = async (reminders, status = 200) => {
      const { savedAt } = (await db.query(`SELECT to_char(date_trunc('milliseconds', updated_at), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "savedAt" FROM event_type WHERE id=$1`, [event.id])).rows[0];
      return data(await owner.patch(`/api/event-type/${event.id}`, { data: { savedAt, reminders } }), status);
    };
    await choose([{ minutes: 5, host: false }], 400);
    await choose([{ minutes: 60, host: true }, { minutes: 1440, host: false }]);
    const created=await data(await book(defaultEvent.slug,at(3,14),'scheduled-proof'),201);
    await choose(event.reminders);
    const stored=async(id=created.id)=>(await db.query('SELECT * FROM meeting_reminder WHERE booking_id=$1 ORDER BY minutes DESC',[id])).rows;
    const first=await stored();assert.deepEqual(first.map(row=>[row.minutes,row.status]),[[1440,'scheduled'],[60,'scheduled']]);
    const payloads=(rows)=>rows.map(row=>{
      const schedule=provider.state.schedules.get(row.schedule_name);assert.ok(schedule);
      const payload=JSON.parse(schedule.Target.Input);assert.deepEqual(Object.keys(payload),['bookingId','minutes','claimKey'],'The Scheduler holds nobody\'s name or address');
      return { payload, expression: schedule.ScheduleExpression };
    });
    const time=(start,minutes)=>'at('+new Date(Date.parse(start)-minutes*60_000).toISOString().slice(0,19)+')';
    const before=payloads(first);assert.deepEqual(before.map(({expression})=>expression),[time(at(3,14),1440),time(at(3,14),60)]);

    // The function itself, with every email caught here.
    const sent=[];
    const send=SESv2Client.prototype.send,kept={NEANDER_EMAIL_FROM:process.env.NEANDER_EMAIL_FROM,AWS_SES_CONFIGURATION_SET:process.env.AWS_SES_CONFIGURATION_SET};
    Object.assign(process.env,{NEANDER_EMAIL_FROM:'daymark@example.invalid',AWS_SES_CONFIGURATION_SET:'fixture-config'});
    SESv2Client.prototype.send=async command=>{sent.push({to:command.input.Destination.ToAddresses[0],text:command.input.Content.Simple.Body.Text.Data});return{MessageId:'fixture'}};
    const fire=async({payload})=>{sent.length=0;await handler(payload);return sent.map(({to})=>to).sort()};
    const guestAddress=email('scheduled-proof'),receiptPath='/booking/'+created.confirmationToken;
    const turn=(on)=>visitor.post('/api/public/bookings/'+created.confirmationToken+'/reminders',{data:{on}});
    try{
      assert.deepEqual(await fire({payload:{...before[0].payload,claimKey:'0'.repeat(64)}}),[],'A wrong key sends nothing');
      assert.deepEqual(await fire({payload:{...before[0].payload,minutes:60}}),[],'A key fits one reminder');
      await guest.goto(origin.origin+receiptPath);
      await expect(guest.getByText('You’ll get a reminder 1 day and 1 hour before the meeting.')).toBeVisible();

      // Moved: only the new time reminds, even if the old entry still fires.
      await data(await visitor.post('/api/public/bookings/'+created.confirmationToken+'/reschedule',{data:{startUtc:at(3,15)}}));
      const changed=await stored();assert.deepEqual(changed.map(row=>[row.schedule_name,row.revision]),first.map(row=>[row.schedule_name,1]));
      const after=payloads(changed);assert.deepEqual(after.map(({expression})=>expression),[time(at(3,15),1440),time(at(3,15),60)]);
      for(const old of before)assert.deepEqual(await fire(old),[],'An old reminder stays silent');

      // One that went out stays sent, and is never handed out again.
      sent.length=0;const twice=await Promise.all([handler(after[0].payload),handler(after[0].payload)]);
      assert.equal(twice.filter(result=>result.skipped).length,1);assert.deepEqual(sent.map(({to})=>to),[guestAddress],'The day before is only for the guest');
      assert.match(sent[0].text,/Starts: .*3:00 PM/);assert.ok(sent[0].text.includes(origin.origin+receiptPath));
      const puts=provider.state.scheduleCalls.length;
      await data(await owner.post(`/api/bookings/${created.id}/place`,{data:{location:'Studio 9'}}));
      assert.equal(provider.state.scheduleCalls.length,puts+2,'Only the reminder that waits is replaced');
      assert.ok((await stored())[0].claimed_at);assert.deepEqual(await fire(after[0]),[]);

      // Off is for the guest alone, and works at once.
      assert.equal((await turn('no')).status(),400);
      await guest.reload();await guest.getByRole('button',{name:'Turn off reminders'}).click();
      await expect(guest.getByText('Reminders are off.')).toBeVisible();
      const [,hour]=payloads(await stored());assert.deepEqual(await fire(after[1]),[]);
      const hostAddress=(await db.query('SELECT email FROM "user" WHERE id=$1',[host.id])).rows[0].email;
      assert.deepEqual(await fire(hour),[hostAddress]);assert.match(sent[0].text,/Where: Studio 9/);assert.ok(sent[0].text.includes('/dashboard/bookings/'+created.id));
      assert.deepEqual(await fire(hour),[]);
      await data(await turn(true));

      const another=await data(await book(defaultEvent.slug,at(3,10),'cancelled-proof'),201);
      const waiting=payloads(await stored(another.id));
      await data(await visitor.post('/api/public/bookings/'+another.confirmationToken+'/cancel',{data:{}}));
      for(const row of await stored(another.id)){assert.equal(row.status,'cancelled');assert.equal(provider.state.schedules.has(row.schedule_name),false);}
      for(const old of waiting)assert.deepEqual(await fire(old),[],'A cancelled meeting reminds nobody');
      assert.equal((await visitor.post('/api/public/bookings/'+another.confirmationToken+'/reminders',{data:{on:false}})).status(),409);

      // Refused by the email service: tried again for those who got nothing, and never twice for the others.
      await choose([{ minutes: 60, host: true }, { minutes: 1440, host: false }]);
      const codesBefore=(await db.query('SELECT id FROM verification')).rows.map(({id})=>id);
      const lost=await data(await book(defaultEvent.slug,at(3,10),'refused-proof'),201),lostGuest=email('refused-proof');
      await choose(event.reminders);
      const page=async()=>(await (await owner.get('/dashboard/bookings/'+lost.id)).text()).replaceAll('<!-- -->','');
      const caught=SESv2Client.prototype.send;let refused=[],lostReply=false;
      const no=Object.assign(new Error('Fictional refusal'),{$metadata:{httpStatusCode:429}});
      SESv2Client.prototype.send=async command=>{if(refused.includes(command.input.Destination.ToAddresses[0]))throw no;const answer=await caught(command);if(lostReply)throw new Error('Reply lost');return answer;};
      const [dayRow,hourRow]=await stored(lost.id),[day,soon]=payloads([dayRow,hourRow]);
      const inMinutes=({expression})=>(Date.parse(expression.slice(3,-1)+'Z')-Date.now())/60_000;
      refused=[lostGuest];assert.deepEqual(await fire(day),[]);
      let [again]=await stored(lost.id);assert.deepEqual(again.deliveries,{guest:'refused'});assert.notEqual(again.schedule_name,dayRow.schedule_name);
      let [retry]=payloads([again]);assert.ok(inMinutes(retry)>0.5&&inMinutes(retry)<2.1,'Soon tried again');
      assert.match(await page(),/Not sent yet\. The email service refused it\. The next try is at/);
      assert.deepEqual(await fire(retry),[]);[again]=await stored(lost.id);assert.equal(again.attempts,2);[retry]=payloads([again]);assert.ok(inMinutes(retry)>2.5,'Later each time');
      refused=[];assert.deepEqual(await fire(retry),[lostGuest],'Email works again');
      for(const old of [day,retry])assert.deepEqual(await fire(old),[],'Never twice');
      assert.doesNotMatch(await page(),/Not sent/);
      assert.equal((await stored(lost.id))[0].retry_at,null);

      // The host got theirs, so only the guest is tried again. A move ends the wait.
      refused=[lostGuest];assert.deepEqual(await fire(soon),[hostAddress]);
      [,again]=await stored(lost.id);assert.deepEqual(again.deliveries,{guest:'refused',host:'sent'});[retry]=payloads([again]);
      assert.match(await page(),/Not sent to the guest yet/);
      await data(await owner.post(`/api/bookings/${lost.id}/place`,{data:{location:'Studio 10'}}));
      const [,placed]=await stored(lost.id);assert.equal(placed.schedule_name,again.schedule_name);const [fresh]=payloads([placed]);
      refused=[];assert.deepEqual(await fire(retry),[],'The key of the earlier version is gone');assert.deepEqual(await fire(fresh),[lostGuest],'A new place loses no reminder');assert.match(sent[0].text,/Where: Studio 10/);
      await data(await visitor.post('/api/public/bookings/'+lost.confirmationToken+'/reschedule',{data:{startUtc:at(3,11)}}));
      const renewed=await stored(lost.id);assert.ok(renewed.every(row=>row.claimed_at===null&&row.attempts===0&&!Object.keys(row.deliveries).length),'A new time starts anew');
      const [dayAnew,hourAnew]=payloads(renewed);

      // No answer: it may have arrived, so it is not sent again.
      lostReply=true;assert.deepEqual(await fire(dayAnew),[lostGuest]);lostReply=false;
      [again]=await stored(lost.id);assert.deepEqual([again.deliveries,again.retry_at],[{guest:'unknown'},null]);assert.deepEqual(await fire(dayAnew),[]);
      await db.query("UPDATE meeting_reminder SET claimed_at=claimed_at-interval '5 minutes' WHERE booking_id=$1 AND minutes=1440",[lost.id]);
      assert.match(await page(),/May not have arrived/);

      // Too close to the meeting for another try: the page says so. Cancelled: nothing is tried again.
      const start=(await db.query('SELECT start_utc FROM booking WHERE id=$1',[lost.id])).rows[0].start_utc;
      refused=[lostGuest,hostAddress];
      await db.query("UPDATE booking SET start_utc=(now() at time zone 'UTC')+interval '100 seconds' WHERE id=$1",[lost.id]);
      assert.deepEqual(await fire(hourAnew),[]);assert.equal((await stored(lost.id))[1].retry_at,null);
      assert.match(await page(),/Not sent\. The email service refused it\./);
      await db.query('UPDATE booking SET start_utc=$2 WHERE id=$1',[lost.id,start]);
      const last=await data(await book(defaultEvent.slug,at(3,12),'refused-cancel'),201);refused=[email('refused-cancel')];
      await fire(payloads(await stored(last.id))[0]);[again]=await stored(last.id);assert.ok(again.retry_at);[retry]=payloads([again]);
      await data(await visitor.post('/api/public/bookings/'+last.confirmationToken+'/cancel',{data:{}}));refused=[];
      assert.equal(provider.state.schedules.has(again.schedule_name),false);assert.deepEqual(await fire(retry),[]);
      await data(await visitor.post('/api/public/bookings/'+lost.confirmationToken+'/cancel',{data:{}}));
      // The suite shares one window of the host's code limit.
      await db.query('DELETE FROM verification WHERE NOT (id=ANY($1))',[codesBefore]);
      assert.equal((await visitor.post('/api/public/booking-reminder/result',{data:{...day.payload,claimKey:'0'.repeat(64),results:{guest:'refused'}}})).status(),404);
    }finally{
      SESv2Client.prototype.send=send;
      for(const[key,value]of Object.entries(kept))if(value===undefined)delete process.env[key];else process.env[key]=value;
    }
    await data(await visitor.post('/api/public/bookings/'+created.confirmationToken+'/cancel',{data:{}}));
    const cancelledMail = provider.state.attempts.filter(({ payload }) => payload.to[0] === email('scheduled-proof')).at(-1).payload;
    assert.match(cancelledMail.text, /^Booking cancelled/);
    assert.match(cancelledMail.html, /<h1[^>]*>Booking cancelled<\/h1>/);
    assert.ok(cancelledMail.html.includes('href="' + origin.origin + '/booking/' + created.confirmationToken + '"'));
  });

  await check('guests-bring-others', async () => {
    const codesBefore=(await db.query('SELECT id FROM verification')).rows.map(({id})=>id);
    const [one,two,three,later]=['bring-one','bring-two','bring-three','bring-later'].map(email),guestAddress=email('bring-guest');
    const mails=address=>provider.state.attempts.filter(({payload})=>payload.to[0]===address).map(({payload})=>payload);
    const details={...input(longEvent.slug,at(3,11),'bring-guest'),people:[one,two,three]};
    const allow=on=>db.query('UPDATE event_type SET brings_others=$3 WHERE user_id=$1 AND slug=$2',[host.id,longEvent.slug,on]);
    const contacts=async()=>(await db.query('SELECT email FROM contact WHERE host_id=$1 AND email=ANY($2)',[host.id,[one,two,three,later]])).rowCount;
    await db.query('UPDATE event_type SET active=true WHERE user_id=$1 AND slug=$2',[host.id,longEvent.slug]);
    assert.equal((await postBooking(details)).status(),400,'Only where the host allows it');
    await allow(true);
    for(const people of [Array.from({length:6},(_,index)=>email('many-'+index)),['nobody'],[one,one.toUpperCase()],[guestAddress],'text'])assert.equal((await postBooking({...details,people})).status(),400);

    // Without the code nobody is written to, not even with a wrong one.
    assert.deepEqual(await data(await postBooking(details),202),{verificationRequired:true});
    assert.equal((await postBooking({...details,verificationCode:readCode(guestAddress)==='000000'?'111111':'000000'})).status(),422);
    for(const address of [one,two,three])assert.equal(mails(address).length,0);
    const created=await data(await postBooking({...details,verificationCode:readCode(guestAddress)}),201),path='/api/public/bookings/'+created.confirmationToken;
    const guestOnly='/booking/'+created.confirmationToken;
    for(const address of [one,two,three]){
      const [mail,...more]=mails(address);assert.equal(more.length,0);assert.match(mail.subject,/^You were added to a meeting/);assert.match(mail.text,/Added by: Morgan Ellis/);
      assert.ok(!mail.text.includes(created.confirmationToken),'The guest\'s own link stays with the guest');assert.match(mail.text,/\/booking\/with\/[A-Za-z0-9_-]{32}/);
    }
    assert.equal(await contacts(),0,'They are no contacts of the host');
    const ownPage=address=>mails(address)[0].text.match(/\/booking\/with\/([A-Za-z0-9_-]{32})/)[1];
    await guest.goto(origin.origin+guestOnly);
    for(const address of [one,two,three])await expect(guest.getByText(address,{exact:true})).toBeVisible();
    await guest.goto(origin.origin+'/booking/with/'+ownPage(one));await expect(guest.getByRole('heading',{name:'You are in this meeting'})).toBeVisible();
    await expect(guest.getByRole('button',{name:'Cancel meeting'})).toHaveCount(0);
    for(const action of ['cancel','reschedule','people'])assert.equal((await visitor.post('/api/public/bookings/'+ownPage(one)+'/'+action,{data:action==='people'?{people:[later]}:action==='cancel'?{}:{startUtc:at(3,12)}})).status(),404,'Their link changes nothing for others');

    // A guest is already an attendee, even when adding people later through their receipt.
    const guestMailCount=mails(guestAddress).length;
    assert.equal((await visitor.post(path+'/people',{data:{people:[guestAddress.toUpperCase()]}})).status(),400);
    assert.equal(mails(guestAddress).length,guestMailCount);
    assert.equal((await db.query('SELECT email FROM booking_attendee WHERE booking_id=$1 AND email=$2',[created.id,guestAddress])).rowCount,0);
    assert.equal((await visitor.post(path+'/people',{data:{people:[one.toUpperCase()]}})).status(),400);

    // Moved: one more for each. Taken off, or gone by themselves: nothing more.
    await data(await visitor.post(path+'/reschedule',{data:{startUtc:at(3,12)}}));
    for(const address of [one,two,three])assert.equal(mails(address).length,2);
    await data(await visitor.delete(path+'/people',{data:{email:two}}));
    const threeLink=ownPage(three);await data(await visitor.delete('/api/public/brought/'+threeLink));
    assert.equal((await visitor.delete('/api/public/brought/'+threeLink)).status(),404);
    assert.equal((await visitor.post(path+'/people',{data:{people:[three]}})).status(),409,'Whoever left is not added again');
    await data(await visitor.post(path+'/people',{data:{people:[later]}}));
    assert.deepEqual([one,two,three,later].map(address=>mails(address).length),[2,2,2,1],'Only the new person hears of it');

    // A reminder goes to the guest and to everybody who still comes.
    const sent=[],send=SESv2Client.prototype.send,kept={NEANDER_EMAIL_FROM:process.env.NEANDER_EMAIL_FROM,AWS_SES_CONFIGURATION_SET:process.env.AWS_SES_CONFIGURATION_SET};
    Object.assign(process.env,{NEANDER_EMAIL_FROM:'daymark@example.invalid',AWS_SES_CONFIGURATION_SET:'fixture-config'});
    let refused=one;
    SESv2Client.prototype.send=async command=>{const to=command.input.Destination.ToAddresses[0];if(to===refused)throw Object.assign(new Error('Fictional refusal'),{$metadata:{httpStatusCode:429}});sent.push(to);return{MessageId:'fixture'}};
    try{
      const waiting=async()=>JSON.parse(provider.state.schedules.get((await db.query('SELECT schedule_name FROM meeting_reminder WHERE booking_id=$1 AND minutes=60',[created.id])).rows[0].schedule_name).Target.Input);
      const payload=await waiting();
      await handler(payload);assert.deepEqual(sent.sort(),[guestAddress,later].sort());
      assert.match((await (await owner.get('/dashboard/bookings/'+created.id)).text()).replaceAll('<!-- -->',''),/Not sent to somebody the guest brought yet/);
      refused='';sent.length=0;
      const retry=await waiting();await handler(retry);assert.deepEqual(sent,[one],'Another try is only for the one who got nothing');
      sent.length=0;await handler(retry);await handler(payload);assert.deepEqual(sent,[]);
    }finally{SESv2Client.prototype.send=send;for(const[key,value]of Object.entries(kept))if(value===undefined)delete process.env[key];else process.env[key]=value;}

    // Not more than five at once, nor ten over the whole life of a meeting.
    for(let index=0;index<6;index++){await data(await visitor.post(path+'/people',{data:{people:[email('cycle-'+index)]}}));await data(await visitor.delete(path+'/people',{data:{email:email('cycle-'+index)}}));}
    assert.equal((await visitor.post(path+'/people',{data:{people:[email('cycle-6')]}})).status(),409);assert.equal(mails(email('cycle-6')).length,0);

    assert.match((await data(await visitor.post(path+'/people',{data:{people:[guestAddress.toUpperCase()]}}),400)).error,/You are in this meeting already/);

    // A window gives the keyboard back to the button that opened it.
    await guest.goto(origin.origin+guestOnly);
    for(const name of ['Cancel meeting','Take off '+one]){
      const opener=guest.getByRole('button',{name});await opener.focus();await guest.keyboard.press('Enter');await expect(guest.getByRole('alertdialog')).toBeVisible();
      if(name==='Cancel meeting')await expect(guest.getByText('Only the host can read it.')).toBeVisible();
      await guest.keyboard.press('Escape');await expect(guest.getByRole('alertdialog')).toHaveCount(0);await expect(opener).toBeFocused();
    }

    // The reason is for the host alone, as the field says.
    const hostAddress=(await db.query('SELECT email FROM "user" WHERE id=$1',[host.id])).rows[0].email;
    await data(await visitor.post(path+'/cancel',{data:{reason:'Fictional private reason'}}));
    assert.match(mails(hostAddress).at(-1).text,/Reason: Fictional private reason/);
    const everything=async(id,addresses)=>(await db.query('SELECT recipient, subject, message, html_message, calendar_file FROM booking_email WHERE booking_id=$1 AND recipient=ANY($2)',[id,addresses])).rows;
    for(const mail of await everything(created.id,[guestAddress,one,two,three,later]))assert.ok(!JSON.stringify(mail).includes('private reason'),mail.recipient);
    assert.ok(!(await (await visitor.get('/booking/with/'+ownPage(one))).text()).includes('private reason'));
    assert.deepEqual([one,two,three,later].map(address=>mails(address).length),[3,2,2,2]);
    assert.match(mails(one).at(-1).text,/^Booking cancelled/);assert.equal(mails(email('cycle-0')).length,1);
    assert.equal((await visitor.post(path+'/people',{data:{people:[email('too-late')]}})).status(),409);

    // The host's reason is for the guest alone. A name never becomes a link.
    const other=email('bring-second'),brought=email('bring-reason'),second={...input(longEvent.slug,at(3,13),'bring-second'),name:'Win at evil-shop.example',people:[brought]};
    await data(await postBooking(second),202);const held=await data(await postBooking({...second,verificationCode:readCode(other)}),201);
    assert.match(mails(brought)[0].text,/Win at evil-shop\. example/);for(const mail of await everything(held.id,[brought,other,hostAddress]))assert.doesNotMatch(JSON.stringify(mail),/evil-shop\.example/,mail.recipient);

    // One guest uses up a tenth of what the host has for this, whatever stands after a plus, and is told who got nothing.
    const reserved=(await db.query("SELECT split_part(id,':',2) AS guest, id FROM booking_notification_reservation WHERE recipient=$1 AND id LIKE 'brought:%'",[brought])).rows[0];
    await db.query("INSERT INTO booking_notification_reservation (id,host_id,recipient,expires_at) SELECT 'brought:'||$1||':full-'||n,$2,'filler-'||n||'@example.invalid',(now() at time zone 'UTC')+interval '1 hour' FROM generate_series(1,19) n",[reserved.guest,host.id]);
    const unlucky=email('bring-unlucky'),secondPath='/api/public/bookings/'+held.confirmationToken;
    await data(await visitor.post(secondPath+'/people',{data:{people:[unlucky]}}));assert.equal(mails(unlucky).length,0);
    await guest.goto(origin.origin+'/booking/'+held.confirmationToken);
    await expect(guest.getByRole('listitem').filter({hasText:unlucky})).toContainText('Our latest email didn’t go out to them.');
    await expect(guest.getByRole('listitem').filter({hasText:brought})).not.toContainText('didn’t go out');
    const plus={...input(longEvent.slug,at(3,15),'bring-second'),email:other.replace('@','+more@'),people:[email('bring-plus')]};
    await data(await postBooking(plus),202);const more=await data(await postBooking({...plus,verificationCode:readCode(plus.email)}),201);assert.equal(mails(email('bring-plus')).length,0,'The same mailbox');
    const third={...input(longEvent.slug,at(3,11),'bring-third'),people:[email('bring-lucky')]};
    await data(await postBooking(third),202);const lucky=await data(await postBooking({...third,verificationCode:readCode(email('bring-third'))}),201);assert.equal(mails(email('bring-lucky')).length,1,'Other guests still can');
    await db.query("DELETE FROM booking_notification_reservation WHERE id LIKE '%:full-%'");
    await data(await owner.post(`/api/bookings/${held.id}/cancel`,{data:{reason:'Fictional host reason'}}));
    assert.match(mails(other).at(-1).text,/Reason: Fictional host reason/);assert.match(mails(brought).at(-1).text,/^Booking cancelled/);assert.doesNotMatch(mails(brought).at(-1).text,/Reason|host reason/);
    for(const booked of [more,lucky])await data(await visitor.post('/api/public/bookings/'+booked.confirmationToken+'/cancel',{data:{}}));

    // Booked alone and without a code: the code comes first, once somebody is added.
    const alone=await data(await postBooking({...input(longEvent.slug,at(3,11),'bring-alone')}),201),alonePath='/api/public/bookings/'+alone.confirmationToken+'/people',added=email('bring-after');
    assert.deepEqual(await data(await visitor.post(alonePath,{data:{people:[added]}}),202),{verificationRequired:true});
    assert.equal((await visitor.post(alonePath,{data:{people:[added],verificationCode:readCode(email('bring-alone'))==='000000'?'111111':'000000'}})).status(),422);assert.equal(mails(added).length,0);
    await data(await visitor.post(alonePath,{data:{people:[added],verificationCode:readCode(email('bring-alone'))}}));assert.equal(mails(added).length,1);
    await allow(false);assert.equal((await visitor.post(alonePath,{data:{people:[later]}})).status(),409);
    await data(await visitor.post('/api/public/bookings/'+alone.confirmationToken+'/cancel',{data:{}}));assert.equal(mails(added).length,2);
    // The whole suite runs inside one window of the host's code limit, so the codes of this check go again.
    await db.query('DELETE FROM verification WHERE NOT (id=ANY($1))',[codesBefore]);
  });

  await check('unknown-native-email-is-not-resent', async () => {
    const { verified } = await requestBookingProof(postBooking, input(defaultEvent.slug, at(2,9), 'unknown-mail'), readCode);
    assert.ok(verified);
    await provider.loseMailReplies();
    let unknown;
    try { unknown=await data(await postBooking(verified),201); }
    finally { await provider.restoreMail(); }
    const state=()=>db.query("SELECT status FROM booking_email WHERE booking_id=$1 AND audience='guest'",[unknown.id]);
    assert.equal((await state()).rows[0].status,'unknown');
    const count=()=>[...provider.state.deliveries.values()].filter(forBookingRecipient(email('unknown-mail'))).length;
    assert.equal(count(),1,'Real SES fixture accepted the request whose reply Toxiproxy cut');
    await restart();
    await owner.post('/api/settings/booking-emails');
    assert.equal((await state()).rows[0].status,'unknown');assert.equal(count(),1,'Unknown SES outcome must not be resent');
  });

  await check('booking-emails-calendar-download-access', async () => {
    const receipt = `${origin.origin}/booking/${emailed.confirmationToken}`;
    const ics = `/api/public/bookings/${emailed.confirmationToken}/calendar`;
    await guest.goto(receipt);
    const download = guest.getByRole('link', { name: 'Add to your calendar', exact: true });
    await tabTo(guest, download);
    const downloading = guest.waitForEvent('download');
    await guest.keyboard.press('Enter');
    assert.equal((await downloading).suggestedFilename(), 'meeting.ics');
    await fit(guest, 'calendar download receipt');
    await capture(guest, 'receipt-download-phone');
    await data(await visitor.post(`/api/public/bookings/${emailed.confirmationToken}/cancel`, { data: {} }));
    assert.equal((await visitor.get(ics)).status(), 404);
    await guest.reload();
    await expect(guest.getByText('Cancelled', { exact: true })).toBeVisible();
    await expect(download).toHaveCount(0);
    assert.deepEqual((await delivery()).map(({ kind, status }) => [kind, status]),
      [['confirmed', 'accepted'], ['rescheduled', 'accepted'], ['cancelled', 'accepted']]);
    const delivered = [...provider.state.deliveries.values()].filter(forBookingRecipient(email('mail')));
    assert.equal(delivered.length, 3);
    assert.ok(delivered.every(({ payload }) => payload.text.includes(receipt)));
    assert.match(delivered[1].payload.subject, /rescheduled/);
    assert.match(delivered[2].payload.subject, /cancelled/);
  });

  await check('google-calendar-conflict-checks', async () => {
    const denied = await authorize();
    await assertCallback(await callback(owner, { state: denied.searchParams.get('state'), error: 'access_denied' }), 'denied');
    assert.equal((await db.query('SELECT 1 FROM google_calendar_connection WHERE host_id=$1', [host.id])).rowCount, 0);

    const authorization = await authorize();
    const params = { state: authorization.searchParams.get('state'), code: provider.issueCode(authorization) };
    await assertCallback(await callback(other, params), 'invalid');
    await assertCallback(await callback(owner, params), 'connected');
    await assertCallback(await callback(owner, params), 'invalid');
    assert.equal(provider.state.exchanged, 1);
    const connector = (await db.query('SELECT * FROM google_calendar_connection WHERE host_id=$1', [host.id])).rows[0];
    assert.ok(connector.refresh_cipher && !connector.refresh_cipher.includes('fixture-refresh'));
    await restart();
    await desktop.goto(`${origin.origin}/settings/calendar`);
    await expect(desktop.getByText('Connected', { exact: true })).toBeVisible();
    await capture(desktop, 'calendar-connected-desktop');
    assert.equal((await other.delete('/api/settings/google-calendar')).status(), 204);
    assert.equal((await visitor.delete('/api/settings/google-calendar', { headers: originHeader })).status(), 401);

    const today = at(2).slice(0, 10);
    const before = provider.state.busyRequests.length;
    provider.state.busy = [busy(at(2, 9))];
    const month = await data(await visitor.get('/api/public/availability', {
      params: { username, eventSlug: defaultEvent.slug, month: today.slice(0, 7), tz: 'UTC' },
    }));
    assert.equal(provider.state.busyRequests.length - before, 1);
    assert.equal(month.days[today].includes(at(2, 9)), false);
    assert.ok(month.days[today].includes(at(2, 11)));
    assert.doesNotMatch(JSON.stringify(month), /private-provider-address|Private provider fixture/);
    provider.state.busy = [];
    assert.ok((await data(await availability(defaultEvent.slug, { date: today }))).slots.includes(at(2, 10)));
    provider.state.busy = [busy(at(2, 10))];
    assert.equal((await book(defaultEvent.slug, at(2, 10), 'stale')).status(), 409);
    const existing = await data(await book(defaultEvent.slug, at(2, 11), 'calendar-existing'), 201);
    const changed = await visitor.post(`/api/public/bookings/${existing.confirmationToken}/reschedule`, { data: { startUtc: at(2, 10) } });
    assert.equal(changed.status(), 409);
    assert.equal((await db.query("SELECT start_utc AT TIME ZONE 'UTC' AS start_utc FROM booking WHERE id=$1", [existing.id])).rows[0].start_utc.toISOString(), at(2, 11));

    const link = await data(await owner.post('/api/booking-links', {
      data: { kind: 'one_off', name: 'One-off review', durationMinutes: 30, proposedStarts: [at(3, 10), at(3, 11)] },
    }), 201);
    provider.state.busy = [busy(at(3, 10))];
    const linkAvailability = await data(await visitor.get(`/api/public/booking-links/${link.token}/availability`, { params: { date: at(3).slice(0, 10), tz: 'UTC' } }));
    assert.deepEqual(linkAvailability.slots, [at(3, 11)]);
    provider.state.busy = [busy(at(3, 11))];
    const postLink = data => visitor.post(`/api/public/booking-links/${link.token}`, { data });
    const details = { name: 'Morgan Ellis', email: email('stale'), timezone: 'UTC', startUtc: at(3, 11), answers: [] };
    assert.equal((await bookWithProof(postLink, details, readCode)).status(), 409);
    assert.equal((await db.query('SELECT status FROM booking_link WHERE id=$1', [link.id])).rows[0].status, 'active');

    const poll = await data(await owner.post('/api/polls', {
      data: { title: 'Planning window', durationMinutes: 30, showVotes: false, options: [at(4, 9), at(4, 10)] },
    }), 201);
    provider.state.busy = [busy(at(4, 9))];
    assert.equal((await owner.post(`/api/polls/${poll.id}/book`, { data: { startUtc: at(4, 9) } })).status(), 409);
    assert.equal((await db.query('SELECT status FROM poll WHERE id=$1', [poll.id])).rows[0].status, 'open');
    provider.state.busy = [];
    const finalized = await data(await owner.post(`/api/polls/${poll.id}/book`, { data: { startUtc: at(4, 9) } }), 201);
    const resultMail = [...provider.state.deliveries.values()].find(({ payload }) => payload.subject === 'Booking confirmed: Planning window');
    assert.ok(resultMail.payload.text.includes(`/polls/${poll.token}`));
    assert.ok(!resultMail.payload.text.includes(finalized.confirmationToken));
    assert.ok(resultMail.payload.html.includes(`href="${origin.origin}/polls/${poll.token}"`));
    assert.ok(!resultMail.payload.html.includes(finalized.confirmationToken));
  });

  await check('public-booking-proof-and-calendar-lock-isolation', async () => {
    const startUtc = at(3, 16);
    const link = await data(await owner.post('/api/booking-links', {
      data: { kind: 'event_type' },
    }), 201);
    const postLink = data => visitor.post(`/api/public/booking-links/${link.token}`, { data, timeout: 2_500 });
    const direct = input(defaultEvent.slug, startUtc, 'calendar-direct');
    const linked = { name: direct.name, email: email('calendar-link'), timezone: direct.timezone, startUtc, answers: [] };
    const { verified: directVerified } = await requestBookingProof(postBooking, direct, readCode);
    const { verified: linkVerified } = await requestBookingProof(postLink, linked, readCode);
    assert.ok(directVerified && linkVerified, 'Both invitees have valid proofs for the same host and slot');

    const providerEntered = Promise.withResolvers();
    const releaseProvider = Promise.withResolvers();
    let heldRequests = 0;
    provider.state.beforeBusyResponse = ({ timeMin }) => {
      if (timeMin !== startUtc) return;
      if (++heldRequests === 2) providerEntered.resolve();
      return releaseProvider.promise;
    };
    const writes = Promise.all([postBooking(directVerified), postLink(linkVerified)]);
    writes.catch(() => {}); // The request deadline can fire before the provider gate is reached.
    try {
      await Promise.race([providerEntered.promise, delay(2_000).then(() => {
        throw new Error('Both verified submissions should reach Google without waiting for the host lock');
      })]);
      const newRecipient = { ...direct, email: email('calendar-pending') };
      const [directProof, linkProof, invalidProof, unrelatedHost] = await Promise.all([
        visitor.post('/api/public/bookings', { data: newRecipient, timeout: 2_000 }),
        postLink(linked),
        postLink({ ...linked, verificationCode: directVerified.verificationCode }),
        other.get('/api/me', { timeout: 2_000 }),
      ]);
      await data(directProof, 202);
      assert.ok(readCode(newRecipient.email), 'The new recipient received proof while Google was pending');
      await data(linkProof, 202);
      assert.equal(invalidProof.status(), 422, 'A proof for another mailbox is rejected before the provider wait');
      await data(unrelatedHost, 200);
      assert.equal(heldRequests, 2, 'Proof requests should finish without calling Google');
    } finally {
      releaseProvider.resolve();
      delete provider.state.beforeBusyResponse;
      await writes.catch(() => {});
    }
    const results = await writes;
    assert.deepEqual(results.map(result => result.status()).sort(), [201, 409]);
    const count = await db.query('SELECT count(*)::int AS count FROM booking WHERE host_id=$1 AND start_utc=$2', [host.id, startUtc]);
    assert.equal(count.rows[0].count, 1, 'The host transaction still protects the slot across both public routes');
    const created = await results.find(result => result.status() === 201).json();
    await data(await visitor.post(`/api/public/bookings/${created.confirmationToken}/cancel`, { data: {} }));

    const retry = results[0].status() === 409
      ? () => postBooking(directVerified)
      : () => postLink(linkVerified);
    const snapshotEntered = Promise.withResolvers();
    const releaseSnapshot = Promise.withResolvers();
    provider.state.beforeBusyResponse = ({ timeMin }) => {
      if (timeMin !== startUtc) return;
      snapshotEntered.resolve();
      return releaseSnapshot.promise;
    };
    const stale = retry();
    stale.catch(() => {});
    try {
      await Promise.race([snapshotEntered.promise, delay(2_000).then(() => {
        throw new Error('The retry should request a new calendar snapshot');
      })]);
      assert.equal((await owner.delete('/api/settings/google-calendar', { timeout: 2_000 })).status(), 204);
    } finally {
      releaseSnapshot.resolve();
      delete provider.state.beforeBusyResponse;
      await stale.catch(() => {});
    }
    assert.equal((await stale).status(), 503, 'A calendar disconnected during the read invalidates the snapshot');
    const authorization = await authorize();
    await assertCallback(await callback(owner, { state: authorization.searchParams.get('state'), code: provider.issueCode(authorization) }), 'connected');
    const retried = await data(await retry(), 201);
    await data(await visitor.post(`/api/public/bookings/${retried.confirmationToken}/cancel`, { data: {} }));
  });

  await check('google-calendar-conflict-checks-access', async () => {
    provider.state.calendar = 'outage';
    await guest.goto(`${origin.origin}/${username}/${defaultEvent.slug}`);
    await expect(guest.getByText(/host’s calendar is temporarily unavailable/i)).toBeVisible();
    await expect(guest.getByText(/No free days this month/)).toHaveCount(0);
    assert.equal((await book(defaultEvent.slug, at(2, 15), 'outage')).status(), 503);
    await fit(guest, 'calendar service outage');
    await capture(guest, 'calendar-outage-phone');
    const retry = guest.getByRole('button', { name: 'Try again' });
    await tabTo(guest, retry);
    provider.state.calendar = 'ok';
    await guest.keyboard.press('Enter');
    await expect(retry).toHaveCount(0);

    // Finish the UI's month/day requests before testing one explicit token refresh.
    await guest.waitForLoadState('networkidle');
    await guest.goto('about:blank');
    const refreshed = provider.state.refreshed;

    await db.query("UPDATE google_calendar_connection SET access_expires_at=NOW()-interval '5 minutes' WHERE host_id=$1", [host.id]);
    assert.equal((await availability(defaultEvent.slug)).status(), 200);
    assert.equal(provider.state.refreshed, refreshed + 1);
    provider.state.revoked = true;
    await db.query("UPDATE google_calendar_connection SET access_expires_at=NOW()-interval '5 minutes' WHERE host_id=$1", [host.id]);
    assert.equal((await availability(defaultEvent.slug)).status(), 503);
    assert.equal(provider.state.refreshed, refreshed + 2);
    await editor.goto(`${origin.origin}/settings/calendar`);
    await expect(editor.getByText('Google no longer lets this app in. Connect again, or nobody can book.', { exact: true })).toBeVisible();
    const reconnect = editor.getByRole('button', { name: 'Connect again', exact: true });
    await tabTo(editor, reconnect);
    await expect(reconnect).toBeFocused();
    await fit(editor, 'calendar reconnect settings');
    await capture(editor, 'calendar-reconnect-phone');
    provider.state.revoked = false;
    const authorization = await authorize();
    await assertCallback(await callback(owner, { state: authorization.searchParams.get('state'), code: provider.issueCode(authorization) }), 'connected');
    assert.equal((await availability(defaultEvent.slug)).status(), 200);
    await editor.reload();
    const disconnect = editor.getByRole('button', { name: 'Disconnect', exact: true });
    await tabTo(editor, disconnect);
    await editor.keyboard.press('Enter');
    const question = editor.getByRole('alertdialog', { name: 'Disconnect Google Calendar?', exact: true });
    await tabTo(editor, question.getByRole('button', { name: 'Disconnect', exact: true }));
    await editor.keyboard.press('Enter');
    await expect(editor.getByText('Google Calendar is disconnected.', { exact: true })).toBeVisible();
    await expect(editor.getByRole('button', { name: 'Connect', exact: true })).toBeVisible();
    assert.equal((await db.query('SELECT 1 FROM google_calendar_connection WHERE host_id=$1', [host.id])).rowCount, 0);
  });

  await check('booking-receipt-after-scheduler-rejection', async () => {
    // At the end of the suite, replace the Scheduler endpoint while keeping the SES fixture healthy.
    const providerCode = 'ValidationException';
    const requestId = 'fixture-create-schedule-rejection';
    const schedulerCalls = [];
    const scheduler = createServer((request, response) => {
      schedulerCalls.push([request.method, request.url]);
      request.resume();
      response.writeHead(400, {
        'Content-Type': 'application/json',
        'x-amzn-requestid': requestId,
      });
      response.end(JSON.stringify({ __type: providerCode, message: 'Fictional Scheduler rejection' }));
    });
    await stopApp();
    scheduler.listen(0, '127.0.0.1');
    await once(scheduler, 'listening');
    try {
      const hostname = new URL(provider.origin).hostname;
      await startApp(databaseUrl, `http://${hostname}:${scheduler.address().port}`);
      const label = 'scheduler-rejected';
      const created = await data(await book(defaultEvent.slug, at(4, 14), label), 201);
      const { rows: reminders } = await db.query(
        'SELECT status, schedule_name FROM meeting_reminder WHERE booking_id=$1 ORDER BY minutes DESC', [created.id],
      );
      assert.deepEqual(reminders.map(({ status }) => status), ['failed', 'failed']);
      assert.deepEqual(schedulerCalls.toSorted(), reminders.map(({ schedule_name }) => ['POST', `/scheduler/schedules/${schedule_name}`]).sort());

      const { stdout, stderr } = await exec('docker', ['logs', name]);
      const warning = stderr.match(/Booking reminder Scheduler operation failed \{[^}]*\}/)?.[0];
      assert.ok(warning, 'Expected the server to warn about the Scheduler rejection');
      assert.ok(warning.includes("operation: 'CreateSchedule'"), 'Scheduler warning omitted the create operation');
      assert.ok(warning.includes(`code: '${providerCode}'`), 'Scheduler warning omitted the provider code');
      assert.ok(warning.includes(`requestId: '${requestId}'`), 'Scheduler warning omitted the provider request ID');
      const serverLogs = stdout + stderr;
      assert.ok(!serverLogs.includes(email(label)), 'Server logs exposed the fixture recipient');
      assert.ok(!serverLogs.includes(created.confirmationToken), 'Server logs exposed the fixture confirmation token');

      const receipt = `${origin.origin}/booking/${created.confirmationToken}`;
      const confirmation = [...provider.state.deliveries.values()].filter(forBookingRecipient(email(label)));
      assert.equal(confirmation.length, 1);
      assert.match(confirmation[0].payload.subject, /Booking confirmed/i);
      assert.ok(confirmation[0].payload.text.includes(receipt));
      assert.equal((await guest.goto(receipt)).status(), 200);
      await expect(guest.getByText('Confirmed', { exact: true })).toBeVisible();
      await expect(guest.getByText('We emailed these details to ' + email(label))).toBeVisible();
      await expect(guest.getByText('You may not get a reminder, so add the meeting to your calendar.')).toBeVisible();
    } finally {
      await new Promise(resolve => scheduler.close(resolve));
    }
  });

  assert.deepEqual(pageErrors, []);
} catch (error) {
  console.error(error);
  if (running) {
    const logs = await exec('docker', ['logs', '--tail', '120', name]).catch(() => null);
    console.error(logs?.stdout, logs?.stderr);
  }
  throw error;
} finally {
  await writeFile(join(evidence, 'report.json'), JSON.stringify({ checks, viewport_measurements: measurements, page_errors: pageErrors }, null, 2)+'\n');
  for (const context of [owner, other, visitor]) await context?.dispose();
  for (const id of hosts) await db.query('DELETE FROM "user" WHERE id=$1', [id]);
  await db.end();
  if (browser) await browser.close();
  if (running) await exec('docker', ['rm', '--force', name]).catch(() => {});
  await provider.close();
  await authFixture?.close();
  await rm(directory, { recursive: true, force: true });
}
