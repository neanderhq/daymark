// Real application acceptance for the ten Daymark v1 journeys. Fictional actors only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium, request, expect as playwrightExpect } from '@playwright/test';
import { Client } from 'pg';
import { checkPollBallotBudget, seedPollVoteProof } from './poll-ballot-budget.mjs';
import { nativeLogin } from './test-native-auth.mjs';

// A busy machine may need longer than the default five seconds.
const expect = playwrightExpect.configure({ timeout: 20_000 });

const origin = process.env.DAYMARK_APP_URL;
assert.ok(origin && ['127.0.0.1', 'localhost'].includes(new URL(origin).hostname));
assert.equal(process.env.DATABASE_URL, process.env.NEANDER_TEMPLATE_TEST_DATABASE_URL);
const directory = resolve(process.env.DAYMARK_SCORECARD_EVIDENCE || '.cache/scorecard');
await mkdir(directory, { recursive: true });
const checks = [];
const errors = [];
const viewportMeasurements = [];
const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const browser = await chromium.launch();
const owner = await request.newContext({ baseURL: origin, extraHTTPHeaders: { origin } });
const anonymous = await request.newContext({ baseURL: origin, extraHTTPHeaders: { origin } });
const suffix = randomUUID().slice(0, 8);
const username = `lab-${suffix}`;
const email = `host-${suffix}@example.invalid`;
const password = `Local-only-${randomUUID()}`;
let hostId;

async function json(response, status = 200) {
  assert.equal(response.status(), status, await response.text());
  return response.json();
}
async function check(id, run) {
  try { await run(); checks.push({ id, outcome: 'passed' }); console.log(`PASS ${id}`); }
  catch (error) { checks.push({ id, outcome: 'failed', error: error.message }); throw error; }
}
async function capture(page, name) {
  await page.screenshot({ path: `${directory}/${name}.png`, fullPage: true, animations: 'disabled' });
}
async function fits(page, width) {
  const size = await page.evaluate(() => ({ viewport: innerWidth, content: document.documentElement.scrollWidth }));
  viewportMeasurements.push({ path: new URL(page.url()).pathname, ...size });
  assert.equal(size.viewport, width);
  assert.ok(size.content <= width, JSON.stringify(size));
}
const day = new Date();
day.setUTCDate(day.getUTCDate() + 14 + (8 - day.getUTCDay()) % 7);
day.setUTCHours(0, 0, 0, 0);
const date = day.toISOString().slice(0, 10);
const dateAt = (offset, hour = 9, minute = 0) => {
  const value = new Date(day); value.setUTCDate(value.getUTCDate() + offset); value.setUTCHours(hour, minute);
  return value.toISOString();
};
const rules = { bufferBeforeMinutes: 0, bufferAfterMinutes: 0, minimumNoticeHours: 0,
  bookingHorizonDays: 60, startTimeIncrementMinutes: 30, dailyMeetingLimit: null, weeklyMeetingLimit: null, monthlyMeetingLimit: null };
const saveRules = async changes => json(await owner.put('/api/availability/rules', { data: { ...rules, ...changes } }));
const slots = async (d = date, tz = 'UTC', extra = {}) => (await json(await anonymous.get('/api/public/availability', {
  params: { username, eventSlug: 'discovery-call', date: d, tz, ...extra },
}))).slots;
const slotLabel = (start, timeZone) => new Intl.DateTimeFormat('en-US', {
  hour: 'numeric', minute: '2-digit', timeZone,
}).format(new Date(start));
const bookingInput = (start, name = 'Alex Morgan', timezone = 'UTC') => ({ username, eventSlug: 'discovery-call', startUtc: start,
  timezone, name, email: `${name.toLowerCase().replaceAll(' ', '-')}-${suffix}@example.invalid`, answers: [] });
// Event types book at once by default. verify-template.mjs and the milestone suite cover the email code.
const book = async (start, name, timezone) => json(await anonymous.post('/api/public/bookings', { data: bookingInput(start, name, timezone) }), 201);
const cancel = async b => json(await anonymous.post(`/api/public/bookings/${b.confirmationToken}/cancel`, { data: { reason: 'Fictional acceptance completed.' } }));
const showsConfirmed = page => expect(page.getByText('Confirmed', { exact: true })).toBeVisible();
const showsCancelled = page => expect(page.getByText('Cancelled', { exact: true })).toBeVisible();
async function chooseZone(page, search, city) {
  await page.getByRole('combobox', { name: /^Time zone:/ }).click();
  await page.getByRole('searchbox', { name: 'Search time zone', exact: true }).fill(search);
  await page.getByRole('option', { name: city }).click();
  await expect(page.getByRole('combobox', { name: /^Time zone:/ })).toHaveAccessibleName(city);
}
const publicPath = `/${username}/discovery-call`;
async function chooseDate(page, d = date) {
  const label = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${d}T12:00:00Z`));
  for (let i = 0; i < 3 && await page.locator('[data-calendar-nav] h3').innerText() !== label; i++) {
    await page.getByRole('button', { name: 'Next month', exact: true }).click();
  }
  const button = page.locator(`[data-calendar-date="${d}"]`);
  await expect(button).toBeEnabled();
  await button.click();
  await expect(page.getByRole('button', { name: /^Choose \d/ }).first()).toBeVisible();
}

try {
  const signup = await nativeLogin(owner, origin, {name:'Taylor Morgan',email,password,timezone:'UTC'}, true);
  hostId = signup.user.id;
  await owner.get('/dashboard'); // Normal provisioning of the host's scheduling defaults.
  await json(await owner.patch('/api/event-type', { data: { name: 'Discovery call', description: 'A fictional project conversation.',
    durationMinutes: 30, location: 'Video call', slug: 'discovery-call', active: true, username } }));
  await json(await owner.put('/api/availability', { data: { ranges: [1, 2, 3, 4, 5].map(weekday => ({ weekday, startMinute: 540, endMinute: 1020 })) } }));
  await saveRules({});
  const host = await browser.newContext({ storageState: await owner.storageState(), viewport: { width: 1440, height: 1000 }, timezoneId: 'UTC' });
  const page = await host.newPage();
  page.setDefaultTimeout(20000);
  page.on('pageerror', error => errors.push(error.message));

  await check('host-and-event', async () => {
    await page.goto(`${origin}/dashboard/event-type`);
    await page.getByRole('link', { name: 'Discovery call', exact: true }).click();
    const form = page.getByRole('form', { name: 'Details', exact: true });
    await form.getByLabel('Name', { exact: true }).fill('Project conversation');
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(async () => (await db.query('SELECT name FROM event_type WHERE user_id=$1', [hostId])).rows[0].name).toBe('Project conversation');
    await page.goto(`${origin}/dashboard/event-type`);
    await page.getByRole('link', { name: 'Project conversation', exact: true }).click();
    await expect(form.getByLabel('Name', { exact: true })).toHaveValue('Project conversation');
  });

  let booking;
  await check('availability', async () => {
    assert.equal((await slots()).length, 16);
    await json(await owner.put('/api/availability/overrides', { data: { date, unavailable: true, ranges: [] } }));
    assert.deepEqual(await slots(), []);
    await json(await owner.put('/api/availability/overrides', { data: { date, unavailable: false, ranges: [{ startMinute: 600, endMinute: 720 }] } }));
    assert.deepEqual(await slots(), [dateAt(0, 10), dateAt(0, 10, 30), dateAt(0, 11), dateAt(0, 11, 30)]);
    booking = await book(dateAt(0, 10), 'Availability guest');
    await saveRules({ bufferAfterMinutes: 30 });
    assert.ok(!(await slots()).includes(dateAt(0, 10, 30)));
    assert.ok((await slots()).includes(dateAt(0, 11)));
    await saveRules({ dailyMeetingLimit: 1 }); assert.deepEqual(await slots(), []);
    await saveRules({ weeklyMeetingLimit: 1 }); assert.deepEqual(await slots(dateAt(1).slice(0, 10)), []);
    const offset = Number(date.slice(-2)) >= 28 ? -3 : 1;
    await saveRules({ monthlyMeetingLimit: 1 }); assert.deepEqual(await slots(dateAt(offset).slice(0, 10)), []);
    await saveRules({ minimumNoticeHours: 720 }); assert.deepEqual(await slots(), []);
    await saveRules({ bookingHorizonDays: 7 }); assert.deepEqual(await slots(), []);
    await saveRules({}); await cancel(booking);
    await json(await owner.delete('/api/availability/overrides', { data: { date } }));
    const month = await json(await anonymous.get('/api/public/availability', { params: { username, eventSlug: 'discovery-call', month: date.slice(0, 7), tz: 'UTC' } }));
    assert.deepEqual(month.days[date], await slots());
    assert.equal((await anonymous.get('/api/public/availability', { params: { username, eventSlug: 'discovery-call', month: '2026-13', tz: 'UTC' } })).status(), 400);
  });

  await check('own-hours-limits-and-questions', async () => {
    const own = async (path, data, method = 'patch') => json(await owner[method](path, { data }), method === 'post' ? 201 : 200);
    const page = async slug => (await db.query('SELECT id, updated_at FROM event_type WHERE user_id=$1 AND slug=$2', [hostId, slug])).rows[0];
    const change = async (id, data, by = owner) => by.patch(`/api/event-type/${id}`, { data });
    const times = (eventSlug, d = date) => slots(d, 'UTC', { eventSlug });
    const visit = async (eventSlug, start, name, answers = []) => anonymous.post('/api/public/bookings', { data: { ...bookingInput(start, name), eventSlug, answers } });
    const usual = await slots();

    // New hours start like the usual ones and are private to their owner.
    const { id: set } = await own('/api/availability/sets', { name: 'Interviews' }, 'post');
    assert.equal((await owner.post('/api/availability/sets', { data: { name: ' interviews ' } })).status(), 409);
    for (const name of ['', 'Usual hours', 'x'.repeat(61)]) assert.equal((await owner.post('/api/availability/sets', { data: { name } })).status(), 400);
    assert.equal((await anonymous.patch(`/api/availability/sets/${set}`, { data: { name: 'Mine' } })).status(), 401);
    const weekly = [1, 2, 3, 4, 5].map(weekday => ({ weekday, startMinute: 540, endMinute: 1020 })), afternoons = [1, 2, 3, 4, 5].map(weekday => ({ weekday, startMinute: 840, endMinute: 960 }));
    await own(`/api/availability/sets/${set}`, { before: weekly, ranges: afternoons });
    assert.equal((await owner.patch(`/api/availability/sets/${set}`, { data: { before: weekly, ranges: weekly } })).status(), 409);
    const interview = await own('/api/event-type', { name: 'Interview', description: '', durationMinutes: 60, location: 'Studio', slug: 'interview', active: true }, 'post');
    assert.deepEqual(interview.questions, [], 'A new event type asks for name and email only');
    let savedAt = interview.updatedAt;
    const save = async data => { const saved = await json(await change(interview.id, { savedAt, ...data })); savedAt = saved.savedAt; return saved; };
    assert.equal((await change(interview.id, { savedAt, hoursSetId: set }, anonymous)).status(), 401);
    assert.equal((await change(interview.id, { savedAt, hoursSetId: 'gone' })).status(), 404);
    assert.equal((await change(interview.id, { savedAt: new Date(0).toISOString(), hoursSetId: set })).status(), 409);
    await save({ hoursSetId: set });
    assert.deepEqual(await times('interview'), [dateAt(0, 14), dateAt(0, 14, 30), dateAt(0, 15)]);
    assert.deepEqual(await slots(), usual);

    // A day of its own belongs to these hours. A closed day counts for all, and so do other days of the usual hours only for those.
    const sunday = dateAt(6).slice(0, 10);
    await own(`/api/availability/sets/${set}`, { date: sunday, hours: [{ startMinute: 600, endMinute: 660 }] });
    assert.deepEqual([await times('interview', sunday), await slots(sunday)], [[dateAt(6, 10)], []]);
    await own('/api/availability/overrides', { date: sunday, unavailable: true, ranges: [] }, 'put');
    assert.deepEqual(await times('interview', sunday), []);
    await own('/api/availability/overrides', { date: sunday, unavailable: false, ranges: [{ startMinute: 720, endMinute: 780 }] }, 'put');
    assert.deepEqual([await times('interview', sunday), (await slots(sunday)).length], [[dateAt(6, 10)], 2]);
    await own('/api/availability/overrides', { date: sunday }, 'delete');

    // A set that is used stays, and the answer names who uses it.
    const refused = await json(await owner.delete(`/api/availability/sets/${set}`), 409);
    assert.match(refused.error, /Interview/);

    // Questions belong to one event type.
    const asked = await save({ questions: [{ label: 'Which role?', questionType: 'short_text', options: null, required: true }] });
    assert.equal((await change(interview.id, { savedAt, questions: [{ label: '', questionType: 'short_text', options: null, required: true }] })).status(), 400);
    assert.equal((await visit('interview', dateAt(0, 14), 'No Answer')).status(), 400);
    const first = await json(await visit('interview', dateAt(0, 14), 'Interview Guest', [{ questionId: asked.questions[0].id, answer: 'Designer' }]), 201);
    assert.deepEqual((await db.query('SELECT question_label, answer FROM booking_answer JOIN booking ON booking.id=booking_id WHERE confirmation_token=$1', [first.confirmationToken])).rows, [{ question_label: 'Which role?', answer: 'Designer' }]);

    // Meetings of two kinds never overlap, with the break that belongs to each.
    assert.ok(!(await slots()).includes(dateAt(0, 14, 30)));
    assert.ok((await slots()).includes(dateAt(0, 15)));
    for (const limits of [{ dailyMeetingLimit: null }, { bufferAfterMinutes: 121 }, { other: 1 }, []]) assert.equal((await change(interview.id, { savedAt, limits })).status(), 400);
    await save({ limits: { bufferAfterMinutes: 30 } });
    assert.ok(!(await slots()).includes(dateAt(0, 15)), 'The break after the interview is kept free for all');
    assert.ok((await slots()).includes(dateAt(0, 15, 30)));

    // Its own limit counts only its own meetings, the usual one counts all.
    await save({ limits: { dailyMeetingLimit: 1 } });
    assert.deepEqual(await times('interview'), []);
    assert.ok((await slots()).length > 0);
    await saveRules({ dailyMeetingLimit: 2 });
    await save({ limits: {} });
    const second = await book(dateAt(0, 9), 'Second kind');
    assert.deepEqual([await times('interview'), await slots()], [[], []], 'The usual limit holds over both kinds');
    await saveRules({});
    await save({ limits: { bookingHorizonDays: 7 } });
    assert.deepEqual(await times('interview'), []);
    await save({ limits: { startTimeIncrementMinutes: null } });
    assert.deepEqual(await times('interview'), [dateAt(0, 15)]);

    // A copy brings hours, limits and questions along.
    const copy = await own('/api/event-type', { name: 'Interview two', description: '', durationMinutes: 60, location: '', slug: 'interview-two', active: true, copyOf: interview.id }, 'post');
    assert.deepEqual([copy.hoursSetId, copy.limits, copy.questions], [set, { startTimeIncrementMinutes: null }, asked.questions]);
    for (const booked of [first, second]) await cancel(booked);
    for (const { id } of [copy, interview]) await own('/api/event-type', { id }, 'delete');
    await own(`/api/availability/sets/${set}`, undefined, 'delete');
    assert.equal((await page('interview')).id, interview.id);
    assert.deepEqual(await slots(), usual);
  });

  const visitor = await browser.newContext({ viewport: { width: 1440, height: 1000 }, timezoneId: 'UTC' });
  const invitee = await visitor.newPage();
  invitee.setDefaultTimeout(20000);
  invitee.on('pageerror', error => errors.push(error.message));
  await check('timezones', async () => {
    // Change months after headers arrive but before the first body can be read.
    // Only the interrupted response is simulated. The next month uses the real API.
    const switching = await visitor.newPage();
    await switching.addInitScript(() => {
      const fetch = window.fetch;
      window.fetch = async (url, options) => {
        if (!String(url).startsWith('/api/public/availability?')) return fetch(url, options);
        window.fetch = fetch;
        const { signal } = options;
        const response = new Response(null);
        response.json = () => new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          window.readingAvailability = true;
        });
        return response;
      };
    });
    await switching.goto(origin + publicPath);
    await switching.waitForFunction(() => window.readingAvailability, null, { timeout: 10_000 });
    const heading = switching.locator('[data-calendar-nav] h3');
    const previous = await heading.innerText();
    await switching.getByRole('button', { name: 'Next month', exact: true }).press('Enter');
    await expect(heading).not.toHaveText(previous);
    await expect(switching.locator('[data-calendar-date]:enabled').first()).toBeVisible();
    await switching.close();

    const expected = await slots();
    for (const [tz, city] of [['UTC', /UTC/], ['Asia/Kolkata', /Kolkata \(Asia\)/], ['America/New_York', /New York \(America\)/]]) {
      assert.deepEqual(await slots(date, tz), expected);
      const month = await json(await anonymous.get('/api/public/availability', {
        params: { username, eventSlug: 'discovery-call', month: date.slice(0, 7), tz },
      }));
      assert.deepEqual(month.days[date], expected, `Month availability must preserve the slots in ${tz}`);
      await invitee.goto(origin + publicPath);
      await chooseZone(invitee, tz.split('/').at(-1).replace('_', ' '), city);
      await chooseDate(invitee);
      await expect(invitee.getByRole('button', { name: `Choose ${slotLabel(dateAt(0), tz)}`, exact: true })).toBeVisible();
    }
    booking = await book(dateAt(0), 'Timezone guest', 'America/New_York');
    const row = (await db.query('SELECT invitee_timezone,start_utc::text FROM booking WHERE id=$1', [booking.id])).rows[0];
    assert.equal(row.invitee_timezone, 'America/New_York'); assert.ok(row.start_utc.startsWith(`${date} 09:00`));
    await invitee.goto(`${origin}/booking/${booking.confirmationToken}`);
    await expect(invitee.getByText(/^New York time \(GMT-\d\)$/)).toBeVisible();
  });
  await check('public-booking', async () => {
    assert.equal((await anonymous.post('/api/public/bookings', { data: bookingInput(dateAt(0), 'Duplicate guest') })).status(), 400);
    await page.goto(`${origin}/dashboard/bookings`);
    await expect(page.getByRole('button', { name: /^Timezone guest, / })).toBeVisible();
    await invitee.reload(); await showsConfirmed(invitee);
  });
  await check('reschedule', async () => {
    await json(await owner.post(`/api/bookings/${booking.id}/reschedule`, { data: { startUtc: dateAt(0, 11) } }));
    assert.ok((await slots()).includes(dateAt(0))); assert.ok(!(await slots()).includes(dateAt(0, 11)));
    await invitee.reload();
    await invitee.getByRole('button', { name: 'Move to another time', exact: true }).click();
    await invitee.getByRole('button', { name: 'Keep the current time', exact: true }).click();
    await showsConfirmed(invitee);
    await invitee.getByRole('button', { name: 'Move to another time', exact: true }).click();
    await chooseDate(invitee);
    await capture(invitee, 'reschedule');
    await invitee.getByRole('button', { name: `Choose ${slotLabel(dateAt(0, 12), 'America/New_York')}`, exact: true }).click();
    await invitee.getByRole('button', { name: 'Confirm new time', exact: true }).click();
    await expect(invitee.getByRole('button', { name: 'Move to another time', exact: true })).toBeVisible();
    assert.ok((await slots()).includes(dateAt(0, 11))); assert.ok(!(await slots()).includes(dateAt(0, 12)));
    const row = (await db.query('SELECT start_utc::text,reschedule_history FROM booking WHERE id=$1', [booking.id])).rows[0];
    assert.ok(row.start_utc.startsWith(`${date} 12:00`)); assert.equal(row.reschedule_history.length, 2);
    await invitee.reload(); await showsConfirmed(invitee);
    await expect(invitee.locator('dt', { hasText: 'Earlier times' }).locator('..').getByRole('listitem')).toHaveCount(2);
    await capture(invitee, 'confirmation');
  });
  await check('cancel', async () => {
    const question = invitee.getByRole('alertdialog', { name: 'Cancel this meeting?', exact: true });
    await invitee.getByRole('button', { name: 'Cancel meeting', exact: true }).click();
    await question.getByRole('button', { name: 'Keep meeting', exact: true }).click();
    await expect(question).toHaveCount(0);
    await showsConfirmed(invitee);
    await invitee.getByRole('button', { name: 'Cancel meeting', exact: true }).click();
    await question.getByLabel(/^Reason/).fill('Fictional acceptance completed.');
    await capture(invitee, 'cancel-choice');
    await question.getByRole('button', { name: 'Cancel meeting', exact: true }).click();
    await showsCancelled(invitee);
    await invitee.reload(); await showsCancelled(invitee);
    assert.ok((await slots()).includes(dateAt(0, 12)));
    const other = await book(dateAt(0, 13), 'Host cancellation');
    await json(await owner.post(`/api/bookings/${other.id}/cancel`, { data: { reason: 'Host test cancellation' } }));
    assert.ok((await slots()).includes(dateAt(0, 13)));
    const cancelled = (await db.query('SELECT cancellation_actor FROM booking WHERE id=ANY($1)', [[booking.id, other.id]])).rows;
    assert.deepEqual(cancelled.map(row => row.cancellation_actor).sort(), ['host', 'invitee']);
    await capture(invitee, 'cancelled');
  });
  await check('meeting-poll', async () => {
    const poll = await json(await owner.post('/api/polls', { data: { title: 'Project planning', description: 'Fictional planning poll', durationMinutes: 30, showVotes: true, options: [dateAt(2, 10), dateAt(2, 11)] } }), 201);
    const pub = await json(await anonymous.get(`/api/public/polls/${poll.token}`));
    const email = `poll-${suffix}@example.invalid`;
    const code = await seedPollVoteProof(db, poll, email);
    await json(await anonymous.post(`/api/public/polls/${poll.token}/vote`, {
      data: { name: 'Jordan Lee', email, optionIds: [pub.options[0].id], code },
    }), 201);
    assert.equal((await json(await anonymous.get(`/api/public/polls/${poll.token}`))).votes[0].name, 'Jordan Lee');
    await json(await owner.post(`/api/polls/${poll.id}/book`, { data: { startUtc: dateAt(2, 10) } }), 201);
    const final = await json(await anonymous.get(`/api/public/polls/${poll.token}`));
    assert.equal(final.status, 'closed'); assert.equal(final.booking.startUtc, dateAt(2, 10));
    await invitee.goto(`${origin}/polls/${poll.token}`);
    await expect(invitee.getByText(/booked/i).first()).toBeVisible();
    await capture(invitee, 'poll-booked');
  });
  await check('one-off-links', async () => {
    const link = await json(await owner.post('/api/booking-links', { data: { kind: 'one_off', name: 'Project review', durationMinutes: 30, description: 'Fictional review', location: 'Video call', proposedStarts: [dateAt(4, 10), dateAt(4, 11)] } }), 201);
    await invitee.goto(origin + link.publicPath);
    await expect(invitee.getByRole('heading', { name: 'Project review', exact: true })).toBeVisible();
    const availability = await json(await anonymous.get(`/api/public/booking-links/${link.token}/availability`, { params: { date: dateAt(4).slice(0, 10), tz: 'UTC' } }));
    assert.equal(availability.slots.length, 2);
    await chooseDate(invitee, dateAt(4).slice(0, 10));
    await expect(invitee.getByRole('button', { name: /^Choose \d/ })).toHaveCount(2);
    await invitee.getByRole('button', { name: 'Choose 10:00 AM', exact: true }).click();
    await invitee.getByLabel('Your name', { exact: true }).fill('Casey Chen');
    await invitee.getByLabel('Email', { exact: true }).fill(`link-${suffix}@example.invalid`);
    await invitee.getByRole('button', { name: 'Book meeting', exact: true }).click();
    await expect(invitee).toHaveURL(/\/booking\//);
    await showsConfirmed(invitee);
    assert.equal((await anonymous.get(`/api/public/booking-links/${link.token}`)).status(), 410);
    await invitee.goto(origin + link.publicPath); await expect(invitee.getByText('This link has already been used', { exact: true })).toBeVisible();
  });
  await check('dashboard-data', async () => {
    await page.goto(`${origin}/dashboard`);
    const upcoming = (await db.query("SELECT invitee_name AS name FROM booking WHERE host_id=$1 AND status='active' AND start_utc>(now() AT TIME ZONE 'UTC') ORDER BY start_utc", [hostId])).rows;
    assert.ok(upcoming.length > 0);
    const meetings = page.getByRole('region', { name: 'Next meetings', exact: true });
    await expect(meetings.getByRole('listitem')).toHaveCount(Math.min(upcoming.length, 5));
    await expect(meetings.getByRole('link', { name: upcoming[0].name, exact: true })).toBeVisible();
    await expect(meetings.getByText('No upcoming meetings')).toHaveCount(0);
    await capture(page, 'dashboard-desktop');
    const count = (await db.query('SELECT count(*)::int AS count FROM contact WHERE host_id=$1', [hostId])).rows[0].count;
    assert.ok(count > 0);
    await page.goto(`${origin}/dashboard/contacts`);
    await expect(page.getByRole('columnheader', { name: `${count} ${count === 1 ? 'contact' : 'contacts'}`, exact: true })).toBeVisible();
    await capture(page, 'contacts-desktop');
  });

  await invitee.goto(origin + publicPath); await chooseDate(invitee); await capture(invitee, 'booking-desktop');
  await invitee.getByRole('button', { name: /^Choose \d/ }).first().click();
  await expect(invitee.getByRole('heading', { name: 'Your details', exact: true })).toBeFocused();
  await capture(invitee, 'details-desktop');
  await invitee.getByLabel('Your name', { exact: true }).fill('Retained draft');
  await invitee.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(invitee.getByRole('heading', { name: 'Choose a date and time', exact: true })).toBeFocused();
  await invitee.getByRole('button', { name: /^Choose \d/ }).first().click();
  await expect(invitee.getByLabel('Your name', { exact: true })).toHaveValue('Retained draft');
  const phone = await browser.newContext({ viewport: { width: 375, height: 900 }, timezoneId: 'UTC' });
  const small = await phone.newPage(); small.setDefaultTimeout(20000);
  small.on('pageerror', error => errors.push(error.message));
  await check('mobile-booking', async () => {
    await small.goto(origin + publicPath); await chooseDate(small); await fits(small, 375); await capture(small, 'booking-phone');
    await small.getByRole('button', { name: /^Choose \d/ }).first().click();
    await expect(small.getByRole('heading', { name: 'Your details', exact: true })).toBeFocused();
    await fits(small, 375); await capture(small, 'details-phone');
    await small.getByRole('button', { name: 'Book meeting', exact: true }).click();
    await expect(small.getByLabel('Your name', { exact: true })).toBeFocused();
    assert.ok(await small.getByLabel('Your name', { exact: true }).evaluate(el => el.validationMessage.length > 0));
    await small.getByLabel('Your name', { exact: true }).fill('Phone guest');
    await small.getByLabel('Email', { exact: true }).fill('not-an-email');
    await small.getByRole('button', { name: 'Book meeting', exact: true }).click();
    await expect(small.getByLabel('Email', { exact: true })).toBeFocused();
    assert.ok(small.url().endsWith(publicPath));
    await small.getByLabel('Email', { exact: true }).fill(`phone-${suffix}@example.invalid`);
    await small.getByRole('button', { name: 'Book meeting', exact: true }).click();
    await expect(small).toHaveURL(/\/booking\//); await showsConfirmed(small);
    await fits(small, 375); await capture(small, 'confirmation-phone');
    await small.reload(); await showsConfirmed(small);
  });
  checks.push({ id: 'phone-booking', outcome: 'passed' }, { id: 'validation-focus', outcome: 'passed' });
  await check('week-view', async () => {
    const tz = 'Asia/Kolkata';
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, timezoneId: tz, locale: 'en-US' });
    const week = await context.newPage(); week.setDefaultTimeout(20000);
    week.on('pageerror', error => errors.push(error.message));
    await week.goto(origin + publicPath);
    await expect(week.locator('[data-calendar-date]:enabled').first()).toBeVisible();
    await week.getByRole('button', { name: 'Week', exact: true }).click();
    await expect(week.getByRole('button', { name: 'Week', exact: true })).toBeFocused();
    await week.getByRole('button', { name: 'Next 7 days', exact: true }).click();
    await expect(week.locator('[data-week-day] [data-start]').first()).toBeVisible();
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
    const days = Array.from({ length: 7 }, (_, index) => new Date(Date.parse(today) + (7 + index) * 86400000).toISOString().slice(0, 10));
    const expected = [];
    for (const month of new Set(days.map(day => day.slice(0, 7)))) {
      const free = (await json(await anonymous.get('/api/public/availability', { params: { username, eventSlug: 'discovery-call', month, tz } }))).days;
      expected.push(...days.flatMap(day => free[day] ?? []));
    }
    await expect.poll(() => week.locator('[data-week-day] [data-start]').evaluateAll(starts => starts.map(start => start.dataset.start).sort()),
      { message: 'The week must offer the times the server offers, no more and no less' }).toEqual(expected.sort());
    await week.getByRole('button', { name: '24-hour clock', exact: true }).click();
    await week.reload();
    await expect(week.getByRole('button', { name: '24-hour clock', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(week.getByRole('button', { name: 'Week', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await fits(week, 1280); await capture(week, 'booking-week');
    const start = week.locator('[data-week-day] [data-start]').first();
    const instant = await start.getAttribute('data-start');
    await start.focus(); await week.keyboard.press('Enter');
    await expect(week.getByRole('heading', { name: 'Your details', exact: true })).toBeFocused();
    await expect(week.locator('[data-when]')).toContainText(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(new Date(instant)));
    await week.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(week.locator(`[data-start="${instant}"]`)).toBeVisible();
    await context.close();
  });
  await check('phone-host', async () => {
    await page.setViewportSize({ width: 375, height: 900 });
    for (const route of ['dashboard', 'dashboard/event-type', 'dashboard/availability', 'dashboard/contacts']) {
      await page.goto(`${origin}/${route}`); await fits(page, 375);
      await capture(page, route.replaceAll('/', '-') + '-phone');
    }
  });
  await check('keyboard-booking', async () => {
    await invitee.goto(origin + publicPath);
    await expect(invitee.locator('[data-calendar-date]:enabled').first()).toBeVisible();
    async function tabTo(predicate) {
      for (let i = 0; i < 45; i++) {
        await invitee.keyboard.press('Tab');
        if (await invitee.evaluate(predicate)) return;
      }
      throw new Error('Keyboard target could not be reached');
    }
    await tabTo(() => document.activeElement?.hasAttribute('data-calendar-date'));
    await expect(invitee.locator('[data-calendar-date]:focus-visible')).toHaveCSS('outline-style', 'solid');
    await capture(invitee, 'keyboard-date');
    await invitee.keyboard.press('ArrowRight'); await invitee.keyboard.press('Enter');
    await tabTo(() => document.activeElement?.getAttribute('aria-label')?.startsWith('Choose '));
    await expect(invitee.locator('[data-times] button:focus-visible')).toHaveCSS('outline-style', 'solid');
    await invitee.keyboard.press('Enter');
    await expect(invitee.getByRole('heading', { name: 'Your details', exact: true })).toBeFocused();
    await invitee.keyboard.press('Tab'); await expect(invitee.getByLabel('Your name', { exact: true })).toBeFocused();
    await invitee.keyboard.type('Keyboard guest'); await invitee.keyboard.press('Tab');
    await invitee.keyboard.type(`keyboard-${suffix}@example.invalid`);
    await tabTo(() => document.activeElement?.textContent === 'Book meeting');
    await invitee.keyboard.press('Enter'); await expect(invitee).toHaveURL(/\/booking\//);
    await showsConfirmed(invitee);
  });
  await check('poll-ballot-budget', () => checkPollBallotBudget({ db, owner, anonymous, dateAt }));
  assert.deepEqual(errors, []);
  console.log(`DAYMARK_SCORECARD_PASSED ${checks.length} checks; evidence=${directory}`);
} finally {
  await writeFile(`${directory}/report.json`, JSON.stringify({ observed_at: new Date().toISOString(), checks, errors, viewport_measurements: viewportMeasurements }, null, 2) + '\n');
  if (hostId) await db.query('DELETE FROM "user" WHERE id=$1', [hostId]);
  await owner.dispose(); await anonymous.dispose(); await browser.close(); await db.end();
}
