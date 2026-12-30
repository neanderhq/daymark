import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { expect as playwrightExpect } from '@playwright/test';
import { nativeLogin } from './test-native-auth.mjs';

// A busy machine may need longer than the default five seconds.
const expect = playwrightExpect.configure({ timeout: 20_000 });

export async function firstUseJourney({ browser, origin, database, auth, projectId, provider, restart, capture, fit, tabTo, dates, evidence }) {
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
  const formError = page.getByRole('main').getByRole('alert');
  const errors = [];
  for (const screen of [page, guest]) screen.on('pageerror', error => errors.push(error.message));

  /** The newest link that the sign-in service made for setting the app up. */
  async function setupLink() {
    const response = await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/emulator/v1/projects/${projectId}/tenants/${auth.tenantId}/oobCodes`, { headers: { authorization: 'Bearer owner' } });
    const { oobCodes = [] } = await response.json();
    const made = oobCodes.filter(({ requestType }) => requestType === 'EMAIL_SIGNIN').at(-1);
    if (!made) return undefined;
    assert.equal(made.email, fixture.host.email);
    const action = new URL(made.oobLink), next = new URL(action.searchParams.get('continueUrl'));
    assert.equal(next.origin + next.pathname, origin + '/setup');
    next.searchParams.set('oobCode', made.oobCode);
    return next.href;
  }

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

  async function choose(label, option) {
    const list = page.getByRole('combobox', { name: label, exact: true });
    await activate(page, list);
    await expect(page.getByRole('listbox')).toBeVisible();
    await page.keyboard.type(option);
    await expect(page.getByRole('option', { name: option, exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(list).toHaveText(option);
  }

  async function goTo(place) {
    await activate(page, page.getByRole('button', { name: 'Open menu', exact: true }));
    const menu = page.getByRole('dialog', { name: 'Workspace menu', exact: true });
    await activate(page, menu.getByRole('link', { name: place, exact: true }));
    await expect(menu).toHaveCount(0);
  }

  async function signUpFields() {
    for (const [label, value] of [
      ['Company or team', 'Rowan Studio'], ['Your name', fixture.host.name], ['Password', fixture.host.password],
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
    await expect(page).toHaveURL(origin + '/setup');
    await capture(page, 'first-use-home');
    await show(page, 'start');
    await expect(page.getByRole('heading', { name: 'Set up your workspace' })).toBeVisible();
    const sendLink = page.getByRole('button', { name: 'Send the link', exact: true });
    const askForLink = async address => {
      await page.getByLabel('Email address', { exact: true }).fill(address);
      await activate(page, sendLink);
      await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
    };
    await askForLink('stranger@example.invalid');
    assert.equal(await setupLink(), undefined, 'A stranger gets the same answer, but no email');
    await activate(page, page.getByRole('button', { name: 'Use another email address', exact: true }));
    await askForLink(fixture.host.email);
    await capture(page, 'first-use-signup-verification');
    await show(page, 'email-verification');
    const link = await setupLink();
    assert.ok(link, 'Whoever published the app gets the link');
    await page.goto(link);
    await expect(page).toHaveURL(origin + '/setup');
    await expect(page.getByLabel('Email address', { exact: true })).toHaveValue(fixture.host.email);
    const signUp = page.getByRole('button', { name: 'Create workspace', exact: true });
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
    // The workspace is there even when signing in fails right after. Then the person signs in as usual.
    failNextExchange = true;
    await activate(page, signUp);
    await expect(page).toHaveURL(origin + '/login');
    assert.equal(exchanges, 1);
    assert.deepEqual((await database.query('SELECT name, role FROM "user"')).rows, [{ name: fixture.host.name, role: 'admin' }]);
    assert.equal((await visitor.request.post(origin + '/api/setup', { headers: { origin }, data: { email: fixture.host.email } })).status(), 409, 'An app is set up once');
    const emailField = page.getByLabel('Email address');
    const passwordField = page.getByLabel('Password', { exact: true });
    await tabTo(page, emailField);
    await page.keyboard.type(fixture.host.email);
    await tabTo(page, passwordField);
    await page.keyboard.type(fixture.host.password + '-wrong');
    const logIn = page.getByRole('button', { name: 'Sign in', exact: true });
    await activate(page, logIn);
    await expect(formError).toContainText('That email and password don’t match');
    await passwordField.fill(fixture.host.password);
    failNextExchange = true;
    await activate(page, logIn);
    await expect(formError).toContainText(unavailable);
    assert.equal((await owner.request.get(origin + '/api/me')).status(), 401);
    await capture(page, 'first-use-login-server-unavailable');
    await activate(page, logIn);
    await expect(page.getByRole('heading', { name: 'Hello, Maya', exact: true })).toBeVisible();
    await expect(page.getByText('No upcoming meetings', { exact: true })).toBeVisible();
    const links = page.getByRole('region', { name: 'Your booking links', exact: true });
    await expect(links.getByText('Nothing is open for booking', { exact: true })).toBeVisible();
    await expect(links.getByRole('button', { name: /^Copy link/ })).toHaveCount(0);
    await fit(page, 'first-use owner setup');
    await capture(page, 'first-use-owner-paused');
    await show(page, 'first-page-paused');
    const desktop = await browser.newContext({ viewport: { width: 1440, height: 1000 }, timezoneId: 'UTC', storageState: await owner.storageState() });
    try {
      const wide = await desktop.newPage();
      await wide.goto(origin + '/dashboard');
      await expect(wide.getByText('Nothing is open for booking', { exact: true })).toBeVisible();
      await capture(wide, 'first-use-owner-desktop');
      const sidebar = wide.getByRole('complementary', { name: 'Workspace sidebar' });
      await expect(sidebar.getByRole('link', { name: 'Rowan Studio', exact: true })).toBeVisible();
      const header = wide.locator('[data-ui="shell-header"]');
      await expect(header).toHaveCount(1);
      await expect(header).toHaveCSS('height', '56px');
      await expect(sidebar).toHaveCSS('width', '256px');
      await expect(sidebar.locator('[data-ui="brand-name"]')).toHaveCSS('font-size', '14px');
      await sidebar.getByRole('button', { name: 'Collapse sidebar' }).click();
      await expect(sidebar).toHaveCSS('width', '76px');
      await expect(sidebar.getByRole('button', {name: 'Expand sidebar'}).locator('[data-ui="home-mark"]')).toHaveCSS('width', '28px');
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

    await goTo('Availability');
    const saveHours = page.getByRole('button', { name: 'Save hours', exact: true });
    await choose('Monday, start', '10:00 PM');
    await activate(page, saveHours);
    await expect(formError).toHaveText('Monday: the end must be after the start.');
    await choose('Monday, start', '10:00 AM');
    await activate(page, saveHours);
    await expect(page.getByText('Weekly hours saved.', { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('combobox', { name: 'Monday, start', exact: true })).toHaveText('10:00 AM');
    await fit(page, 'first-use owner hours');
    await capture(page, 'first-use-hours-saved');
    await show(page, 'hours-reopened');

    await goTo('Home');
    await activate(page, links.getByRole('link', { name: 'Open event types', exact: true }));
    await activate(page, page.getByRole('region', { name: 'Event types', exact: true }).locator('[data-row-open]'));
    const form = page.getByRole('form', { name: 'Details', exact: true });
    await form.getByLabel('Name', { exact: true }).fill('Studio introduction');
    const active = form.getByRole('switch', { name: /^Open for booking/ });
    await expect(active).not.toBeChecked();
    await tabTo(page, active);
    await page.keyboard.press('Space');
    await expect(form.getByRole('switch', { name: /^Ask for an email code/ })).not.toBeChecked();
    await activate(page, form.getByRole('button', { name: 'Save', exact: true }));
    await expect(page.getByText('Event type saved.', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Studio introduction', exact: true })).toBeVisible();
    await goTo('Home');
    const publicPage = links.getByRole('link');
    await expect(publicPage).toBeVisible();
    await activate(page, links.getByRole('button', { name: 'Copy link for Studio introduction', exact: true }));
    await expect(links.getByRole('status')).toHaveText('Copied');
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
    await activate(guest, slot);
    const book = guest.getByRole('button', { name: 'Book meeting', exact: true });
    await activate(guest, book);
    const guestName = guest.getByLabel('Your name', { exact: true });
    await expect(guestName).toBeFocused();
    await guest.keyboard.type(fixture.guest.name);
    await tabTo(guest, guest.getByLabel('Email', { exact: true }));
    await guest.keyboard.type(fixture.guest.email);
    await fit(guest, 'first-use anonymous details');
    await show(guest, 'anonymous-details');
    await activate(guest, book);
    await expect(guest.getByText('Confirmed', { exact: true })).toBeVisible();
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
    await expect.poll(() => provider.state.schedules.size, { message: 'A day and an hour before' }).toBe(2);

    await page.reload();
    await expect(page.getByText('No upcoming meetings', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Next meetings', exact: true }).getByRole('link', { name: fixture.guest.name, exact: true })).toBeVisible();
    await page.goto(origin + '/dashboard/bookings/' + created.id);
    await expect(page.getByRole('heading', { name: 'Studio introduction', exact: true })).toBeVisible();
    await expect(page.getByRole('main').getByText(fixture.guest.name, { exact: true })).toBeVisible();
    await capture(page, 'first-use-owner-booked');
    await show(page, 'host-sees-booking');
    // A colleague in the same workspace sees as little of it as a stranger.
    const casey = 'casey.rivera@example.invalid', caseyPassword = 'Daymark-other-fixture-123';
    const { invited } = await (await owner.request.post(origin + '/api/people/invitations', { headers: { origin }, data: { emails: [casey], role: 'admin' } })).json();
    await auth.createUser({ email: casey, password: caseyPassword, emailVerified: false });
    await nativeLogin(outsider.request, origin, { name: 'Casey Rivera', email: casey, password: caseyPassword, invitation: new URL(invited[0].link).hash.slice('#token='.length) });
    const foreignRecord = await outsider.request.get(origin + '/dashboard/bookings/' + created.id);
    assert.match(await foreignRecord.text(), /Booking not found/);
    assert.equal((await outsider.request.post(origin + '/api/bookings/' + created.id + '/cancel', { data: { reason: 'Outsider fixture' } })).status(), 404);
    assert.equal((await visitor.request.post(origin + '/api/bookings/' + created.id + '/cancel', { headers: { origin }, data: {} })).status(), 401);

    await activate(guest, guest.getByRole('button', { name: 'Cancel meeting', exact: true }));
    await activate(guest, guest.getByRole('alertdialog', { name: 'Cancel this meeting?', exact: true }).getByRole('button', { name: 'Cancel meeting', exact: true }));
    await expect(guest.getByText('Cancelled', { exact: true })).toBeVisible();
    await show(guest, 'invitee-cancelled');
    await expect.poll(() => bookingMail().length).toBe(2);
    await expect.poll(() => provider.state.schedules.size).toBe(0);
    await restart();
    await guest.goto(receipt);
    await expect(guest.getByText('Cancelled', { exact: true })).toBeVisible();
    await capture(guest, 'first-use-guest-reopened');
    await show(guest, 'receipt-reopened');
    await page.reload();
    await expect(page.getByRole('main').getByText('Cancelled', { exact: true })).toBeVisible();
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
