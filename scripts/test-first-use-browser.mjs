import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { expect } from '@playwright/test';
import { deliveredVerificationCode } from './booking-verification-fixture.mjs';
import { nativeLogin } from './test-native-auth.mjs';

export async function firstUseJourney({ browser, origin, database, auth, provider, restart, capture, fit, tabTo, dates, evidence }) {
  const fixture = {
    host: { name: 'Maya Rowan', email: 'maya.rowan@example.invalid', password: 'Daymark-fixture-only-123' },
    guest: { name: 'Alex Morgan', email: 'alex.morgan@example.invalid' },
  };
  const viewport = { width: 375, height: 900 };
  const video = process.env.DAYMARK_FIRST_USE_VIDEO ? { dir: join(evidence, 'raw-video'), size: viewport } : undefined;
  const owner = await browser.newContext({ viewport, timezoneId: 'UTC', recordVideo: video, permissions: ['clipboard-read','clipboard-write'] });
  const visitor = await browser.newContext({ viewport, timezoneId: 'UTC', recordVideo: video });
  const outsider = await browser.newContext({ extraHTTPHeaders: { origin } });
  const page = await owner.newPage();
  const started = performance.now();
  const guest = await visitor.newPage();
  const guestStarted = performance.now();
  const timeline = [];
  const formError = page.locator('[data-slot="alert"]');
  const errors = [];
  for (const screen of [page, guest]) screen.on('pageerror', error => errors.push(error.message));

  async function show(screen, state) {
    if (!video) return;
    const actor = screen === page ? 'host' : 'invitee';
    const start = screen === page ? started : guestStarted;
    timeline.push({ actor, state, time: (performance.now() - start) / 1000 });
    await delay(1250);
  }

  async function activate(screen, locator) {
    await tabTo(screen, locator);
    assert.ok(await locator.evaluate(element => element.matches(':focus-visible')));
    await screen.keyboard.press('Enter');
  }

  async function signUpFields() {
    for (const [label, value] of [
      ['Your name', fixture.host.name], ['Email address', fixture.host.email], ['Password', fixture.host.password],
    ]) {
      const target = page.getByLabel(label, { exact: true });
      await tabTo(page, target);
      await page.keyboard.type(value);
    }
  }

  try {
    const initial = await database.query('SELECT (SELECT count(*) FROM "user")::int AS hosts, (SELECT count(*) FROM event_type)::int AS pages, (SELECT count(*) FROM booking)::int AS bookings');
    assert.deepEqual(initial.rows[0], { hosts: 0, pages: 0, bookings: 0 });
    await page.goto(origin);
    await capture(page, 'first-use-home');
    await show(page, 'start');
    await activate(page, page.getByRole('link', { name: 'Get started' }));
    await expect(page.getByRole('heading', { name: 'Create your account' })).toBeVisible();
    const signUp = page.getByRole('button', { name: 'Create account', exact: true });
    assert.equal(await signUp.getAttribute('data-slot'), 'button');
    assert.equal(await page.getByLabel('Email address').getAttribute('data-slot'), 'input');
    const primaryUsesFoundation = await signUp.evaluate(element => {
      const styles = getComputedStyle(element);
      const swatch = document.createElement('span');
      swatch.style.backgroundColor = 'var(--primary)';
      element.append(swatch);
      const matches = styles.backgroundColor === getComputedStyle(swatch).backgroundColor;
      swatch.remove();
      return matches && styles.backgroundColor !== 'rgba(0, 0, 0, 0)';
    });
    assert.equal(primaryUsesFoundation, true);
    await fit(page, 'first-use signup');
    await capture(page, 'first-use-signup');
    await show(page, 'sign-up');
    await signUpFields();

    // Signup sends verification mail without attempting an app session exchange.
    const unavailable = 'Managed sign-in is unavailable. Try again shortly.';
    let exchanges = 0;
    let failNextExchange = false;
    await page.route('**/api/auth/managed', async route => {
      if (route.request().method() === 'POST') {
        exchanges++;
        if (failNextExchange) {
          failNextExchange = false;
          await route.fulfill({ status: 503, json: { error: unavailable } });
          return;
        }
      }
      await route.continue();
    });
    await activate(page, signUp);
    await expect(page.getByRole('status')).toContainText('Check your email for a verification link');
    assert.equal(exchanges, 0);
    assert.equal((await database.query('SELECT 1 FROM "user"')).rowCount, 0);
    await capture(page, 'first-use-signup-verification');
    await show(page, 'email-verification');
    await activate(page, page.getByRole('link', { name: 'Log in', exact: true }));
    await expect(page).toHaveURL(origin + '/login');
    const emailField = page.getByLabel('Email address');
    const passwordField = page.getByLabel('Password', { exact: true });
    await tabTo(page, emailField);
    await page.keyboard.type(fixture.host.email);
    await tabTo(page, passwordField);
    await page.keyboard.type(fixture.host.password);
    await expect(emailField).toHaveValue(fixture.host.email);
    const logIn = page.getByRole('button', { name: 'Log in', exact: true });
    await passwordField.fill(fixture.host.password + '-wrong');
    await activate(page, logIn);
    await expect(formError).toContainText('That email and password don’t match');
    await passwordField.fill(fixture.host.password);
    await activate(page, logIn);
    await expect(formError).toContainText('Verify your email address before signing in');
    assert.equal((await owner.request.get(origin + '/api/me')).status(), 401);
    await activate(page, page.getByRole('button', { name: 'Resend verification email' }));
    await expect(page.getByRole('status')).toContainText('Check your email for a verification link');
    const nativeHost = await auth.getUserByEmail(fixture.host.email);
    await auth.updateUser(nativeHost.uid, { emailVerified: true });
    failNextExchange = true;
    await activate(page, logIn);
    await expect(formError).toContainText(unavailable);
    assert.equal((await database.query('SELECT 1 FROM "user"')).rowCount, 0);
    await capture(page, 'first-use-login-server-unavailable');
    await activate(page, logIn);
    await expect(page.getByRole('heading', { name: 'Hello, Maya.' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Set up your first booking' })).toBeVisible();
    assert.equal(await page.locator('.first-booking-card').getAttribute('data-slot'), 'card');
    await expect(page.getByRole('button', { name: 'Copy booking link' })).toHaveCount(0);
    await fit(page, 'first-use owner setup');
    await capture(page, 'first-use-owner-paused');
    await show(page, 'first-page-paused');
    const desktop = await browser.newContext({ viewport: { width: 1440, height: 1000 }, timezoneId: 'UTC', storageState: await owner.storageState() });
    try {
      const wide = await desktop.newPage();
      await wide.goto(origin + '/dashboard');
      await expect(wide.getByRole('heading', { name: 'Set up your first booking' })).toBeVisible();
      await capture(wide, 'first-use-owner-desktop');
      const sidebar = wide.getByRole('complementary', { name: 'Workspace sidebar' });
      const header = wide.locator('[data-ui="shell-header"]');
      await expect(header).toHaveCount(1);
      await expect(header).toHaveCSS('height', '56px');
      await expect(sidebar).toHaveCSS('width', '256px');
      await expect(sidebar.locator('[data-ui="brand-name"]')).toHaveCSS('font-size', '14px');
      await sidebar.getByRole('button', { name: 'Collapse sidebar' }).click();
      await expect(sidebar).toHaveCSS('width', '76px');
      await expect(sidebar.getByRole('button', {name: 'Expand sidebar'}).locator('[data-ui="brand-mark"]')).toHaveCSS('width', '28px');
      await sidebar.getByRole('link', { name: 'Availability' }).click();
      await expect(wide.getByRole('navigation', { name: 'Breadcrumb' })).toContainText('Availability');
      await expect(header).toHaveCount(1);
      await expect(header).toHaveCSS('height', '56px');
      const expand = sidebar.getByRole('button', { name: 'Expand sidebar' });
      await expand.hover();
      await expect(expand.locator('svg').last()).toBeVisible();
      await expand.press('Enter');
      await expect(sidebar).toHaveCSS('width', '256px');
    } finally {
      await desktop.close();
    }
    const [host] = (await database.query('SELECT id, username FROM "user" WHERE email=$1', [fixture.host.email])).rows;
    assert.equal((await database.query('SELECT active FROM event_type WHERE user_id=$1', [host.id])).rows[0].active, false);
    await guest.goto(origin + '/' + host.username + '/30min');
    await expect(guest.getByRole('heading', { name: 'This booking page isn’t available' })).toBeVisible();

    await activate(page, page.getByRole('link', { name: 'Edit weekly hours' }));
    const monday = page.getByRole('group', { name: 'Monday' });
    await monday.getByLabel('Start').fill('22:00');
    const saveHours = page.getByRole('button', { name: 'Save availability' });
    await activate(page, saveHours);
    await expect(formError).toBeVisible();
    await monday.getByLabel('Start').fill('10:00');
    await activate(page, saveHours);
    await expect(page.getByRole('status').filter({ hasText: 'Your weekly availability is up to date' })).toBeVisible();
    await page.reload();
    await expect(monday.getByLabel('Start')).toHaveValue('10:00');
    await fit(page, 'first-use owner hours');
    await capture(page, 'first-use-hours-saved');
    await show(page, 'hours-reopened');

    await page.getByRole('link', { name: 'Dashboard', exact: true }).click();
    await activate(page, page.getByRole('link', { name: 'Edit first booking page' }));
    await page.getByLabel('Event name').fill('Studio introduction');
    const active = page.getByRole('checkbox', { name: 'Active and ready to share' });
    await expect(active).not.toBeChecked();
    await tabTo(page, active);
    await page.keyboard.press('Space');
    await activate(page, page.getByRole('button', { name: 'Save event type' }));
    await expect(page.getByText('Your event type is up to date.')).toBeVisible();
    await page.getByRole('link', { name: 'Dashboard', exact: true }).click();
    const publicPage = page.getByRole('link', { name: 'Open booking page' });
    await expect(publicPage).toBeVisible();
    assert.equal(await publicPage.getAttribute('data-slot'), 'button');
    const copy = page.getByRole('button', { name: 'Copy booking link' });
    await activate(page, copy);
    await expect(page.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
    const publicUrl = await page.evaluate(() => navigator.clipboard.readText());
    assert.equal(publicUrl, origin + await publicPage.getAttribute('href'));
    await fit(page, 'first-use link sharing');
    await capture(page, 'first-use-share');
    await show(page, 'active-link-shared');

    await guest.goto(publicUrl);
    await expect(guest.getByRole('heading', { name: 'Studio introduction' })).toBeVisible();
    await show(guest, 'public-link');
    await fit(guest, 'first-use anonymous calendar');
    const day = await dates(guest);
    const calendarEntry = guest.locator('[data-calendar-date][tabindex="0"]');
    await expect(calendarEntry).toBeEnabled();
    await tabTo(guest, calendarEntry);
    assert.ok(await calendarEntry.evaluate(element => element.matches(':focus-visible')));
    const targetDate = await day.getAttribute('data-calendar-date');
    for (let attempt = 0; attempt < 32; attempt++) {
      const focusedDate = await guest.locator('[data-calendar-date]:focus').getAttribute('data-calendar-date');
      if (focusedDate === targetDate) break;
      await guest.keyboard.press(focusedDate < targetDate ? 'ArrowRight' : 'ArrowLeft');
    }
    await expect(day).toBeFocused();
    await guest.keyboard.press('Enter');
    const slot = guest.getByRole('button', { name: /^Choose \d/ }).first();
    assert.equal(await slot.getAttribute('data-slot'), 'button');
    await activate(guest, slot);
    const sendCode = guest.getByRole('button', { name: 'Send email code', exact: true });
    await activate(guest, sendCode);
    const guestName = guest.getByLabel('Your name', { exact: true });
    await expect(guestName).toBeFocused();
    await guest.keyboard.type(fixture.guest.name);
    await tabTo(guest, guest.getByLabel('Email', { exact: true }));
    await guest.keyboard.type(fixture.guest.email);
    await fit(guest, 'first-use anonymous details');
    await show(guest, 'anonymous-details');
    await activate(guest, sendCode);
    const code = guest.getByLabel('Email code', { exact: true });
    await tabTo(guest, code);
    await guest.keyboard.type(deliveredVerificationCode(provider.state.deliveries, fixture.guest.email));
    await activate(guest, guest.getByRole('button', { name: 'Book meeting', exact: true }));
    await expect(guest.getByText('Status: Confirmed')).toBeVisible();
    await fit(guest, 'first-use confirmation');
    await capture(guest, 'first-use-guest-confirmed');
    await show(guest, 'booking-confirmed');
    const receipt = guest.url();
    assert.equal((await visitor.request.get(origin + '/api/me')).status(), 401);
    const [created] = (await database.query('SELECT id, status FROM booking WHERE host_id=$1 AND invitee_email=$2', [host.id, fixture.guest.email])).rows;
    assert.equal(created.status, 'active');
    const bookingMail = () => [...provider.state.deliveries.values()].filter(({ payload }) =>
      payload.to.includes(fixture.guest.email) && payload.subject.startsWith('Booking '));
    await expect.poll(() => bookingMail().length).toBe(1);
    assert.match(bookingMail()[0].payload.text, /Studio introduction/);
    await expect.poll(() => provider.state.schedules.size).toBe(1);

    await page.reload();
    await expect(page.getByRole('heading', { name: 'Set up your first booking' })).toHaveCount(0);
    await expect(page.getByText(/Next: Alex Morgan/)).toBeVisible();
    await page.goto(origin + '/dashboard/bookings/' + created.id);
    await expect(page.getByRole('heading', { name: fixture.guest.name })).toBeVisible();
    await capture(page, 'first-use-owner-booked');
    await show(page, 'host-sees-booking');
    await nativeLogin(outsider.request, origin, { name: 'Casey Rivera', email: 'casey.rivera@example.invalid', password: 'Daymark-other-fixture-123' }, true);
    const foreignRecord = await outsider.request.get(origin + '/dashboard/bookings/' + created.id);
    assert.match(await foreignRecord.text(), /Booking not found/);
    assert.equal((await outsider.request.post(origin + '/api/bookings/' + created.id + '/cancel', { data: { reason: 'Outsider fixture' } })).status(), 404);
    assert.equal((await visitor.request.post(origin + '/api/bookings/' + created.id + '/cancel', { headers: { origin }, data: {} })).status(), 401);

    await activate(guest, guest.getByRole('button', { name: 'Cancel booking', exact: true }));
    await activate(guest, guest.getByRole('button', { name: 'Confirm cancellation' }));
    await expect(guest.getByText('Status: Cancelled')).toBeVisible();
    await show(guest, 'invitee-cancelled');
    await expect.poll(() => bookingMail().length).toBe(2);
    await expect.poll(() => provider.state.schedules.size).toBe(0);
    await restart();
    await guest.goto(receipt);
    await expect(guest.getByText('Status: Cancelled')).toBeVisible();
    await capture(guest, 'first-use-guest-reopened');
    await show(guest, 'receipt-reopened');
    await page.reload();
    await expect(page.getByText('Status Cancelled', { exact: true })).toBeVisible();
    await capture(page, 'first-use-owner-reopened');
    await show(page, 'host-reloaded');
    assert.equal((await database.query('SELECT status FROM booking WHERE id=$1', [created.id])).rows[0].status, 'cancelled');
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
    await guest.close();
    await Promise.all([owner.close(), visitor.close(), outsider.close()]);
    if (video) {
      await Promise.all([
        page.video()?.saveAs(join(evidence, 'raw-video', 'host.webm')),
        guest.video()?.saveAs(join(evidence, 'raw-video', 'invitee.webm')),
        writeFile(join(evidence, 'raw-video', 'timeline.json'), JSON.stringify(timeline, null, 2) + '\n'),
      ]);
    }
  }
}
