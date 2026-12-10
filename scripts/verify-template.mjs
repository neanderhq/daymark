// Runs only against the disposable database explicitly provided to the checker.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { chromium, expect } from '@playwright/test';
import { Client } from 'pg';
import { DEMO_EMAIL, DEMO_HOST_ID, futureWeekday, seed } from '../.neander/seed.mjs';
import { startAuthEmulator, nativeLogin } from './test-native-auth.mjs';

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
let authFixture;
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

try {
  authFixture = await startAuthEmulator();
  Object.assign(environment, authFixture.runtimeEnvironment);
  await authFixture.auth.createUser({ uid: DEMO_HOST_ID, email: DEMO_EMAIL, password, emailVerified: true });
  await writeFile(environmentPath, Object.entries(environment).map(([key, value]) => `${key}=${value}`).join('\n') + '\n', {mode:0o600});
  const networking = process.platform === 'linux' ? ['--network', 'host'] : ['--publish', `127.0.0.1:${origin.port || 80}:8080`];
  await exec('docker', ['run', '--detach', '--name', name, '--env-file', environmentPath, ...networking, image], { timeout: 60000 });
  await ready();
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
  await page.goto(`${origin.origin}/login`);
  await page.getByLabel('Email address').fill(DEMO_EMAIL);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Log in', exact: true }).click();
  await expect(page).toHaveURL(`${origin.origin}/dashboard`);
  await expect(page.getByRole('heading', { name: 'Hello, Maya.' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Discovery call' })).toBeVisible();
  await expect(page.getByText(/Next: Alex Rivera,/)).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  if (process.env.NEANDER_TEMPLATE_SCREENSHOT) await page.screenshot({ path: process.env.NEANDER_TEMPLATE_SCREENSHOT, fullPage: true, animations: 'disabled' });
  for (const path of ['contacts', 'bookings', 'polls', 'links', 'availability', 'event-type']) {
    const response = await page.goto(`${origin.origin}/dashboard/${path}`);
    assert.equal(response.status(), 200, `${path} must render from seeded PostgreSQL data`);
  }
  await page.goto(`${origin.origin}/settings`);
  await expect(page.getByText(/Email is not configured for this workspace/)).toBeVisible();
  await expect(page.getByText(/Google Calendar is not configured for this workspace/)).toBeVisible();
  await json(await context.request.post(`${origin.origin}/api/settings/google-calendar`), 409);
  await json(await context.request.post(`${origin.origin}/api/settings/booking-emails`), 409);
  await json(await context.request.patch(`${origin.origin}/api/profile`, { headers: { origin: 'https://attacker.example' }, data: { name: 'Unwanted edit' } }), 403);
  const contacts = await json(await context.request.get(`${origin.origin}/api/contacts`));
  assert.equal(contacts.contacts.length, 3);
  assert.ok(contacts.contacts.some(contact => contact.email === 'alex.rivera@example.invalid'));
  const date = futureWeekday(12).toISOString().slice(0, 10);
  const availability = await json(await anonymous.request.get(`${origin.origin}/api/public/availability?username=maya-chen&eventSlug=discovery-call&date=${date}&tz=UTC`));
  assert.ok(availability.slots.length > 0, 'Seeded hours must offer real bookable slots');
  const booking = { username: 'maya-chen', eventSlug: 'discovery-call', startUtc: availability.slots[0], timezone: 'UTC', name: 'Casey Morgan', email: 'casey.morgan@example.invalid', answers: [] };
  await json(await anonymous.request.post(`${origin.origin}/api/public/bookings`, { data: booking }), 201);
  assert.equal((await anonymous.request.post(`${origin.origin}/api/public/bookings`, { data: booking })).status(), 409, 'Booking a taken slot must be rejected');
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
    assert.equal((await nativeLogin(replacementDevice.request,origin.origin,{email:DEMO_EMAIL,password,expectedStatus:429})).code,'DEVICE_LIMIT');
    const loginPage = await replacementDevice.newPage();
    await loginPage.goto(origin.origin+'/login');
    await loginPage.getByLabel('Email address').fill(DEMO_EMAIL);
    await loginPage.getByLabel('Password').fill(password);
    await loginPage.getByRole('button',{name:'Log in',exact:true}).click();
    const replace = loginPage.getByRole('button',{name:'Replace oldest session'});
    await expect(replace).toBeVisible();
    const beforeRecovery = await issued();
    const exchange = loginPage.waitForRequest(request=>request.method()==='POST'&&new URL(request.url()).pathname==='/api/auth/managed');
    await replace.click();
    const { deviceRecoveryId } = (await exchange).postDataJSON();
    assert.ok(deviceRecoveryId);
    await loginPage.waitForURL('**/dashboard');
    assert.equal((await oldDevice.request.get(origin.origin+'/api/me')).status(),401);
    assert.equal((await replacementDevice.request.get(origin.origin+'/api/me')).status(),200);
    await nativeLogin(retryDevice.request,origin.origin,{email:DEMO_EMAIL,password,deviceRecoveryId});
    assert.equal((await retryDevice.request.get(origin.origin+'/api/me')).status(),200);
    assert.equal(await issued(),beforeRecovery+1,'Retrying an unseen recovery response reuses its lease');
    assert.equal(await sessionCount(),5);
  } finally {
    await Promise.all([oldDevice.close(),replacementDevice.close(),retryDevice.close()]);
  }
  for (let count = await issued(); count < 10; count++) {
    await nativeLogin(context.request, origin.origin, {email:DEMO_EMAIL,password});
  }
  assert.equal(await issued(), 10, 'The previous native session exhausted this issuance window');
  await delay(1100);
  await authFixture.auth.revokeRefreshTokens(DEMO_HOST_ID);
  assert.equal((await context.request.get(`${origin.origin}/api/me`)).status(), 401, 'Native revocation must deny an existing app session');
  const freshDevice = await browser.newContext();
  const lostReplacement = await browser.newContext({ storageState: predecessorState });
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
  } finally {
    await freshDevice.close();
    await lostReplacement.close();
  }
  assert.equal((await db.query('SELECT id FROM booking WHERE invitee_email=$1', [booking.email])).rowCount, 1, 'A real public booking must survive restart');
  await nativeLogin(anonymous.request, origin.origin, {email:DEMO_EMAIL,password});
  assert.deepEqual(pageErrors, [], 'Seeded product routes must have no browser runtime errors');
  await exec(process.execPath, ['.neander/check-auth.mjs', origin.origin], { timeout: 60000 });
  // Restore verification mutations so a second verification can use the same fixture.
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
  await rm(directory, { recursive: true, force: true });
}
