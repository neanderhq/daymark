// Runs only against the disposable database explicitly provided to the checker.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { chromium, expect as playwrightExpect } from '@playwright/test';
import { Client } from 'pg';
import { DEMO_EMAIL, DEMO_HOST_ID, futureWeekday, seed } from '../.neander/seed.mjs';
import { publicJsonLimits } from '../server/public-json-body.ts';
import { addPerson, startAuthEmulator, nativeLogin } from './test-native-auth.mjs';
import { controlledProviders } from './test-milestone-providers.mjs';
import { bookWithProof, readSharedVerificationCode, requestBookingProof, shareVerificationCode } from './booking-verification-fixture.mjs';

// A busy machine may need longer than the default five seconds.
const expect = playwrightExpect.configure({ timeout: 20_000 });

const exec = promisify(execFile);
const image = process.env.NEANDER_TEMPLATE_IMAGE;
const databaseUrl = process.env.NEANDER_TEMPLATE_TEST_DATABASE_URL;
assert.ok(image, 'NEANDER_TEMPLATE_IMAGE must identify the built image');
assert.ok(databaseUrl, 'An explicitly disposable NEANDER_TEMPLATE_TEST_DATABASE_URL is required');
assert.equal(process.env.DATABASE_URL, databaseUrl, 'Refusing to verify a different database');
const origin = new URL(process.env.DAYMARK_APP_URL);
assert.ok(['127.0.0.1', 'localhost'].includes(origin.hostname), 'Only local verification origins are allowed');
assert.equal(origin.protocol, 'http:');
const password = 'Fixture-only-' + randomUUID();
let authFixture, provider;
const name = `calendly-template-check-${randomUUID().slice(0, 12)}`;
const directory = await mkdtemp(join(tmpdir(), 'calendly-template-'));
const environmentPath = join(directory, 'environment');
const runtimeDatabase = new URL(databaseUrl);
if (process.platform === 'darwin' && ['127.0.0.1', 'localhost'].includes(runtimeDatabase.hostname)) runtimeDatabase.hostname = 'host.docker.internal';
const environment = {
  DATABASE_URL: runtimeDatabase.href,
  DAYMARK_APP_URL: origin.origin,
  DAYMARK_APP_SECRET: process.env.DAYMARK_APP_SECRET,
  PORT: process.platform === 'linux' ? origin.port || '80' : '8080',
};

let browser;
const db = new Client({ connectionString: databaseUrl });
let connected = false;
async function ready() {
  for (let attempt = 0; attempt < 120; attempt++) {
    try { if ((await fetch(`${origin.origin}/api/health`)).ok) return; } catch {}
    await delay(500);
  }
  throw new Error('Built image did not become ready within 60 seconds');
}
async function json(response, status = 200) {
  assert.equal(response.status(), status, await response.text());
  return response.json();
}

const inviteAndJoin = (context, link, person) => nativeLogin(context, origin.origin, { ...person, invitation: new URL(link).hash.slice('#token='.length) });

async function checkPublicJsonLimits() {
  const token = 'a'.repeat(32);
  const routes = [
    ['/api/public/bookings', publicJsonLimits.booking],
    [`/api/public/booking-links/${token}`, publicJsonLimits.booking],
    [`/api/public/polls/${token}/vote`, publicJsonLimits.vote],
    [`/api/public/polls/${token}/vote/request`, publicJsonLimits.voteCodeRequest],
    [`/api/public/bookings/${token}/cancel`, publicJsonLimits.cancellation],
    [`/api/public/bookings/${token}/reschedule`, publicJsonLimits.reschedule],
  ];
  for (const [path, limit] of routes) {
    // An incomplete JSON object crosses the byte limit in a streamed request.
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(limit).fill(0x20));
        controller.enqueue(Uint8Array.of(0x7b));
        controller.close();
      },
    });
    const request = new Request(new URL(path, origin), {
      method: 'POST', headers: { 'content-type': 'application/json', origin: origin.origin }, body, duplex: 'half',
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(request.headers.has('content-length'), false);
    const response = await fetch(request);
    assert.equal(response.status, 413, path);
    assert.deepEqual(await response.json(), { error: 'Request body is too large.' }, path);
  }
}

/** An account whose person is in the app already, as after an update from an older version. */
async function createPerson(credentials) {
  const account = await authFixture.auth.createUser({ email: credentials.email, password, emailVerified: true });
  await addPerson(account.uid, credentials);
  return account;
}

async function checkSignOutDuringFirstSignIn() {
  const credentials = { email: 'first-sign-in-logout@example.invalid', password };
  await createPerson(credentials);
  const context = await browser.newContext();
  const otherDevice = await browser.newContext();
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  try {
    await nativeLogin(otherDevice.request, origin.origin, credentials);
    await context.addInitScript(() => Object.defineProperty(window, 'localStorage', {
      get() { throw new DOMException('Storage disabled for the fixture', 'SecurityError'); },
    }));
    const first = await context.newPage();
    const pending = await context.newPage();
    const path = '**/api/auth/managed';
    await pending.route(path, async route => {
      if (route.request().method() === 'POST') {
        held.resolve(route.request().postDataJSON().browserId);
        await release.promise;
      }
      await route.continue();
    });
    await Promise.all([first.goto(origin.origin + '/login'), pending.goto(origin.origin + '/login')]);
    for (const page of [first, pending]) {
      await page.getByLabel('Email address').fill(credentials.email);
      await page.getByLabel('Password', { exact: true }).fill(password);
    }
    await pending.getByRole('button', { name: 'Sign in', exact: true }).click();
    const browserId = await Promise.race([
      held.promise, delay(10_000, undefined, { ref: false }).then(() => assert.fail('The pending sign-in did not reach its exchange')),
    ]);
    assert.ok(browserId);
    const firstExchange = first.waitForRequest(request => request.url().endsWith('/api/auth/managed') && request.method() === 'POST');
    await first.getByRole('button', { name: 'Sign in', exact: true }).click();
    assert.equal((await firstExchange).postDataJSON().browserId, browserId);
    await first.getByRole('button', { name: /^User menu for/ }).click();
    await first.getByRole('menuitem', { name: 'Sign out', exact: true }).click();
    await expect(first).toHaveURL(origin.origin + '/login');
    release.resolve();
    await expect(pending.getByText('This device signed out. Sign in again.')).toBeVisible();
    assert.equal((await context.request.get(origin.origin + '/api/me')).status(), 401);
    assert.equal((await otherDevice.request.get(origin.origin + '/api/me')).status(), 200);
    await first.getByLabel('Email address').fill(credentials.email);
    await first.getByLabel('Password', { exact: true }).fill(password);
    const nextLogin = first.waitForResponse(response=>response.url().endsWith('/api/auth/managed') && response.request().method()==='POST');
    await first.getByRole('button', { name: 'Sign in', exact: true }).click();
    assert.equal((await nextLogin).status(),200,'Fresh native sign-in completes after logout without a retry');
    assert.equal((await context.request.get(origin.origin + '/api/me')).status(),200);
  } finally {
    release.resolve();
    await context.close();
    await otherDevice.close();
  }
}

async function checkBrowserLogoutGeneration() {
  const credentials = { email: 'browser-logout-generation@example.invalid', password, browserId: randomUUID() };
  const account = await createPerson(credentials);
  const original = await browser.newContext();
  let fresh, previous;
  try {
    await nativeLogin(original.request, origin.origin, credentials);
    const predecessor = await original.storageState();
    await nativeLogin(original.request, origin.origin, credentials);
    const tenant=authFixture.environment.NEANDER_AUTH_TENANT_ID;
    const cookieName='daymark.'+tenant+'.session';
    const originalSession=predecessor.cookies.find(cookie=>cookie.name===cookieName);
    const rotatedSession=(await original.cookies()).find(cookie=>cookie.name===cookieName);
    assert.ok(originalSession && rotatedSession);
    assert.notEqual(rotatedSession.value,originalSession.value,'This fixture must keep a genuinely rotated predecessor');
    const predecessorId=createHash('sha256').update(originalSession.value).digest('hex');
    const recoveryIdentifier='daymark.session-issuance:recovery:'+JSON.stringify([tenant,account.uid,predecessorId]);
    assert.equal((await db.query('select id from verification where identifier=$1',[recoveryIdentifier])).rowCount,1);
    await delay(1100);
    await authFixture.auth.revokeRefreshTokens(account.uid);
    await delay(1100);

    fresh = await browser.newContext({ storageState: predecessor });
    previous = await browser.newContext({ storageState: predecessor });
    await nativeLogin({
      get: fresh.request.get.bind(fresh.request),
      async post(url, options) {
        assert.equal((await previous.request.delete(origin.origin + '/api/auth/managed', { headers: { origin: origin.origin } })).status(), 200);
        return fresh.request.post(url, options);
      },
    }, origin.origin, credentials);
    assert.equal((await previous.request.delete(origin.origin + '/api/auth/managed', { headers: { origin: origin.origin } })).status(), 200);
    assert.equal((await fresh.request.get(origin.origin + '/api/me')).status(), 200);
  } finally {
    await fresh?.close();
    await previous?.close();
    await original.close();
  }
}

async function checkLogoutThroughAnotherBrowserLease() {
  const credentials = { email: 'parallel-browser-logout@example.invalid', password, browserId: randomUUID() };
  await createPerson(credentials);
  const previousChain = await browser.newContext();
  const logoutChain = await browser.newContext();
  let rotated, stale;
  try {
    await nativeLogin(previousChain.request, origin.origin, credentials);
    const predecessor = await previousChain.storageState();
    await nativeLogin(previousChain.request, origin.origin, credentials);
    await nativeLogin(logoutChain.request, origin.origin, credentials);
    const signOut = context => context.request.delete(origin.origin + '/api/auth/managed', { headers: { origin: origin.origin } });
    assert.equal((await signOut(logoutChain)).status(),200);
    assert.equal((await previousChain.request.get(origin.origin + '/api/me')).status(),401);
    await delay(1_100);
    rotated = await browser.newContext({ storageState: predecessor });
    stale = await browser.newContext({ storageState: predecessor });
    await nativeLogin(rotated.request, origin.origin, { ...credentials, browserId: randomUUID() });
    assert.equal((await signOut(stale)).status(),200);
    assert.equal((await rotated.request.get(origin.origin + '/api/me')).status(),200,
      'An old predecessor must stop at a logout boundary set through another browser lease');
  } finally {
    await stale?.close();
    await rotated?.close();
    await previousChain.close();
    await logoutChain.close();
  }
}

async function checkExpiredDeviceConfirmation() {
  const credentials={email:'expired-device-confirmation@example.invalid',password};
  const account=await createPerson(credentials);
  const devices=[];
  let context;
  try {
    for(let count=0;count<5;count++){
      const device=await browser.newContext();
      devices.push(device);
      await nativeLogin(device.request,origin.origin,credentials);
    }
    context=await browser.newContext();
    const page=await context.newPage();
    const login=async()=>{
      await page.getByLabel('Email address').fill(credentials.email);
      await page.getByLabel('Password', { exact: true }).fill(password);
      await page.getByRole('button',{name:'Sign in',exact:true}).click();
    };
    await page.goto(origin.origin+'/login');
    await login();
    const replace=page.getByRole('button',{name:'Replace oldest session',exact:true});
    await expect(replace).toBeVisible();
    const path='**/api/auth/managed';
    await page.route(path,route=>route.request().method()==='POST'?route.abort('failed'):route.continue());
    const attempted=page.waitForRequest(req=>req.method()==='POST'&&req.url().endsWith('/api/auth/managed'));
    await replace.click();
    const deviceRecoveryId=(await attempted).postDataJSON().deviceRecoveryId;
    assert.ok(deviceRecoveryId);
    await expect(page.getByText('Sign-in could not complete. Try again shortly.',{exact:true})).toBeVisible();
    const savedConfirmation=()=>page.evaluate(()=>JSON.parse(sessionStorage.getItem('daymark.confirmed-device-replacement')??'null')?.id);
    assert.equal(await savedConfirmation(),deviceRecoveryId);
    const expired=await db.query("UPDATE verification SET expires_at=(now() AT TIME ZONE 'UTC')-interval '1 second' WHERE id=$1",
      ['daymark.session-issuance:confirmation:'+createHash('sha256').update(deviceRecoveryId).digest('hex')]);
    assert.equal(expired.rowCount,1);
    await db.query('DELETE FROM session WHERE id=(SELECT id FROM session WHERE user_id=$1 ORDER BY updated_at,id LIMIT 1)',[account.uid]);
    await page.unroute(path);
    await page.reload();
    assert.equal(await savedConfirmation(),deviceRecoveryId);
    const exchange=page.waitForResponse(response=>response.request().method()==='POST'&&response.url().endsWith('/api/auth/managed'));
    await login();
    const response=await exchange;
    assert.equal(response.request().postDataJSON().deviceRecoveryId,deviceRecoveryId);
    assert.equal(response.status(),401,await response.text());
    await expect(page.getByText('This device confirmation expired. Sign in again.',{exact:true})).toBeVisible();
    assert.equal(await savedConfirmation(),undefined);
    await page.getByRole('button',{name:'Sign in',exact:true}).click();
    await page.waitForURL('**/dashboard');
    assert.equal((await context.request.get(origin.origin+'/api/me')).status(),200);
  } finally {
    await context?.close();
    await Promise.all(devices.map(device=>device.close()));
  }
}

async function checkSessionDuringCalendarDisconnect() {
  const credentials={email:'calendar-session-order@example.invalid',password};
  const host=await createPerson(credentials);
  const device=await browser.newContext();
  try {
    await nativeLogin(device.request,origin.origin,credentials);
    const predecessorState=await device.storageState();
    const original=(await device.cookies(origin.origin)).find(cookie=>cookie.name.endsWith('.session'));
    assert.ok(original);
    const sessionId=createHash('sha256').update(original.value).digest('hex');
    await db.query(`INSERT INTO google_calendar_request(host_id,session_id,state_hash,verifier_cipher,expires_at)
      VALUES($1,$2,'fixture-state','fixture-verifier',now()+interval '5 minutes')`,[host.uid,sessionId]);
    await db.query(`INSERT INTO google_calendar_connection(host_id,id,access_cipher,refresh_cipher,access_expires_at)
      VALUES($1,$2,'fixture-access','fixture-refresh',now()+interval '5 minutes')`,[host.uid,randomUUID()]);
    const waitingForHost = async count => {
      const deadline=Date.now()+5000;
      while(Date.now()<deadline){
        await db.query('SELECT pg_stat_clear_snapshot()');
        const {rows:[row]}=await db.query(`SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname=current_database() AND wait_event_type='Lock'
            AND query LIKE '%from "user"%for no key update%'`);
        if(row.waiting>=count)return;
        await delay(25);
      }
      assert.fail('Expected the calendar and session operations to serialize on the host');
    };
    let logoutCalendar, signIn;
    await db.query('BEGIN');
    try {
      await db.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE',[host.uid]);
      logoutCalendar=device.request.delete(origin.origin+'/api/settings/google-calendar',{headers:{origin:origin.origin},timeout:10000});
      await waitingForHost(1);
      signIn=nativeLogin(device.request,origin.origin,credentials);
      await waitingForHost(2);
      await db.query('SELECT host_id FROM google_calendar_request WHERE host_id=$1 FOR UPDATE NOWAIT',[host.uid]);
    } finally {
      await db.query('COMMIT');
      const [disconnected]=await Promise.all([logoutCalendar,signIn]);
      if(disconnected)assert.equal(disconnected.status(),204);
    }
    assert.equal((await device.request.get(origin.origin+'/api/me')).status(),200);
    assert.equal((await db.query('SELECT id FROM session WHERE id=$1',[sessionId])).rowCount,0);
    assert.equal((await db.query('SELECT host_id FROM google_calendar_connection WHERE host_id=$1',[host.uid])).rowCount,0);
    assert.equal((await db.query('SELECT host_id FROM google_calendar_request WHERE host_id=$1',[host.uid])).rowCount,0);
    await nativeLogin(device.request,origin.origin,credentials);
    assert.equal((await device.request.get(origin.origin+'/api/me')).status(),200);
    const predecessor=await browser.newContext({storageState:predecessorState});
    try {
      const signedOut=await predecessor.request.delete(origin.origin+'/api/auth/managed',{headers:{origin:origin.origin}});
      assert.equal(signedOut.status(),200,await signedOut.text());
      assert.equal((await device.request.get(origin.origin+'/api/me')).status(),401,'Logout with the original cookie revokes the current lease after two rotations');
    } finally {
      await predecessor.close();
    }
  } finally {
    await device.close();
  }
}

async function checkBookingDuringRename(visitor, booking, replacement) {
  const post = data => visitor.post(`${origin.origin}/api/public/bookings`, { data, timeout: 20_000 });
  const { verified } = await requestBookingProof(post, booking, email => readSharedVerificationCode(directory, email));
  assert.ok(verified, 'The fixture recipient received proof before the locked write');
  const counts = () => db.query(`SELECT
    (SELECT count(*) FROM booking WHERE host_id=$1) AS bookings,
    (SELECT count(*) FROM contact WHERE host_id=$1) AS contacts,
    (SELECT count(*) FROM booking_email JOIN booking ON booking.id=booking_email.booking_id
      WHERE booking.host_id=$1) AS outbox`, [DEMO_HOST_ID]);
  const before = (await counts()).rows;
  let response;
  await db.query('BEGIN');
  try {
    await db.query('UPDATE "user" SET username=$1 WHERE id=$2', [replacement, DEMO_HOST_ID]);
    // The anonymous lookup sees the old committed name. The booking writer must
    // wait behind this transaction's host-row lock before it can recheck the link.
    response = post(verified);
    const remaining = Date.now() + 10_000;
    let waiting = false;
    while (Date.now() < remaining) {
      await db.query('SELECT pg_stat_clear_snapshot()');
      const result = await db.query(`SELECT true FROM pg_stat_activity
        WHERE datname=current_database() AND $1::int = ANY(pg_blocking_pids(pid))
          AND query ILIKE '%for no key update%'`, [db.processID]);
      if (result.rowCount) {
        waiting = true;
        break;
      }
      await delay(50);
    }
    assert.ok(waiting, 'The booking resolved its old URL and reached the locked write');
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    await response?.catch(() => {});
    throw error;
  }
  await json(await response, 410);
  assert.deepEqual((await counts()).rows, before);
}

try {
  authFixture = await startAuthEmulator();
  provider = await controlledProviders({ onMail: payload => shareVerificationCode(directory, payload) });
  Object.assign(environment, authFixture.runtimeEnvironment, {
    DAYMARK_TEST_SES_ORIGIN: provider.mailOrigin,
    AWS_REGION: 'ap-south-1', AWS_ACCESS_KEY_ID: 'fixture-daymark', AWS_SECRET_ACCESS_KEY: 'fictional-test-secret-only',
    NEANDER_EMAIL_FROM: 'daymark@example.invalid', AWS_SES_CONFIGURATION_SET: 'fixture-config',
  });
  await authFixture.auth.createUser({ uid: DEMO_HOST_ID, email: DEMO_EMAIL, password, emailVerified: true });
  await writeFile(environmentPath, Object.entries(environment).map(([key, value]) => `${key}=${value}`).join('\n') + '\n', {mode:0o600});
  const networking = process.platform === 'linux' ? ['--network', 'host'] : ['--publish', `127.0.0.1:${origin.port || 80}:8080`];
  await exec('docker', ['run', '--detach', '--name', name, '--env-file', environmentPath, ...networking, image], { timeout: 60000 });
  await ready();
  await checkPublicJsonLimits();
  await exec('python3', ['scripts/test_entrypoint.py'], { timeout: 60000 });
  await exec('python3', ['scripts/smoke.py', origin.origin], { timeout: 60000 });
  await db.connect(); connected = true;
  assert.deepEqual(await seed({ databaseUrl }), { created: false });
  assert.equal((await db.query('SELECT count(*)::int AS count FROM contact WHERE host_id=$1', [DEMO_HOST_ID])).rows[0].count, 3);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM booking WHERE host_id=$1', [DEMO_HOST_ID])).rows[0].count, 3);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM booking WHERE host_id=$1 AND EXTRACT(HOUR FROM start_utc)=10', [DEMO_HOST_ID])).rows[0].count, 3, 'Fixture dates must stay at 10:00 UTC regardless of operator timezone');
  assert.equal((await db.query('SELECT count(*)::int AS count FROM poll_vote')).rows[0].count, 1);
  await exec('pnpm', ['exec', 'playwright', 'install', ...(process.platform === 'linux' ? ['--with-deps'] : []), 'chromium'], { timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 }, timezoneId: 'UTC', extraHTTPHeaders: { origin: origin.origin } });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  const anonymous = await browser.newContext();
  assert.equal((await anonymous.request.get(`${origin.origin}/api/contacts`)).status(), 401);
  const publicPage = await anonymous.newPage();
  await publicPage.goto(`${origin.origin}/maya-chen/discovery-call`);
  await expect(publicPage.getByRole('heading', { name: 'Discovery call' })).toBeVisible();
  // Nobody has set this copy up. The sample host then gets a workspace, as every account of an older version does.
  await page.goto(`${origin.origin}/login`);
  await expect(page).toHaveURL(`${origin.origin}/setup`);
  await db.query('INSERT INTO workspace (id,name) VALUES ($1,$2)', [DEMO_HOST_ID, 'Fernbank Studio']);
  await db.query("UPDATE \"user\" SET workspace_id=id, role='admin' WHERE id=$1", [DEMO_HOST_ID]);
  await page.goto(`${origin.origin}/login`);
  await page.getByLabel('Email address').fill(DEMO_EMAIL);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(`${origin.origin}/dashboard`);
  await expect(page.getByRole('heading', { name: 'Hello, Maya', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Your booking links' }).getByText('Discovery call', { exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Next meetings' }).getByRole('link', { name: 'Alex Rivera', exact: true })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  if (process.env.NEANDER_TEMPLATE_SCREENSHOT) await page.screenshot({ path: process.env.NEANDER_TEMPLATE_SCREENSHOT, fullPage: true, animations: 'disabled' });
  for (const path of ['contacts', 'bookings', 'polls', 'links', 'availability', 'event-type']) {
    const response = await page.goto(`${origin.origin}/dashboard/${path}`);
    assert.equal(response.status(), 200, `${path} must render from seeded PostgreSQL data`);
  }
  await page.goto(`${origin.origin}/settings/email`);
  await expect(page.getByText('Guests get their booking and every change by email.', { exact: true })).toBeVisible();
  await page.goto(`${origin.origin}/settings/calendar`);
  await expect(page.getByText('Not set up', { exact: true })).toBeVisible();
  await json(await context.request.post(`${origin.origin}/api/settings/google-calendar`), 409);
  await json(await context.request.post(`${origin.origin}/api/settings/booking-emails`));
  await json(await context.request.patch(`${origin.origin}/api/profile`, { headers: { origin: 'https://attacker.example' }, data: { name: 'Unwanted edit' } }), 403);
  const contacts = await json(await context.request.get(`${origin.origin}/api/contacts`));
  assert.equal(contacts.contacts.length, 3);
  assert.ok(contacts.contacts.some(contact => contact.email === 'alex.rivera@example.invalid'));
  const date = futureWeekday(12).toISOString().slice(0, 10);
  const availability = await json(await anonymous.request.get(`${origin.origin}/api/public/availability?username=maya-chen&eventSlug=discovery-call&date=${date}&tz=UTC`));
  assert.ok(availability.slots.length > 0, 'Seeded hours must offer real bookable slots');
  const booking = { username: 'maya-chen', eventSlug: 'discovery-call', startUtc: availability.slots[0], timezone: 'UTC', name: 'Casey Morgan', email: `casey.morgan-${randomUUID()}@example.invalid`, answers: [] };
  // The checks below follow the path with an email code. The scorecard books without one.
  await db.query('UPDATE event_type SET require_email_code=true WHERE user_id=$1 AND is_default', [DEMO_HOST_ID]);
  const replacement = `maya-${randomUUID().slice(0, 8)}`;
  const [event] = (await db.query(`SELECT name, coalesce(description, '') AS description, duration_minutes AS "durationMinutes",
    location, slug, active FROM event_type WHERE user_id=$1 AND slug=$2 AND is_default`, [DEMO_HOST_ID, booking.eventSlug])).rows;
  assert.ok(event, 'The seeded event is the default booking page');
  const signupHost = `signup-${randomUUID()}`;
  const signupEmail = `${signupHost}@example.invalid`;
  const retiredOwner = `retired-${randomUUID()}`;
  const conflictingOwner = `conflicting-${randomUUID()}`;
  const collisionName = 'host-' + createHash('sha256').update(signupHost).digest('hex').slice(0, 12);
  const collisionId = `public-username:${collisionName}`;
  const signup = await browser.newContext({ extraHTTPHeaders: { origin: origin.origin } });
  async function assertRetiredLink() {
    await publicPage.goto(`${origin.origin}/${booking.username}/${booking.eventSlug}`);
    await expect(publicPage.getByRole('heading', { name: 'This booking link no longer works', exact: true })).toBeVisible();
    assert.equal((await anonymous.request.get(`${origin.origin}/api/public/availability?username=${booking.username}&eventSlug=${booking.eventSlug}&date=${date}&tz=UTC`)).status(), 410);
    assert.equal((await anonymous.request.post(`${origin.origin}/api/public/bookings`, { data: booking })).status(), 410);
  }
  try {
    await checkBookingDuringRename(anonymous.request, booking, replacement);
    await json(await context.request.patch(`${origin.origin}/api/event-type`, { data: { ...event, username: booking.username } }));
    await json(await context.request.patch(`${origin.origin}/api/event-type`, { data: { ...event, username: replacement } }));
    await assertRetiredLink();
    const replacementAvailability = await json(await anonymous.request.get(`${origin.origin}/api/public/availability?username=${replacement}&eventSlug=${booking.eventSlug}&date=${date}&tz=UTC`));
    assert.ok(replacementAvailability.slots.length > 0, 'The new booking link remains bookable');

    await db.query("INSERT INTO verification (id,identifier,value,expires_at) VALUES ($1,'public-username',$2,'infinity')", [collisionId, retiredOwner]);
    await authFixture.auth.createUser({ uid: signupHost, email: signupEmail, password, emailVerified: false });
    const unverified = await nativeLogin(signup.request, origin.origin, {
      email: signupEmail, password, name: 'Signup fixture', expectedStatus: 403,
    });
    assert.equal(unverified.code, 'NO_ACCOUNT');
    assert.equal((await db.query('SELECT 1 FROM "user" WHERE id=$1 OR email=$2', [signupHost, signupEmail])).rowCount, 0);
    assert.equal((await db.query('SELECT 1 FROM session WHERE user_id=$1', [signupHost])).rowCount, 0);
    await authFixture.auth.updateUser(signupHost, { emailVerified: true });
    const stranger = await nativeLogin(signup.request, origin.origin, { email: signupEmail, password, name: 'Signup fixture', expectedStatus: 403 });
    assert.equal(stranger.code, 'NO_ACCOUNT', 'An account alone opens nothing: people join by invitation');
    assert.equal((await db.query('SELECT 1 FROM "user" WHERE id=$1', [signupHost])).rowCount, 0);
    // The name in the link comes from the person's own name, unless somebody has it already.
    const invited = await json(await context.request.post(origin.origin + '/api/people/invitations', { data: { emails: [signupEmail], role: 'admin' } }), 201);
    await inviteAndJoin(signup.request, invited.invited[0].link, { email: signupEmail, password, name: collisionName });
    const [created] = (await db.query('SELECT username, email_verified, role, workspace_id FROM "user" WHERE id=$1', [signupHost])).rows;
    assert.deepEqual([created.role, created.workspace_id], ['admin', DEMO_HOST_ID]);
    const workspace = data => signup.request.patch(origin.origin + '/api/workspace', { data });
    assert.equal((await workspace({ name: '  Oak   & Finch ' })).status(), 200);
    for (const name of ['', '   ', 'x'.repeat(81), 5, null]) assert.equal((await workspace({ name })).status(), 400);
    assert.deepEqual((await db.query('SELECT name FROM workspace WHERE id=$1', [DEMO_HOST_ID])).rows, [{ name: 'Oak & Finch' }]);
    assert.equal(created.email_verified, true);
    assert.equal((await signup.request.get(origin.origin + '/api/me')).status(), 200);
    assert.equal(created.username, collisionName + '-2');
    assert.deepEqual((await db.query('SELECT value FROM verification WHERE id=$1', [collisionId])).rows, [{ value: retiredOwner }]);
    assert.equal((await signup.request.patch(`${origin.origin}/api/event-type`, {
      data: { ...event, username: booking.username },
    })).status(), 409, 'A different host cannot take a retired booking name');
    // Load an inconsistent legacy record in this disposable fixture without exposing it between transactions.
    await db.query('BEGIN');
    try {
      const id = `public-username:${booking.username}`;
      await db.query('DELETE FROM verification WHERE id=$1 AND value=$2', [id, DEMO_HOST_ID]);
      await db.query('INSERT INTO "user" (id,name,email,username) VALUES ($1,$2,$3,$4)',
        [conflictingOwner, 'Conflicting fixture', `${conflictingOwner}@example.invalid`, booking.username]);
      await db.query('UPDATE verification SET value=$1 WHERE id=$2', [DEMO_HOST_ID, id]);
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    }
    await db.query('INSERT INTO event_type (id,user_id,name,slug,duration_minutes,active,is_default) VALUES ($1,$2,$3,$4,30,true,true)',
      [`${conflictingOwner}-page`, conflictingOwner, 'Fixture event', booking.eventSlug]);
    await assertRetiredLink();
    assert.equal((await db.query('SELECT id FROM booking WHERE host_id=$1', [conflictingOwner])).rowCount, 0);
    const recovered = `recovered-${randomUUID().slice(0, 8)}`;
    const conflictingEmail = `${conflictingOwner}@example.invalid`;
    await authFixture.auth.createUser({ uid: conflictingOwner, email: conflictingEmail, password, emailVerified: true });
    const recovery = await browser.newContext({ extraHTTPHeaders: { origin: origin.origin } });
    try {
      await nativeLogin(recovery.request, origin.origin, { email: conflictingEmail, password });
      await json(await recovery.request.patch(`${origin.origin}/api/event-type`, { data: { ...event, username: recovered } }));
      assert.deepEqual((await db.query('SELECT username FROM "user" WHERE id=$1', [conflictingOwner])).rows,
        [{ username: recovered }]);
      assert.deepEqual((await db.query('SELECT value FROM verification WHERE id=$1',
        [`public-username:${booking.username}`])).rows, [{ value: DEMO_HOST_ID }]);
      const unclaimed = `unclaimed-${randomUUID().slice(0, 8)}`;
      await db.query('UPDATE "user" SET username=$1 WHERE id=$2', [unclaimed, conflictingOwner]);
      await db.query('DELETE FROM verification WHERE id=$1 AND value=$2', [`public-username:${unclaimed}`, conflictingOwner]);
      assert.equal((await anonymous.request.get(`${origin.origin}/api/public/availability?username=${unclaimed}&eventSlug=${booking.eventSlug}&date=${date}&tz=UTC`)).status(), 404);
    } finally {
      await recovery.close();
    }

    const fallbackClaim = `public-username:${created.username}`;
    assert.deepEqual((await db.query('SELECT value FROM verification WHERE id=$1', [fallbackClaim])).rows, [{ value: signupHost }]);
    await db.query('DELETE FROM "user" WHERE id=$1', [signupHost]);
    assert.deepEqual((await db.query('SELECT value FROM verification WHERE id=$1', [fallbackClaim])).rows, [{ value: signupHost }]);
  } finally {
    await signup.close();
    await db.query('DELETE FROM "user" WHERE id=$1', [conflictingOwner]);
    await json(await context.request.patch(`${origin.origin}/api/event-type`, { data: { ...event, username: booking.username } }));
    await db.query('DELETE FROM "user" WHERE id=$1', [signupHost]);
    await db.query('DELETE FROM verification WHERE id=$1 OR (identifier=$2 AND value IN ($3,$4)) OR (id=$5 AND value=$6)',
      [collisionId, 'public-username', signupHost, conflictingOwner, `public-username:${replacement}`, DEMO_HOST_ID]);
  }
  const postBooking = data => anonymous.request.post(`${origin.origin}/api/public/bookings`, { data });
  await json(await bookWithProof(postBooking, booking, email => readSharedVerificationCode(directory, email)), 201);
  assert.equal((await postBooking(booking)).status(), 400, 'A taken slot must be rejected as unavailable');
  await json(await context.request.patch(`${origin.origin}/api/profile`, { data: { name: 'Maya Updated', email: DEMO_EMAIL, timezone: 'UTC' } }));
  const removed = (await db.query('DELETE FROM contact WHERE id=$1 RETURNING *', ['template-calendly-contact-2'])).rows[0];
  assert.ok(removed, 'A seed contact exists to exercise preserving user deletion');
  await Promise.all([seed({ databaseUrl }), seed({ databaseUrl })]);
  const signed = await nativeLogin(anonymous.request, origin.origin, {email:DEMO_EMAIL,password});
  assert.equal(signed.user.id, DEMO_HOST_ID, 'SQL reseeding must not reset native credentials');
  assert.equal((await db.query('SELECT id FROM contact WHERE id=$1', [removed.id])).rowCount, 0, 'Retry must not recreate a deleted contact');
  await exec('docker', ['restart', name], { timeout: 60000 });
  await ready();
  const me = await json(await context.request.get(`${origin.origin}/api/me`));
  assert.equal(me.name, 'Maya Updated', 'A real profile edit must survive both reseeding and container restart');
  try {
    await authFixture.auth.updateUser(DEMO_HOST_ID, { disabled: true });
    assert.equal((await context.request.get(`${origin.origin}/api/me`)).status(), 401, 'Native account disablement must deny an existing app session');
  } finally { await authFixture.auth.updateUser(DEMO_HOST_ID, { disabled: false }); }
  assert.equal((await context.request.get(`${origin.origin}/api/me`)).status(), 200);
  const predecessorState = await context.storageState();
  await nativeLogin(context.request, origin.origin, {email:DEMO_EMAIL,password});
  const sessionCount = async () => (await db.query('SELECT count(*)::int AS count FROM session WHERE user_id=$1', [DEMO_HOST_ID])).rows[0].count;
  const oldDevice = await browser.newContext();
  await nativeLogin(oldDevice.request, origin.origin, {email:DEMO_EMAIL,password});
  const oldCookie = (await oldDevice.cookies(origin.origin)).find(cookie => cookie.name.startsWith('daymark.')&&cookie.name.endsWith('.session'));
  assert.ok(oldCookie);
  await db.query("UPDATE session SET updated_at=now()-interval '1 day' WHERE id=$1",[createHash('sha256').update(oldCookie.value).digest('hex')]);
  for (let count = await sessionCount(); count < 5; count++) {
    const device = await browser.newContext();
    try { await nativeLogin(device.request, origin.origin, {email:DEMO_EMAIL,password}); }
    finally { await device.close(); }
  }
  assert.equal(await sessionCount(), 5, 'All lease slots are in use before native revocation');
  const issuanceIdentifier = 'daymark.session-issuance:' + JSON.stringify([authFixture.runtimeEnvironment.NEANDER_AUTH_TENANT_ID, DEMO_HOST_ID]);
  const issued = async () => (await db.query('SELECT count(*)::int AS count FROM verification WHERE identifier=$1', [issuanceIdentifier])).rows[0].count;
  const replacementDevice = await browser.newContext();
  const retryDevice = await browser.newContext();
  try {
    const legacyId = 'legacy-extra-' + randomUUID();
    await db.query(`INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at)
      VALUES ($1,$1,$2,now()+interval '1 day',now(),now()-interval '2 days')`,[legacyId,DEMO_HOST_ID]);
    const refusal = await nativeLogin(replacementDevice.request,origin.origin,{
      email:DEMO_EMAIL,password,expectedStatus:429,
    });
    assert.equal(refusal.code,'DEVICE_LIMIT');
    assert.equal(refusal.replacementCount,2);
    assert.equal(await sessionCount(),6);
    const loginPage = await replacementDevice.newPage();
    await loginPage.goto(origin.origin+'/login');
    await loginPage.getByLabel('Email address').fill(DEMO_EMAIL);
    await loginPage.getByLabel('Password', { exact: true }).fill(password);
    await loginPage.getByRole('button',{name:'Sign in',exact:true}).click();
    const replace = loginPage.getByRole('button',{name:'Replace 2 oldest sessions'});
    await expect(replace).toBeVisible();
    const beforeRecovery = await issued();
    const exchange = Promise.withResolvers();
    const authRoute = '**/api/auth/managed';
    await loginPage.route(authRoute, async route => {
      const request = route.request();
      const data = request.method() === 'POST' ? request.postDataJSON() : null;
      if (!data?.deviceRecoveryId) return route.continue();
      try {
        const committed = await fetch(request.url(), {
          method: request.method(), headers: await request.allHeaders(), body: request.postDataBuffer(),
        });
        assert.equal(committed.status, 200);
        await committed.body?.cancel();
        exchange.resolve(data.deviceRecoveryId);
      } catch (error) {
        exchange.reject(error);
      } finally {
        await route.abort('failed');
      }
    });
    await replace.click();
    const deviceRecoveryId = await exchange.promise;
    assert.ok(deviceRecoveryId);
    assert.equal((await replacementDevice.request.get(origin.origin+'/api/me')).status(),401);
    assert.equal(await issued(),beforeRecovery+1);
    await loginPage.unroute(authRoute);
    await loginPage.reload();
    await loginPage.getByLabel('Email address').fill(DEMO_EMAIL);
    await loginPage.getByLabel('Password', { exact: true }).fill(password);
    await loginPage.getByRole('button',{name:'Sign in',exact:true}).click();
    await loginPage.waitForURL('**/dashboard');
    assert.equal((await oldDevice.request.get(origin.origin+'/api/me')).status(),401);
    assert.equal((await db.query('SELECT id FROM session WHERE id=$1',[legacyId])).rowCount,0);
    assert.equal((await replacementDevice.request.get(origin.origin+'/api/me')).status(),200);
    await nativeLogin(retryDevice.request,origin.origin,{email:DEMO_EMAIL,password,deviceRecoveryId});
    assert.equal((await retryDevice.request.get(origin.origin+'/api/me')).status(),200);
    assert.equal(await issued(),beforeRecovery+1,'Retrying an unseen recovery response reuses its lease');
    assert.equal(await sessionCount(),5);
    const leaseCookie = async () => (await retryDevice.cookies(origin.origin))
      .find(cookie => cookie.name.startsWith('daymark.') && cookie.name.endsWith('.session')).value;
    const formerLease = await leaseCookie();
    const formerId = createHash('sha256').update(formerLease).digest('hex');
    await db.query('DELETE FROM session WHERE id=$1',[formerId]);
    const recoveryRow = 'daymark.session-issuance:recovery:' + formerId;
    await db.query("UPDATE verification SET expires_at=(now() AT TIME ZONE 'UTC')-interval '1 second' WHERE id=$1",[recoveryRow]);
    await db.query('DELETE FROM verification WHERE id=$1 AND expires_at<=now()',[recoveryRow]);
    const filler = await browser.newContext();
    try { await nativeLogin(filler.request,origin.origin,{email:DEMO_EMAIL,password}); }
    finally { await filler.close(); }
    const liveIds = async () => (await db.query('SELECT id FROM session WHERE user_id=$1 ORDER BY id',[DEMO_HOST_ID])).rows;
    const beforeStaleRetry = await liveIds();
    const staleRetry = await nativeLogin(retryDevice.request,origin.origin,{
      email:DEMO_EMAIL,password,deviceRecoveryId,expectedStatus:429,
    });
    assert.equal(staleRetry.code,'DEVICE_RECOVERY_EXPIRED');
    assert.deepEqual(await liveIds(),beforeStaleRetry);
    const confirmedAgain = staleRetry.deviceRecoveryId;
    assert.ok(confirmedAgain && confirmedAgain!==deviceRecoveryId);
    await nativeLogin(retryDevice.request,origin.origin,{email:DEMO_EMAIL,password,deviceRecoveryId:confirmedAgain});
    const recoveredLease = await leaseCookie();
    assert.notEqual(recoveredLease,formerLease);
    await nativeLogin(retryDevice.request,origin.origin,{email:DEMO_EMAIL,password,deviceRecoveryId:confirmedAgain});
    assert.equal(await leaseCookie(),recoveredLease);
    assert.equal(await issued(),beforeRecovery+3);
    assert.equal(await sessionCount(),5);

    const afterLogout = await browser.newContext();
    try {
      const confirmation = await nativeLogin(afterLogout.request,origin.origin,{email:DEMO_EMAIL,password,expectedStatus:429});
      const outgoingId = createHash('sha256').update(recoveredLease).digest('hex');
      const otherIds = (await liveIds()).map(row=>row.id).filter(id=>id!==outgoingId);
      assert.equal(otherIds.length,4);
      const signOut = () => retryDevice.request.delete(origin.origin+'/api/auth/managed',{headers:{origin:origin.origin},timeout:5000});
      await db.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [issuanceIdentifier]);
      try {
        const logouts = Promise.all(Array.from({length:8},signOut));
        await delay(75);
        await json(await anonymous.request.get(`${origin.origin}/api/public/availability?username=maya-chen&eventSlug=discovery-call&date=${date}&tz=UTC`,{timeout:3000}));
        for(const failure of await logouts){
          assert.equal(failure.status(),503);
          assert.equal(failure.headers()['retry-after'],'1');
          assert.equal(failure.headers()['set-cookie'],undefined);
        }
        assert.equal((await retryDevice.request.get(origin.origin+'/api/me')).status(),200);
      } finally {
        await db.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [issuanceIdentifier]);
      }
      await json(await signOut());
      await nativeLogin(afterLogout.request,origin.origin,{email:DEMO_EMAIL,password,deviceRecoveryId:confirmation.deviceRecoveryId});
      assert.equal(await sessionCount(),5);
      assert.equal((await retryDevice.request.get(origin.origin+'/api/me')).status(),401);
      const currentIds = (await liveIds()).map(row=>row.id);
      assert.ok(!currentIds.includes(outgoingId) && otherIds.every(id=>currentIds.includes(id)),
        'A completed logout frees the slot without evicting any other device');
    } finally {
      await afterLogout.close();
    }
  } finally {
    await Promise.all([oldDevice.close(),replacementDevice.close(),retryDevice.close()]);
  }
  await checkSessionDuringCalendarDisconnect();
  await checkExpiredDeviceConfirmation();
  await checkSignOutDuringFirstSignIn();
  await checkBrowserLogoutGeneration();
  await checkLogoutThroughAnotherBrowserLease();
  for (let count = await issued(); count < 10; count++) {
    await nativeLogin(context.request, origin.origin, {email:DEMO_EMAIL,password});
  }
  assert.equal(await issued(), 10, 'The previous native session exhausted this issuance window');
  await delay(1100);
  await authFixture.auth.revokeRefreshTokens(DEMO_HOST_ID);
  await db.query('UPDATE verification SET created_at=now() WHERE identifier=$1',[issuanceIdentifier]);
  assert.equal((await context.request.get(`${origin.origin}/api/me`)).status(), 401, 'Native revocation must deny an existing app session');
  const freshDevice = await browser.newContext();
  const lostReplacement = await browser.newContext({ storageState: predecessorState });
  const staleDevice = await browser.newContext({ storageState: predecessorState });
  try {
    await db.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [issuanceIdentifier]);
    const freshLogin = nativeLogin(freshDevice.request, origin.origin, {email:DEMO_EMAIL,password});
    try {
      await delay(100);
      await json(await anonymous.request.get(`${origin.origin}/api/public/availability?username=maya-chen&eventSlug=discovery-call&date=${date}&tz=UTC`));
    } finally {
      await db.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [issuanceIdentifier]);
      await freshLogin;
    }
    assert.equal((await freshDevice.request.get(`${origin.origin}/api/me`)).status(), 200, 'A fresh device must recover access even when all previous lease slots were in use');
    assert.equal(await sessionCount(), 1, 'The five revoked leases are removed');
    await nativeLogin(lostReplacement.request, origin.origin, {email:DEMO_EMAIL,password});
    assert.equal((await lostReplacement.request.get(`${origin.origin}/api/me`)).status(), 200, 'A browser with the predecessor cookie must receive a usable lease');
    assert.equal((await staleDevice.request.delete(origin.origin+'/api/auth/managed',{headers:{origin:origin.origin}})).status(),200);
    assert.equal((await lostReplacement.request.get(origin.origin+'/api/me')).status(),200);
  } finally {
    await freshDevice.close();
    await lostReplacement.close();
    await staleDevice.close();
  }
  assert.equal((await db.query('SELECT id FROM booking WHERE invitee_email=$1', [booking.email])).rowCount, 1, 'A real public booking must survive restart');
  await nativeLogin(anonymous.request, origin.origin, {email:DEMO_EMAIL,password});
  assert.deepEqual(pageErrors, [], 'Seeded product routes must have no browser runtime errors');
  await exec(process.execPath, ['.neander/check-auth.mjs', origin.origin], { timeout: 60000 });
  // Restore verification mutations so a second verification can use the same fixture.
  await db.query('UPDATE event_type SET require_email_code=false WHERE user_id=$1 AND is_default', [DEMO_HOST_ID]);
  await db.query('UPDATE "user" SET name=$1 WHERE id=$2', ['Maya Chen', DEMO_HOST_ID]);
  await db.query('DELETE FROM booking WHERE host_id=$1 AND invitee_email=$2', [DEMO_HOST_ID, booking.email]);
  await db.query('DELETE FROM contact WHERE host_id=$1 AND email=$2', [DEMO_HOST_ID, booking.email]);
  await db.query('INSERT INTO contact (id,host_id,name,email,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6)', [removed.id, removed.host_id, removed.name, removed.email, removed.created_at, removed.updated_at]);
  const acceptance = await exec(process.execPath, ['scripts/test-scorecard-browser.mjs'], { timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
  console.log(acceptance.stdout);
  console.log('Built-image verification passed: browser login, seeded dashboard/routes, public booking/conflict, auth validation, concurrent seed retries, preserved edits/deletions/password, and persistence after restart.');
} catch (error) {
  const logs = await exec('docker', ['logs', '--tail', '100', name]).catch(() => ({ stdout: '', stderr: '' }));
  console.error(logs.stdout, logs.stderr);
  throw error;
} finally {
  if (connected) await db.end();
  if (browser) await browser.close();
  await exec('docker', ['rm', '--force', name]).catch(() => {});
  await authFixture?.close();
  await provider?.close();
  await rm(directory, { recursive: true, force: true });
}
