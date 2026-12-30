import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { SESv2Client } from '@aws-sdk/client-sesv2';
import { Client } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { emailHtml, emailText, meetingTime } from '../lambda/email-layout.mjs';

const root = new URL('../', import.meta.url);
const authFixture = `
  export const accounts = new Map();
  export const revoked = [];
  const missing = () => Object.assign(new Error('missing'), { code: 'auth/user-not-found' });
  export const tenantAuth = () => ({
    getUserByEmail: async email => { const found = [...accounts.values()].find(a => a.email === email); if (!found) throw missing(); return found; },
    getUser: async uid => { if (!accounts.has(uid)) throw missing(); return accounts.get(uid); },
    updateUser: async (uid, change) => Object.assign(accounts.get(uid), change),
    revokeRefreshTokens: async uid => { revoked.push(uid); },
  });
`;
const authModule = 'data:text/javascript,' + encodeURIComponent(authFixture);
// The calendar client uses syntax Node cannot run without a build. No calendar is connected here.
const calendarModule = 'data:text/javascript,' + encodeURIComponent(`
  export class CalendarUnavailableError extends Error {}
  export const googleBusyTimes = async () => [];
  export const recordCalendarFailure = async () => {};
  export const snapshotBookingCalendar = async () => ({ busy: [] });
  export const requireCurrentBookingCalendar = async () => {};
`);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(root.href + 'server/') && specifier.startsWith('.') && !/\.\w+$/.test(specifier)) {
      if (specifier === './auth') return nextResolve(authModule, context);
      if (specifier === './google-calendar') return nextResolve(calendarModule, context);
      return nextResolve(specifier + '.ts', context);
    }
    return nextResolve(specifier, context);
  },
});
test.after(() => hooks.deregister());

test('meeting times use the reader’s clock, across midnight and clock changes', () => {
  const start = new Date('2027-01-28T18:15:00Z');
  const end = new Date('2027-01-28T18:45:00Z');
  assert.equal(meetingTime(start, end, 'Asia/Kolkata'), 'Thu, Jan 28, 2027, 11:45 PM – Fri, Jan 29, 2027, 12:15 AM (India Standard Time, Asia/Kolkata)');
  assert.equal(meetingTime(start, end, 'UTC'), 'Thu, Jan 28, 2027, 6:15 PM – 6:45 PM (UTC)');
  assert.match(meetingTime(new Date('2027-07-28T18:15:00Z'), null, 'Europe/Berlin'), /8:15 PM/);
  assert.match(meetingTime(start, null, 'Europe/Berlin'), /7:15 PM/);
});

test('the sample records can be opened, moved and deleted like any other', async () => {
  const { isRecordId, bookingLinkTokenPattern } = await import('../server/record-id.ts');
  for (const id of ['template-calendly-booking-0', crypto.randomUUID()]) assert.ok(isRecordId(id), id);
  for (const id of ['', 'a/b', '../x', 'a b', 'x'.repeat(65)]) assert.ok(!isRecordId(id), id);
  for (const token of ['a'.repeat(32), 'f0'.repeat(24)]) assert.ok(bookingLinkTokenPattern.test(token), token);
  for (const token of ['', 'a'.repeat(31), 'a'.repeat(49), 'a/'.repeat(16)]) assert.ok(!bookingLinkTokenPattern.test(token), token);
});

test('an email escapes what people typed and links a web address', () => {
  const message = {
    heading: 'New booking', title: 'Plan <b>', action: null,
    rows: [{ label: 'Where', value: 'https://meet.example.invalid/?a=1&b=2' }, { label: 'Topic?', value: 'One\n<script>' }],
  };
  assert.match(emailText(message), /^Topic\? One$/m);
  const html = emailHtml(message);
  assert.ok(html.includes('href="https://meet.example.invalid/?a=1&amp;b=2"'));
  assert.ok(html.includes('One<br>&lt;script&gt;'));
  assert.doesNotMatch(html, /<script>|<b>/);
});

const databaseUrl = process.env.DAYMARK_EMAIL_TEST_DATABASE_URL;

test('bookings, polls and password links reach the right mailbox once', { skip: databaseUrl ? false : 'Set DAYMARK_EMAIL_TEST_DATABASE_URL to an empty local database' }, async (t) => {
  const target = new URL(databaseUrl);
  assert.ok(['127.0.0.1', 'localhost'].includes(target.hostname) && /test/.test(target.pathname), 'Only a local test database');
  Object.assign(process.env, {
    DATABASE_URL: databaseUrl, DAYMARK_APP_URL: 'http://127.0.0.1:3000', DAYMARK_APP_SECRET: 'fictional-email-test-secret',
    AWS_REGION: 'ap-south-1', NEANDER_EMAIL_FROM: 'daymark@example.invalid', AWS_SES_CONFIGURATION_SET: 'fixture-config',
  });
  const db = new Client({ connectionString: databaseUrl });
  await db.connect();
  t.after(() => db.end());
  await migrate(drizzle(db), { migrationsFolder: new URL('drizzle', root).pathname });
  await migrate(drizzle(db), { migrationsFolder: new URL('drizzle', root).pathname });
  await db.query('TRUNCATE "user", verification CASCADE');
  await db.query(`INSERT INTO "user" (id, name, email, email_verified, timezone, updated_at, username)
    VALUES ('host', 'Maya Chen', 'maya@example.invalid', true, 'Asia/Kolkata', now(), 'maya')`);
  await db.query(`INSERT INTO event_type (id, user_id, slug, name, duration_minutes, location, active, is_default)
    VALUES ('event', 'host', 'intro', 'Intro call', 30, 'Room 2', true, true)`);

  await db.query("INSERT INTO availability_range (id, user_id, weekday, start_minute, end_minute) SELECT 'w' || d, 'host', d, 0, 1440 FROM generate_series(0, 6) d");

  const sent = [];
  let failure;
  t.mock.method(SESv2Client.prototype, 'send', async ({ input }) => {
    if (failure) throw failure;
    const { Subject, Body, Attachments } = input.Content.Simple;
    sent.push({ to: input.Destination.ToAddresses[0], subject: Subject.Data, text: Body.Text.Data, html: Body.Html?.Data,
      file: Attachments && Buffer.from(Attachments[0].RawContent).toString() });
    return { MessageId: 'fixture' };
  });
  const take = () => sent.splice(0).sort((a, b) => a.to < b.to ? -1 : 1);

  const { getDb } = await import('../server/db.ts');
  t.after(() => getDb().$client.end());
  const bookings = await import('../server/bookings.ts');
  const { submitPollVote, createPoll, bookPollOption } = await import('../server/polls.ts');
  const { bookingEmailDelivery, bookingEmailStatus } = await import('../server/booking-email.ts');
  const start = days => new Date(Math.ceil(Date.now() / 86_400_000) * 86_400_000 + days * 86_400_000 + 9 * 3_600_000);
  const book = (days, guest = {}) => bookings.createBooking({
    hostId: 'host', eventTypeId: 'event', startUtc: start(days), endUtc: new Date(start(days).getTime() + 1_800_000),
    inviteeName: 'Lena Vogt', inviteeEmail: 'lena@example.invalid', inviteeTimezone: 'Europe/Berlin',
    answers: [{ questionId: null, questionLabel: 'Topic', answer: 'Spring launch' }], ...guest,
  });

  await t.test('a booking, move and cancellation reach guest and host once', async () => {
    const { id, confirmationToken } = await book(3);
    let [guest, host, ...rest] = take();
    assert.equal(rest.length, 0);
    assert.equal(guest.subject, 'Booking confirmed: Intro call');
    assert.match(guest.text, /Europe\/Berlin/);
    assert.match(guest.text, /With: Maya Chen\nWhere: Room 2/);
    assert.doesNotMatch(guest.text, /Spring launch|Kolkata/);
    assert.ok(guest.text.endsWith('/booking/' + confirmationToken));
    assert.equal(host.to, 'maya@example.invalid');
    assert.match(host.text, /Asia\/Kolkata/);
    assert.match(host.text, /With: Lena Vogt \(lena@example.invalid\)[\s\S]*Topic: Spring launch/);
    assert.ok(host.text.endsWith('/dashboard/bookings/' + id));
    assert.ok(!host.html.includes(confirmationToken));
    for (const { file } of [guest, host]) assert.match(file, /LOCATION:Room 2[\s\S]*END:VCALENDAR/);

    await bookings.rescheduleBookingByConfirmationToken({ confirmationToken, startUtc: start(4) });
    const moved = take();
    assert.deepEqual(moved.map(({ to }) => to), ['lena@example.invalid', 'maya@example.invalid']);
    for (const { text, file } of moved) { assert.match(text, /When: .*\nBefore: /); assert.match(file, /SEQUENCE:1/); }

    const results = await Promise.allSettled([1, 2].map(() => bookings.cancelBookingByConfirmationToken({ confirmationToken, reason: 'Ill today' })));
    assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
    const cancelled = take();
    assert.equal(cancelled.length, 2);
    assert.match(cancelled[0].text, /Cancelled by: You/);
    assert.doesNotMatch(cancelled[0].text, /Ill today/, 'A guest’s own words are not mailed to the address they typed');
    assert.match(cancelled[1].text, /Cancelled by: Lena Vogt\nReason: Ill today/);
    for (const { text, file } of cancelled) { assert.match(file, /METHOD:CANCEL[\s\S]*SEQUENCE:2[\s\S]*STATUS:CANCELLED/); assert.match(text, /delete it there/); }
  });

  await t.test('a failed or missing email service never undoes the booking', async () => {
    failure = Object.assign(new Error('no'), { $metadata: { httpStatusCode: 400 } });
    const refused = await book(5);
    failure = undefined;
    assert.equal(await bookingEmailStatus(refused.id), 'failed');
    const sender = process.env.NEANDER_EMAIL_FROM;
    delete process.env.NEANDER_EMAIL_FROM;
    const silent = await book(6);
    process.env.NEANDER_EMAIL_FROM = sender;
    assert.deepEqual((await bookingEmailDelivery(silent.id)).map(({ status }) => status), ['unconfigured', 'unconfigured']);
    const { rows } = await db.query("SELECT status FROM booking WHERE id = ANY($1)", [[refused.id, silent.id]]);
    assert.deepEqual(rows, [{ status: 'active' }, { status: 'active' }]);
    assert.equal(take().length, 0);
  });

  await t.test('a host can turn their own emails off', async () => {
    await db.query(`UPDATE "user" SET booking_emails = false`);
    await book(7);
    assert.deepEqual(take().map(({ to }) => to), ['lena@example.invalid']);
    await db.query(`UPDATE "user" SET booking_emails = true`);
  });

  await t.test('everybody in a poll hears once, in their own time zone, without a private link', async () => {
    const { requestPollVoteCode } = await import('../server/poll-vote-proof.ts');
    const created = await createPoll('host', { title: 'Kick-off', durationMinutes: 30, showVotes: true, options: [start(8).toISOString(), start(9).toISOString()] });
    const { rows: [poll] } = await db.query('SELECT id, token FROM poll');
    assert.ok(created);
    const { rows: options } = await db.query('SELECT id FROM poll_option ORDER BY start_utc');
    for (const [name, email, timezone] of [['Ada', 'ada@example.invalid', 'America/New_York'], ['Kenji', 'kenji@example.invalid', 'Asia/Tokyo'], ['Old page', 'old@example.invalid', undefined]]) {
      assert.equal((await requestPollVoteCode(poll.token, { email })).status, 202);
      const code = take()[0].text.match(/^Neander Meeting Booking poll code: (\d{6})$/m)[1];
      assert.equal((await submitPollVote(poll.token, { name, email, optionIds: [options[0].id], code, ...(timezone ? { timezone } : {}) })).status, 201);
    }
    const { id, confirmationToken } = await bookPollOption({ hostId: 'host', pollId: poll.id, startUtc: start(8), extraAttendees: [{ name: 'Sam', email: 'sam@example.invalid' }] });
    const mails = take();
    assert.deepEqual(mails.map(({ to }) => to.split('@')[0]), ['ada', 'kenji', 'maya', 'old', 'sam']);
    const zones = ['America/New_York', 'Asia/Tokyo', 'Asia/Kolkata', 'Asia/Kolkata', 'Asia/Kolkata'];
    mails.forEach(({ to, text, html, file }, index) => {
      assert.ok(text.includes(zones[index]), to);
      assert.ok(!(text + html).includes(confirmationToken), to);
      assert.doesNotMatch(text + file, /Room 2/, 'A poll does not take the place of an unrelated booking page');
    });
    await bookings.cancelBookingAsHost({ hostId: 'host', bookingId: id });
    assert.equal(take().length, 5);
  });

  await t.test('addresses a host typed in stay inside the daily allowance', async () => {
    for (let index = 0; index < 3; index++) {
      const options = [start(10 + index).toISOString(), start(20 + index).toISOString()];
      await createPoll('host', { title: 'Round ' + index, durationMinutes: 30, showVotes: true, options });
      const { rows: [poll] } = await db.query("SELECT id FROM poll WHERE title = $1", ['Round ' + index]);
      await bookPollOption({ hostId: 'host', pollId: poll.id, startUtc: start(10 + index),
        extraAttendees: Array.from({ length: 10 }, (_, guest) => ({ name: 'Guest', email: `g${index}-${guest}@example.invalid` })) });
    }
    const typed = take().filter(({ to }) => to.startsWith('g'));
    assert.ok(typed.length > 10 && typed.length <= 20, `${typed.length} messages to typed addresses`);
  });

  await t.test('a password link works once and tells nobody which accounts exist', async () => {
    const { accounts, revoked } = await import(authModule);
    const { requestPasswordReset, resetPassword } = await import('../server/password-reset.ts');
    accounts.set('host', { uid: 'host', email: 'maya@example.invalid', password: 'before' });
    accounts.set('off', { uid: 'off', email: 'off@example.invalid', disabled: true });
    for (const email of ['nobody@example.invalid', 'off@example.invalid']) assert.equal(await requestPasswordReset(email), undefined);
    assert.equal(take().length, 0);
    await requestPasswordReset('maya@example.invalid');
    await requestPasswordReset('maya@example.invalid');
    const [mail, ...more] = take();
    assert.equal(more.length, 0, 'A second request within a minute sends nothing');
    const token = mail.text.match(/#token=([\w-]{43})$/)[1];
    const { rows } = await db.query("SELECT id, value FROM verification WHERE id LIKE 'daymark.password-reset:%'");
    assert.ok(!JSON.stringify(rows).includes(token), 'The link itself is never stored');
    assert.equal(await resetPassword('x'.repeat(43), 'Fictional-1'), null);
    const attempts = await Promise.all([resetPassword(token, 'Fictional-2'), resetPassword(token, 'Fictional-3')]);
    assert.equal(attempts.filter(Boolean).length, 1);
    assert.notEqual(accounts.get('host').password, 'before');
    assert.deepEqual(revoked, ['host']);

    await db.query("UPDATE verification SET created_at = created_at - interval '2 minutes' WHERE id LIKE 'daymark.password-reset:request:%'");
    await requestPasswordReset('maya@example.invalid');
    const late = take()[0].text.match(/#token=([\w-]{43})$/)[1];
    await db.query("UPDATE verification SET expires_at = now() - interval '1 second' WHERE id LIKE 'daymark.password-reset:token:%'");
    assert.equal(await resetPassword(late, 'Fictional-4'), null);
  });

  await t.test('a guest can ask for the code again and book a second time straight away', async () => {
    const { createPublicBooking } = bookings;
    const ask = async (days, code, resend) => {
      const response = await createPublicBooking({
        hostId: 'host', eventTypeId: 'event', publicLink: { username: 'maya', eventSlug: 'intro' },
        startUtc: start(days), endUtc: new Date(start(days).getTime() + 1_800_000),
        inviteeName: 'Noor', inviteeEmail: 'noor@example.invalid', inviteeTimezone: 'Europe/Berlin', answers: [],
      }, { verificationCode: code, resendCode: resend });
      return { status: response.status, body: await response.json() };
    };
    await db.query("UPDATE event_type SET require_email_code = true WHERE id = 'event'");
    const code = () => take().find(({ to, subject }) => to.startsWith('noor') && /^Verify/.test(subject))?.text.match(/ (\d{6})$/m)[1];
    const later = () => db.query("UPDATE verification SET expires_at = expires_at - interval '31 seconds' WHERE id LIKE 'daymark.booking-recipient:%' AND value <> 'attempt'");
    assert.equal((await ask(30)).status, 202);
    const first = code();
    assert.equal((await ask(30, undefined, true)).status, 429, 'Only after a short wait');
    await later();
    assert.equal((await ask(30, undefined, true)).status, 202);
    const second = code();
    assert.notEqual(first, second);
    assert.equal((await ask(30, first)).status, 422, 'An older code no longer works');
    assert.equal((await ask(30, second)).status, 201);
    take();
    assert.equal((await ask(31, second)).status, 422, 'A used code no longer works');
    assert.equal((await ask(31)).status, 202);
    assert.equal((await ask(31, code())).status, 201);
    take();
    assert.equal((await ask(32)).status, 202);
    await later();
    assert.equal((await ask(32, undefined, true)).status, 429, 'One address still gets a limited number of codes');

    await db.query("DELETE FROM verification WHERE id LIKE 'daymark.booking-recipient:%'");
    take();
    assert.equal((await ask(32)).status, 202);
    const right = code(), wrong = right === '000000' ? '111111' : '000000';
    const guesses = await Promise.all(Array.from({ length: 12 }, () => ask(32, wrong)));
    assert.ok(guesses.every(({ status }) => status === 422));
    assert.equal((await ask(32, right)).status, 422, 'After five wrong codes the right one is closed too');
    assert.equal((await ask(32, undefined, true)).status, 429, 'A new code needs a short wait');
    const { rows: [{ value }] } = await db.query("SELECT value FROM verification WHERE id LIKE 'daymark.booking-recipient:%'");
    assert.equal(value, 'locked');
    await later();
    assert.equal((await ask(32, undefined, true)).status, 202);
    assert.equal((await ask(32, code())).status, 201);
    take();
    await db.query("UPDATE event_type SET require_email_code = false WHERE id = 'event'");
  });

  await t.test('without a code a guest books at once, and a typed address changes nothing that was there', async () => {
    const { createPublicBooking } = bookings;
    const { createContact } = await import('../server/contacts.ts');
    const { validateBookingInput } = await import('../server/bookings.ts');
    const fresh = () => db.query("DELETE FROM verification WHERE id LIKE 'daymark.open-booking:%'");
    const open = async (days, guest = {}, options = {}) => {
      const { hours = 0, ...details } = guest, startUtc = new Date(start(days).getTime() + hours * 3_600_000);
      try {
        const response = await createPublicBooking({
          hostId: 'host', eventTypeId: 'event', publicLink: { username: 'maya', eventSlug: 'intro' },
          startUtc, endUtc: new Date(startUtc.getTime() + 1_800_000),
          inviteeName: 'Stranger', inviteeEmail: 'known@example.invalid', inviteeTimezone: 'Europe/Berlin', answers: [], ...details,
        }, options);
        return { status: response.status, body: await response.json() };
      } catch (error) { return { status: error.name === 'Error' ? error.constructor.name : error.name }; }
    };
    await createContact('host', { name: 'Known Guest', email: 'known@example.invalid' });
    const first = await open(33), second = await open(34);
    assert.deepEqual([first.status, second.status], [201, 201], 'A normal second booking works');
    assert.deepEqual(Object.keys(first.body).sort(), ['confirmationToken', 'id']);
    assert.notEqual(first.body.confirmationToken, second.body.confirmationToken);
    const { rows } = await db.query("SELECT name FROM contact WHERE email = 'known@example.invalid'");
    assert.deepEqual(rows, [{ name: 'Known Guest' }]);
    const sent = take();
    assert.equal(sent.length, 4);
    for (const { to, text, html } of sent) if (to.startsWith('known')) assert.doesNotMatch(text + html, /Stranger/, 'The typed name never reaches the typed address');

    await fresh();
    const race = await Promise.all(Array.from({ length: 6 }, (_, index) => open(35, { inviteeEmail: `race${index}@example.invalid` })));
    assert.equal(race.filter(({ status }) => status === 201).length, 1, 'One time is booked once');
    take();

    await fresh();
    const { createBookingLink } = await import('../server/booking-links.ts');
    await createBookingLink('host', { kind: 'one_off', meetingName: 'Once', durationMinutes: 30, description: null, location: null, proposedStarts: [start(36), start(37)] });
    const { rows: [link] } = await db.query("SELECT id FROM booking_link WHERE meeting_name = 'Once'");
    const once = await Promise.all([36, 37].map(days => open(days, { eventTypeId: undefined, publicLink: undefined, bookingLinkId: link.id })));
    assert.equal(once.filter(({ status }) => status === 201).length, 1, `A one-off link works once: ${JSON.stringify(once)}`);
    await db.query('DELETE FROM booking_link');
    take();

    await fresh();
    const tries = [];
    for (let index = 0; index < 8; index++) tries.push((await open(38 + index, { inviteeEmail: 'eager@example.invalid' })).status);
    assert.deepEqual(tries, [201, 201, 201, 201, 201, 429, 429, 429], 'One address');
    const wait = async () => (await open(46, { inviteeEmail: 'eager@example.invalid' })).body.error;
    assert.match(await wait(), /Try again in 10 minutes, or contact the host/);
    await db.query("INSERT INTO verification (id, identifier, value, expires_at) SELECT id || '-' || n, identifier, value, now() at time zone 'utc' + interval '20 hours' FROM verification, generate_series(1, 10) n WHERE id LIKE 'daymark.open-booking:%' AND id = (SELECT min(id) FROM verification WHERE id LIKE 'daymark.open-booking:%')");
    assert.match(await wait(), /Try again in 24 hours, or contact the host/);
    await fresh();
    const sender = [];
    for (let index = 0; index < 14; index++) sender.push((await open(47 + Math.floor(index / 7), { hours: (index % 7) * 0.5, inviteeEmail: `s${index}@example.invalid` }, { sender: '192.0.2.7' })).status);
    assert.equal(sender.filter(status => status === 201).length, 12, 'One sender: ' + sender);
    assert.equal((await open(50, { inviteeEmail: 'neighbour@example.invalid' }, { sender: '192.0.2.8' })).status, 201, 'Somebody else still books');
    await fresh();
    for (let index = 0; index < 14; index++) assert.equal((await open(57 + Math.floor(index / 7), { hours: (index % 7) * 0.5, inviteeEmail: `u${index}@example.invalid` })).status, 201, 'Guests without a known sender do not share one limit');
    const { rows: kept } = await db.query("SELECT value FROM verification WHERE id LIKE 'daymark.open-booking:%'");
    assert.doesNotMatch(JSON.stringify(kept), /192\.0|@/, 'No address is stored readable');
    take();

    await fresh();
    await db.query("DELETE FROM booking_notification_reservation");
    let token = (await open(52, { inviteeEmail: 'target@example.invalid' })).body.confirmationToken;
    for (let index = 0; index < 10; index++) await bookings.rescheduleBookingByConfirmationToken({ confirmationToken: token, startUtc: start(index % 2 ? 52 : 53) });
    await assert.rejects(bookings.rescheduleBookingByConfirmationToken({ confirmationToken: token, startUtc: start(53) }), /many times/);
    assert.equal(take().filter(({ to }) => to.startsWith('target')).length, 10, 'One address gets at most ten emails a day');

    for (const name of ['Win https://bad.example', 'www.bad.example', 'Two\nlines']) assert.equal(validateBookingInput({ name, email: 'a@example.invalid', timezone: 'UTC', startUtc: start(55).toISOString(), answers: [] }, []).ok, false, name);
    await fresh();
    const mailFrom = process.env.NEANDER_EMAIL_FROM;
    delete process.env.NEANDER_EMAIL_FROM;
    const silent = await open(56, { inviteeEmail: 'silent@example.invalid' });
    process.env.NEANDER_EMAIL_FROM = mailFrom;
    assert.equal(silent.status, 201, 'Booking works without email');
    assert.equal(take().length, 0);
    await db.query("DELETE FROM booking WHERE invitee_name = 'Stranger'");
  });

  await t.test('a voter can change a vote, and a booked poll is not in its own way', async () => {
    const { requestPollVoteCode } = await import('../server/poll-vote-proof.ts');
    const { getPollResults } = await import('../server/polls.ts');
    await createPoll('host', { title: 'Retro', durationMinutes: 30, showVotes: true, options: [start(40).toISOString(), start(41).toISOString()] });
    const { rows: [poll] } = await db.query("SELECT id, token FROM poll WHERE title = 'Retro'");
    const { rows: options } = await db.query('SELECT id FROM poll_option WHERE poll_id = $1 ORDER BY start_utc', [poll.id]);
    const vote = async (option) => {
      assert.deepEqual(await requestPollVoteCode(poll.token, { email: 'ivo@example.invalid' }), { status: 202 });
      const code = take()[0].text.match(/^Neander Meeting Booking poll code: (\d{6})$/m)[1];
      return (await submitPollVote(poll.token, { name: 'Ivo', email: 'ivo@example.invalid', optionIds: [option], code })).status;
    };
    assert.equal(await vote(options[0].id), 201);
    assert.equal(await vote(options[1].id), 200);
    const counts = async () => (await getPollResults('host', poll.id)).results.map(({ voteCount, conflictsWithBooking }) => [voteCount, conflictsWithBooking]);
    assert.deepEqual(await counts(), [[0, false], [1, false]]);
    await bookPollOption({ hostId: 'host', pollId: poll.id, startUtc: start(41), extraAttendees: [] });
    assert.deepEqual(await counts(), [[0, false], [1, false]]);
    take();
  });

  await t.test('a poll code is six digits, only the newest works, and five wrong tries close it', async () => {
    const { requestPollVoteCode } = await import('../server/poll-vote-proof.ts');
    await createPoll('host', { title: 'Codes', durationMinutes: 30, showVotes: true, options: [start(44).toISOString(), start(45).toISOString()] });
    const { rows: [poll] } = await db.query("SELECT id, token FROM poll WHERE title = 'Codes'");
    const { rows: [option] } = await db.query('SELECT id FROM poll_option WHERE poll_id = $1 LIMIT 1', [poll.id]);
    const email = 'nia@example.invalid';
    const ask = async () => { const { status } = await requestPollVoteCode(poll.token, { email }); return [status, take()[0]?.text.match(/poll code: (\d{6})$/m)[1]]; };
    const vote = async code => { const { status, error } = await submitPollVote(poll.token, { name: 'Nia', email, optionIds: [option.id], code }); return [status, error]; };
    const wait = () => db.query("UPDATE verification SET created_at = created_at - interval '31 seconds'");
    const [, first] = await ask();
    assert.deepEqual(await ask(), [429, undefined]);
    await wait();
    const [status, second] = await ask();
    assert.equal(status, 202);
    if (first !== second) assert.equal((await vote(first))[0], 403, 'The older code no longer works');
    const wrong = second === '000000' ? '111111' : '000000';
    // All at once, so that nobody gets more tries by hurrying.
    const tries = await Promise.all(Array.from({ length: first === second ? 5 : 4 }, () => vote(wrong)));
    assert.ok(tries.every(([code]) => code === 403) && tries.some(([, error]) => /too many/.test(error)));
    assert.equal((await vote(second))[0], 403, 'A closed code does not work');
    await wait();
    const [, third] = await ask();
    assert.equal((await vote(`${third.slice(0, 3)} ${third.slice(3)}`))[0], 201);
    assert.equal((await vote(third))[0], 403, 'A code works once');
  });

  await t.test('one meeting can have a place of its own, and everybody hears about it once', async () => {
    const { id, confirmationToken } = await book(46);
    take();
    await bookings.changeBookingPlace({ hostId: 'host', bookingId: id, place: 'https://meet.example/room' });
    const changed = take();
    assert.deepEqual(changed.map(({ to }) => to), ['lena@example.invalid', 'maya@example.invalid']);
    for (const { text, file } of changed) { assert.match(text, /Where: https:\/\/meet.example\/room/); assert.match(file, /SEQUENCE:1[\s\S]*LOCATION:https/); }
    await bookings.changeBookingPlace({ hostId: 'host', bookingId: id, place: 'https://meet.example/room' });
    assert.equal(take().length, 0, 'The same place is no change');
    await bookings.rescheduleBookingByConfirmationToken({ confirmationToken, startUtc: start(47) });
    for (const { file } of take()) assert.match(file, /SEQUENCE:2[\s\S]*LOCATION:https/);
    await bookings.changeBookingPlace({ hostId: 'host', bookingId: id, place: null });
    for (const { text, file } of take()) { assert.doesNotMatch(text + file, /Room 2|meet.example/); assert.match(file, /SEQUENCE:3/); }
    await assert.rejects(bookings.changeBookingPlace({ hostId: 'somebody', bookingId: id, place: 'x' }));
    await bookings.cancelBookingAsHost({ hostId: 'host', bookingId: id });
    for (const { file } of take()) assert.match(file, /SEQUENCE:4/);
    await assert.rejects(bookings.changeBookingPlace({ hostId: 'host', bookingId: id, place: 'Late' }));

    await createPoll('host', { title: 'With a place', durationMinutes: 30, showVotes: true, location: 'Studio 4', options: [start(48).toISOString(), start(49).toISOString()] });
    const { rows: [poll] } = await db.query("SELECT id FROM poll WHERE title = 'With a place'");
    await bookPollOption({ hostId: 'host', pollId: poll.id, startUtc: start(48), extraAttendees: [{ name: 'Sam', email: 'sam@example.invalid' }] });
    for (const { text, file } of take()) assert.match(text + file, /Where: Studio 4[\s\S]*LOCATION:Studio 4/);
  });

  await t.test('a known contact and a deleted link are handled', async () => {
    const { createContact } = await import('../server/contacts.ts');
    const { isUniqueViolation, validateAvailabilityInput } = await import('../server/scheduling.ts');
    const { deleteBookingLink, listBookingLinks } = await import('../server/booking-links.ts');
    await createContact('host', { name: 'Twin', email: 'twin@example.invalid' });
    await assert.rejects(createContact('host', { name: 'Twin', email: 'twin@example.invalid' }), error => isUniqueViolation(error));
    await db.query("INSERT INTO booking_link (id, host_id, token, kind, status, event_type_id) VALUES ('sample-link', 'host', $1, 'event_type', 'active', 'event')", ['s'.repeat(32)]);
    assert.equal((await listBookingLinks('host')).length, 1);
    await deleteBookingLink('host', 'sample-link');
    assert.equal((await listBookingLinks('host')).length, 0);
    assert.match(validateAvailabilityInput({ ranges: [{ weekday: 2, startMinute: 600, endMinute: 540 }] }).error, /^Tuesday/);
  });
});
