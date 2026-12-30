// Run with the locked dependencies, Playwright Chromium and Docker available.
import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chromium, expect } from '@playwright/test';
import { Client } from 'pg';
import { bookWithProof, deliveredVerificationCode } from './booking-verification-fixture.mjs';
import { controlledProviders } from './test-milestone-providers.mjs';
import { nativeLogin, startAuthEmulator } from './test-native-auth.mjs';

const exec = promisify(execFile);
// The README shows the guest calendar, and its own copies of the page list and the receipt.
const outputs = {
  'cover.png': ['.neander/screenshots/cover.png'],
  'reusable-booking-pages.png': ['.neander/screenshots/reusable-booking-pages.png', 'docs/screenshots/daymark-host-booking-pages.png'],
  'booking-email-and-calendar-download.png': ['.neander/screenshots/booking-email-and-calendar-download.png', 'docs/screenshots/daymark-guest-receipt.png'],
  'calendar-download-on-phone.png': ['.neander/screenshots/calendar-download-on-phone.png'],
  'guest-calendar.png': ['docs/screenshots/daymark-guest-calendar.png'],
};
const standalone = resolve('.next/standalone');
const container = 'daymark-gallery-' + randomUUID();
const instant = '2025-06-02T08:00:00.000Z';
const host = { name: 'Alex Rivera', email: 'alex@example.invalid', password: 'Gallery-fictional-password', timezone: 'UTC' };
const guestEmail = 'jordan@example.invalid';
const username = 'alex-rivera';
const discussion = { name: 'Project discussion', slug: 'project-discussion', durationMinutes: 30, location: 'Video call', active: true };

async function loopbackOrigin() {
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return new URL('http://127.0.0.1:' + port);
}

async function untilReady(probe, service) {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (await probe()) return;
    await delay(500);
  }
  throw new Error(service + ' did not become ready.');
}

// The app starts with real time for native auth and booking email proof.
// Fix only the gallery server's wall clock once those API journeys finish.
const clockModule = 'data:text/javascript,' + encodeURIComponent(`
  process.once('message', instant => {
    const RealDate = Date;
    const time = RealDate.parse(instant);
    globalThis.Date = new Proxy(RealDate, {
      apply: () => new RealDate(time).toString(),
      construct: (target, args, self) => Reflect.construct(target, args.length ? args : [time], self),
      get: (target, key) => key === 'now' ? () => time : Reflect.get(target, key),
    });
    process.send(Date.now());
  });
`);

async function json(response, status, step) {
  assert.equal(response.status(), status, step);
  return response.json();
}

async function prepareWorkspace(owner, visitor, origin, provider, databaseUrl) {
  const write = { headers: { origin: origin.origin } };
  await nativeLogin(owner, origin.origin, { ...host, databaseUrl }, true);
  await json(await owner.patch('/api/workspace', { ...write, data: { name: 'Fernbank Studio' } }), 200, 'Name the workspace');
  await json(await owner.patch('/api/event-type', { ...write, data: { ...discussion, username } }), 200, 'Set up the default booking page');
  await json(await owner.post('/api/event-type', { ...write, data: {
    ...discussion, name: 'Project introduction', slug: 'project-intro', durationMinutes: 15, location: 'Studio 1',
  } }), 201, 'Create the introduction booking page');
  await json(await owner.post('/api/event-type', { ...write, data: {
    ...discussion, name: 'Project consultation', slug: 'project-consult', durationMinutes: 45, location: 'Studio 2',
  } }), 201, 'Create the consultation booking page');

  // Exercise the live fixture's email and reschedule paths with a future weekday.
  const monday = new Date();
  monday.setUTCDate(monday.getUTCDate() + 14 + (8 - monday.getUTCDay()) % 7);
  monday.setUTCHours(9, 0, 0, 0);
  const booking = await json(await bookWithProof(
    data => visitor.post('/api/public/bookings', { ...write, data }),
    { username, eventSlug: discussion.slug, startUtc: monday.toISOString(), timezone: 'America/New_York',
      name: 'Jordan Vale', email: guestEmail, answers: [] },
    email => deliveredVerificationCode(provider.state.deliveries, email),
  ), 201, 'Confirm a booking through the fixture inbox');
  monday.setUTCHours(10);
  const receipt = '/booking/' + booking.confirmationToken;
  await json(await visitor.post('/api/public/bookings/' + booking.confirmationToken + '/reschedule', {
    ...write, data: { startUtc: monday.toISOString() },
  }), 200, 'Reschedule the booking');
  assert.ok([...provider.state.deliveries.values()].some(({ payload }) =>
    payload.subject === 'Booking rescheduled: Project discussion' && payload.to.includes(guestEmail)),
  'The local inbox must accept the rescheduled booking email');
  return { booking, receipt };
}

async function pinBookingDates(db, id) {
  // Normalize the visible dates after the real booking, preserving its reschedule history.
  const previous = [{ startUtc: '2025-06-09T09:00:00.000Z', endUtc: '2025-06-09T09:30:00.000Z' }];
  const updated = await db.query(`
    UPDATE booking
    SET start_utc = $2, end_utc = $3, reschedule_history = $4::jsonb
    WHERE id = $1
  `, [id, '2025-06-09T10:00:00', '2025-06-09T10:30:00', JSON.stringify(previous)]);
  assert.equal(updated.rowCount, 1);
}

async function captureViews(browser, origin, owner, { receipt }) {
  const options = {
    baseURL: origin.origin, locale: 'en-US', timezoneId: 'UTC', colorScheme: 'light', reducedMotion: 'reduce',
    deviceScaleFactor: 1, viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block',
  };
  const desktop = await browser.newContext({ ...options, storageState: await owner.storageState() });
  const phone = await browser.newContext({ ...options, viewport: { width: 375, height: 900 }, acceptDownloads: true });
  for (const context of [desktop, phone]) {
    await context.route('**/*', route =>
      new URL(route.request().url()).origin === origin.origin ? route.continue() : route.abort());
    await context.addInitScript(() => {
      // Keep page-level visual randomness repeatable without changing auth or crypto.
      let seed = 1;
      Math.random = () => {
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
        return seed / 2 ** 32;
      };
    });
  }
  const images = [];
  const pageErrors = [];

  async function open(context, path) {
    const page = await context.newPage();
    page.on('pageerror', error => pageErrors.push(error.name));
    await page.clock.setFixedTime(new Date(instant));
    assert.equal((await page.goto(path)).status(), 200, 'Gallery page must load');
    await expect(page).toHaveURL(new URL(path, origin).href);
    return page;
  }

  async function capture(page, name) {
    assert.equal(await page.evaluate(async () => {
      const fonts = await Promise.all([400, 500, 600, 700].map(weight => document.fonts.load(weight + ' 14px Inter')));
      await document.fonts.ready;
      return fonts.every(faces => faces.length > 0);
    }), true, 'Use the bundled Inter fonts');
    // Links show the app's own address, which is a random local port here.
    await page.evaluate(host => {
      const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      while (texts.nextNode()) texts.currentNode.data = texts.currentNode.data.replaceAll(host, 'book.example.com');
    }, origin.host);
    const main = page.getByRole('main');
    await expect(main).toBeVisible();
    await expect(main).not.toContainText(/loading[.…]|sign in to|application error|something went wrong|could not be sent|isn’t valid/i);
    const emails = (await main.innerText()).match(/[\w.+-]+@[\w.-]+\.[a-z]+/gi) ?? [];
    assert.ok(emails.every(email => email === host.email || email === guestEmail), 'Only fictional fixture addresses may be visible');
    const png = await page.screenshot({ fullPage: true, animations: 'disabled', caret: 'hide', scale: 'css' });
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    assert.equal(width, page.viewportSize().width, name + ' must fit the viewport width');
    assert.ok(height >= page.viewportSize().height, name + ' must fill the viewport height');
    images.push({ name, png, width, height, hash: createHash('sha256').update(png).digest('hex') });
    await page.close();
  }

  const cover = await open(desktop, '/dashboard');
  await expect(cover.getByRole('heading', { name: 'Hello, Alex', exact: true })).toBeVisible();
  await expect(cover.getByRole('region', { name: 'Next meetings', exact: true }).getByRole('link', { name: 'Jordan Vale', exact: true })).toBeVisible();
  await capture(cover, 'cover.png');

  // pages-desktop in test-milestone-browser.mjs.
  const pages = await open(desktop, '/dashboard/event-type');
  const list = pages.getByRole('region', { name: 'Event types', exact: true });
  await expect(list.locator('[data-row-open]')).toHaveText(['Project discussion', 'Project introduction', 'Project consultation']);
  await expect(list.getByRole('cell', { name: 'Studio 1', exact: true })).toBeVisible();
  await capture(pages, 'reusable-booking-pages.png');

  // receipt-calendar-desktop and receipt-download-phone in the same journey.
  for (const [context, name] of [[desktop, 'booking-email-and-calendar-download.png'], [phone, 'calendar-download-on-phone.png']]) {
    const page = await open(context, receipt);
    await expect(page.getByText('Confirmed', { exact: true })).toBeVisible();
    await expect(page.getByText(/Jun 9, 2025, 6:00/)).toBeVisible();
    await expect(page.getByText('We emailed these details to ' + guestEmail)).toBeVisible();
    const link = page.getByRole('link', { name: 'Add to your calendar', exact: true });
    await expect(link).toBeVisible();
    if (context === phone) {
      await link.focus();
      const download = page.waitForEvent('download');
      await page.keyboard.press('Enter');
      const calendar = await download;
      assert.equal(calendar.suggestedFilename(), 'meeting.ics');
      assert.match(await readFile(await calendar.path(), 'utf8'), /^DTSTART:20250609T100000Z\r?$/m);
    }
    await capture(page, name);
  }

  const guest = await open(desktop, '/' + username + '/' + discussion.slug);
  await expect(guest.getByRole('heading', { name: discussion.name, exact: true })).toBeVisible();
  await expect(guest.getByRole('button', { name: /^Choose \d/ }).first()).toBeVisible();
  await capture(guest, 'guest-calendar.png');

  assert.deepEqual(pageErrors, []);
  assert.equal(new Set(images.map(image => image.hash)).size, images.length, 'All gallery captures must be distinct');
  return images;
}

let app, auth, browser, db, provider, databaseRequested;
const images = await (async () => {
  try {
    assert.ok(!(await readdir(standalone)).some(name => name === '.env' || name.startsWith('.env.')),
      'Build the gallery in a clean checkout without environment files');
    const origin = await loopbackOrigin();
    databaseRequested = true;
    await exec('docker', ['run', '--rm', '--detach', '--name', container, '--publish', '127.0.0.1::5432',
      '--env', 'POSTGRES_USER=gallery', '--env', 'POSTGRES_PASSWORD=local-gallery-only', '--env', 'POSTGRES_DB=gallery',
      'postgres:16-alpine'], { timeout: 120_000 });
    await untilReady(() => exec('docker', ['exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'gallery', '-d', 'gallery'],
      { timeout: 3000 }).then(() => true, () => false), 'Gallery PostgreSQL');
    const { stdout } = await exec('docker', ['port', container, '5432/tcp'], { timeout: 5000 });
    const endpoint = stdout.trim();
    assert.match(endpoint, /^127\.0\.0\.1:\d+$/);
    const database = 'postgresql://gallery:local-gallery-only@' + endpoint + '/gallery';
    const env = { PATH: process.env.PATH, TZ: 'UTC', DATABASE_URL: database };
    await exec(process.execPath, ['.neander/migrate.mjs'], { env, timeout: 60_000 });
    db = new Client({ connectionString: database, connectionTimeoutMillis: 5000, statement_timeout: 10000 });
    await db.connect();
    auth = await startAuthEmulator();
    provider = await controlledProviders({ proxyMail: false });
    app = fork(join(standalone, 'server.js'), [], {
      cwd: standalone, execArgv: ['--import', clockModule], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      env: {
        ...env, ...auth.environment, HOSTNAME: '127.0.0.1', PORT: origin.port,
        DAYMARK_APP_URL: origin.origin, DAYMARK_APP_SECRET: 'daymark-gallery-local-fixture-only-secret',
        DAYMARK_TEST_PROVIDER_ORIGIN: provider.origin,
        AWS_REGION: 'ap-south-1', AWS_ACCESS_KEY_ID: 'fixture-daymark', AWS_SECRET_ACCESS_KEY: 'fictional-test-secret-only',
        NEANDER_EMAIL_FROM: 'daymark@example.invalid', AWS_SES_CONFIGURATION_SET: 'fixture-config',
        AWS_SCHEDULER_GROUP: 'fixture-schedules', AWS_SCHEDULER_EXECUTION_ROLE_ARN: 'arn:aws:iam::123456789012:role/fixture-execution',
        DAYMARK_REMINDER_FUNCTION_ARN: 'arn:aws:lambda:ap-south-1:123456789012:function:fixture-reminder',
      },
    });
    await once(app, 'spawn');
    await untilReady(async () => {
      assert.ok(app.exitCode === null && app.signalCode === null, 'Gallery app exited before it was ready');
      return fetch(new URL('/api/health', origin), { signal: AbortSignal.timeout(1000) })
        .then(response => response.ok, () => false);
    }, 'Gallery app');
    browser = await chromium.launch();
    const context = await browser.newContext({ baseURL: origin.origin });
    const visitor = await browser.newContext({ baseURL: origin.origin });
    const workspace = await prepareWorkspace(context.request, visitor.request, origin, provider, database);
    await pinBookingDates(db, workspace.booking.id);
    const frozen = once(app, 'message', { signal: AbortSignal.timeout(5000) });
    app.send(instant);
    const [serverTime] = await frozen;
    assert.equal(serverTime, Date.parse(instant));
    return await captureViews(browser, origin, context, workspace);
  } finally {
    const cleanup = await Promise.allSettled([
      browser?.close(),
      (async () => {
        if (app?.pid && app.exitCode === null && app.signalCode === null) {
          const exited = once(app, 'exit');
          app.kill('SIGKILL');
          await exited;
        }
      })(),
      auth?.close(),
      provider?.close(),
      db?.end(),
    ]);
    if (databaseRequested) {
      await exec('docker', ['rm', '--force', container], { timeout: 15_000 }).catch(error => {
        if (error.code !== 'ENOENT' && !/No such container/.test(error.stderr ?? '')) throw error;
      });
    }
    for (const result of cleanup) if (result.status === 'rejected') throw result.reason;
  }
})();

for (const { name, png, width, height, hash } of images) {
  for (const path of outputs[name]) await writeFile(path, png);
  console.log(`${name} ${width}x${height} sha256=${hash}`);
}
