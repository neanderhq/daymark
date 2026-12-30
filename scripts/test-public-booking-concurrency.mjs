import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import { Client } from 'pg';
import { deliveredVerificationCode } from './booking-verification-fixture.mjs';
import { seedPollVoteProof } from './poll-ballot-budget.mjs';
import { controlledProviders } from './test-milestone-providers.mjs';

const databaseUrl = process.env.NEANDER_TEMPLATE_TEST_DATABASE_URL;
assert.ok(databaseUrl && new URL(databaseUrl).hostname === '127.0.0.1', 'Use a disposable loopback database');
assert.equal(process.env.DATABASE_URL, databaseUrl);

// Load the production route handlers in Node so the test can inspect the
// application's own pool without adding a runtime endpoint or a test setting.
const serverPath = new URL('../server/', import.meta.url).href;
const publicApiPath = new URL('../app/api/public/', import.meta.url).href;
const directPath = new URL('../app/api/public/bookings/route.ts', import.meta.url).href;
const linkPath = new URL('../app/api/public/booking-links/[token]/route.ts', import.meta.url).href;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(serverPath) || context.parentURL?.startsWith(publicApiPath)) {
      if (specifier.startsWith('.') && !/\.[cm]?[jt]sx?$/.test(specifier)) {
        return nextResolve(specifier + '.ts', context);
      }
    }
    return nextResolve(specifier, context);
  },
});

const { POST: submitDirect } = await import(directPath);
const { POST: submitLink } = await import(linkPath);
const { POST: submitVote } = await import('../app/api/public/polls/[token]/vote/route.ts');
const { POST: requestVoteCode } = await import('../app/api/public/polls/[token]/vote/request/route.ts');
const { getDb } = await import('../server/db.ts');
const { user } = await import('../server/schema.ts');
const { bookPollOption, createPoll } = await import('../server/polls.ts');
const { completeGoogleCalendar, snapshotBookingCalendar, startGoogleCalendar } = await import('../server/google-calendar.ts');
hooks.deregister();

const db = new Client({ connectionString: databaseUrl, options: '-c timezone=UTC' });
const provider = await controlledProviders({ proxyMail: false });
const host = 'booking-' + randomUUID();
const otherHost = 'other-' + host;
const token = randomUUID().replaceAll('-', '');
const onceToken = randomUUID().replaceAll('-', '');
const session = randomUUID();
const date = new Date(Date.now() + 14 * 86_400_000);
const at = (hour, minute = 0) => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), hour, minute)).toISOString();
const address = label => `${label}-${host}@example.invalid`;

Object.assign(process.env, {
  DAYMARK_APP_URL: 'http://127.0.0.1:8080',
  DAYMARK_APP_SECRET: 'fictional-daymark-booking-fixture-secret',
  DAYMARK_TEST_PROVIDER_ORIGIN: provider.origin,
  DAYMARK_TEST_SES_ORIGIN: provider.origin,
  DAYMARK_GOOGLE_CLIENT_ID: 'fictional-google-client',
  DAYMARK_GOOGLE_CLIENT_SECRET: 'fictional-google-secret',
  AWS_REGION: 'ap-south-1',
  AWS_ACCESS_KEY_ID: 'fixture-daymark',
  AWS_SECRET_ACCESS_KEY: 'fictional-test-secret-only',
  NEANDER_EMAIL_FROM: 'daymark@example.invalid',
  AWS_SES_CONFIGURATION_SET: 'fixture-config',
});
const pool = getDb().$client;

function post(path, details) {
  return new Request(new URL(path, process.env.DAYMARK_APP_URL), {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: process.env.DAYMARK_APP_URL },
    body: JSON.stringify(details),
  });
}
const detailsAt = (label, hour) => ({
  name: 'Morgan Ellis', timezone: 'UTC', answers: [], email: address(label), startUtc: at(hour),
});
const direct = details => submitDirect(post('/api/public/bookings', { ...details, username: host, eventSlug: 'intro' }));
const linked = details => submitLink(post('/api/public/booking-links/' + token, details), { params: Promise.resolve({ token }) });
const readCode = email => deliveredVerificationCode(provider.state.deliveries, email);

async function expectStatus(promise, status) {
  const response = await promise;
  assert.equal(response.status, status);
  await response.body?.cancel();
}

async function bounded(work, label) {
  const timer = new AbortController();
  try {
    return await Promise.race([work, delay(2_000, undefined, { signal: timer.signal }).then(() => assert.fail(label))]);
  } finally {
    timer.abort();
  }
}

async function withHostLock(work) {
  await db.query('BEGIN');
  try {
    await db.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [host]);
    return await work();
  } finally {
    await db.query('ROLLBACK');
  }
}

async function whileCalendarPending(count, jobs, inspect = () => {}) {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let received = 0;
  provider.state.beforeBusyResponse = () => {
    if (++received === count) entered.resolve();
    return release.promise;
  };
  const pending = Promise.all(jobs.map(job => job()));
  pending.catch(() => {});
  try {
    await bounded(entered.promise, 'All expected free/busy calls must reach the fixture');
    await inspect();
  } finally {
    release.resolve();
    delete provider.state.beforeBusyResponse;
    await pending.catch(() => {});
  }
  return pending;
}

async function expectProofSurvives(details, failedAttempt) {
  await expectStatus(direct(details), 202);
  const verified = { ...details, verificationCode: readCode(details.email) };
  await expectStatus(failedAttempt(verified), 503);
  const { rowCount } = await db.query('SELECT 1 FROM booking WHERE host_id=$1 AND invitee_email=$2', [host, details.email]);
  assert.equal(rowCount, 0, 'Calendar failure must leave the slot unwritten');
  await expectStatus(direct(verified), 201);
}

async function checkPollFinalizationLock() {
  await db.query('UPDATE event_type SET is_default=true WHERE id=$1', [host]);
  const created = await createPoll(host, {
    title: 'Finalization lock fixture', durationMinutes: 30, showVotes: false, options: [at(16), at(17)],
  });
  assert.ok(created.ok);
  const poll = created.value;
  const path = `/api/public/polls/${poll.token}/vote`;
  const context = { params: Promise.resolve({ token: poll.token }) };
  const vote = (email, code) => submitVote(post(path, {
    name: 'Fixture voter', email, code, optionIds: [poll.options[0].id],
  }), context);
  const requestCode = email => requestVoteCode(post(`${path}/request`, { email }), context);
  const voter = address('poll-voter');
  const voterProof = await seedPollVoteProof(db, poll, voter);
  const lateVoter = address('late-poll-voter');
  const lateProof = await seedPollVoteProof(db, poll, lateVoter);

  await expectStatus(vote(voter, voterProof), 201);
  await expectStatus(vote(voter, voterProof), 403);
  const mailAttempts = provider.state.attempts.length;
  await whileCalendarPending(1, [() => bookPollOption({
    hostId: host, pollId: poll.id, startUtc: new Date(at(16)),
  })], async () => {
    await bounded(Promise.all([
      expectStatus(vote(lateVoter, lateProof), 503),
      expectStatus(requestCode(address('poll-code')), 503),
      expectStatus(vote(address('wrong-poll-mailbox'), lateProof), 403),
      getDb().select({ id: user.id }).from(user).where(eq(user.id, otherHost))
        .then(rows => assert.deepEqual(rows, [{ id: otherHost }])),
    ]), 'Public poll requests and unrelated host work must finish while the calendar response is held');
    assert.equal(provider.state.attempts.length, mailAttempts, 'A busy poll must not send a voting code');
  });
  await expectStatus(vote(lateVoter, lateProof), 400);
  await expectStatus(requestCode(address('poll-code')), 400);
  const ballots = await db.query('SELECT email FROM poll_vote WHERE poll_id=$1', [poll.id]);
  assert.deepEqual(ballots.rows, [{ email: voter }], 'Only the ballot accepted before finalization is stored');
  console.log('PASS public poll contention is retryable while finalization holds the lock, and closed polls reject late votes');
}

try {
  await db.connect();
  await db.query('INSERT INTO "user"(id, name, email, username) VALUES ($1, $1, $2, $1), ($3, $3, $4, $3)',
    [host, address('host'), otherHost, address('other-host')]);
  await db.query("INSERT INTO session(id, token, expires_at, user_id, updated_at) VALUES ($1, $1, now() + interval '1 day', $2, now())", [session, host]);
  await db.query("INSERT INTO event_type(id, user_id, name, slug, duration_minutes, require_email_code) VALUES ($1, $2, 'Introduction', 'intro', 30, true)", [host, host]);
  await db.query('INSERT INTO availability_range(id, user_id, weekday, start_minute, end_minute) VALUES ($1, $1, $2, 540, 1080)', [host, date.getUTCDay()]);
  await db.query(`INSERT INTO booking_link(id, token, host_id, kind, event_type_id) VALUES ($1, $2, $1, 'event_type', $1)`, [host, token]);
  await db.query('INSERT INTO availability_rule(id, user_id) VALUES ($1, $1)', [host]);
  const authorization = new URL(await startGoogleCalendar(host, session));
  assert.equal(await completeGoogleCalendar(host, session, authorization.searchParams.get('state'), provider.issueCode(authorization), false), 'connected');

  const directInvitee = detailsAt('direct-proof', 9);
  const linkInvitee = detailsAt('link-proof', 9);
  const beforeProof = provider.state.busyRequests.length;
  await withHostLock(() => bounded(Promise.all([
    expectStatus(direct(directInvitee), 202),
    expectStatus(linked(linkInvitee), 202),
  ]), 'Both routes must issue proof while the host row is locked'));
  await withHostLock(() => bounded(Promise.all([
    expectStatus(direct({ ...directInvitee, verificationCode: readCode(linkInvitee.email) }), 422),
    expectStatus(linked({ ...linkInvitee, verificationCode: readCode(directInvitee.email) }), 422),
  ]), 'Both routes must reject a wrong mailbox proof while the host row is locked'));
  assert.equal(provider.state.busyRequests.length, beforeProof, 'Proof handling must not call Google');
  console.log('PASS both public routes issue and validate mailbox proof independently of the host lock');

  const interval = { start: new Date(at(9)), end: new Date(at(10)) };
  await whileCalendarPending(pool.options.max, Array.from({ length: pool.options.max }, () =>
    () => snapshotBookingCalendar(host, interval)), async () => {
    assert.equal(pool.idleCount, pool.totalCount, 'Pending provider calls must return every PostgreSQL client to the pool');
    const unrelated = await bounded(getDb().select({ id: user.id }).from(user).where(eq(user.id, otherHost)),
      'An unrelated host must be able to use the application pool');
    assert.deepEqual(unrelated, [{ id: otherHost }]);
  });
  console.log('PASS unrelated-host database work while calendar reads equal the pool capacity');

  const sameSlot = [detailsAt('first-guest', 9), detailsAt('second-guest', 9)];
  for (const details of sameSlot) await expectStatus(direct(details), 202);
  const competingForSlot = await whileCalendarPending(2, sameSlot.map(details =>
    () => direct({ ...details, verificationCode: readCode(details.email) })));
  assert.deepEqual(competingForSlot.map(response => response.status).sort(), [201, 409]);
  const slot = await db.query('SELECT 1 FROM booking WHERE host_id=$1 AND start_utc=$2', [host, at(9)]);
  assert.equal(slot.rowCount, 1, 'Two valid proofs cannot double-book a slot');
  console.log('PASS concurrent submissions with distinct proofs cannot double-book a slot');

  // Both starts precede the host's 09:00 opening. The 08:45 meeting would overlap the booking just created.
  const outsideHours = detailsAt('outside-hours', 8);
  const beforeOpening = await direct(outsideHours);
  const overlapsOpening = await direct({ ...outsideHours, startUtc: at(8, 45) });
  assert.equal(beforeOpening.status, 400);
  assert.equal(overlapsOpening.status, beforeOpening.status);
  const unavailableBody = await beforeOpening.json();
  assert.deepEqual(unavailableBody, { error: 'Choose an available time.' });
  assert.deepEqual(await overlapsOpening.json(), unavailableBody);
  console.log('PASS unavailable public booking starts return uniform responses before mailbox proof');

  const proof = { ...directInvitee, verificationCode: readCode(directInvitee.email) };
  const competing = await whileCalendarPending(2, [
    () => direct({ ...proof, startUtc: at(10) }),
    () => linked({ ...proof, startUtc: at(11) }),
  ]);
  assert.deepEqual(competing.map(response => response.status).sort(), [201, 422]);
  const bookings = await db.query('SELECT 1 FROM booking WHERE host_id=$1 AND invitee_email=$2', [host, proof.email]);
  assert.equal(bookings.rowCount, 1, 'One proof can create only one booking even when both slots are free');
  console.log('PASS concurrent submissions that passed early validation cannot consume the same proof twice');

  await expectProofSurvives(detailsAt('expanded-buffer', 13), async verified => {
    try {
      const [result] = await whileCalendarPending(1, [() => direct(verified)], async () => {
        await db.query('UPDATE availability_rule SET buffer_after_minutes=15 WHERE user_id=$1', [host]);
      });
      return result;
    } finally {
      await db.query('UPDATE availability_rule SET buffer_after_minutes=0 WHERE user_id=$1', [host]);
    }
  });
  console.log('PASS calendar snapshot with insufficient coverage leaves proof available for retry');

  await expectProofSurvives(detailsAt('expired-snapshot', 14), verified => withHostLock(async () => {
    const entered = Promise.withResolvers();
    provider.state.beforeBusyResponse = () => entered.resolve();
    const pending = direct(verified);
    pending.catch(() => {});
    try {
      await bounded(entered.promise, 'The calendar snapshot must start before the host lock becomes available');
      // Let the provider answer immediately, then keep the writer queued long
      // enough for the snapshot to age while it waits for the host lock.
      await delay(10_200);
    } finally {
      delete provider.state.beforeBusyResponse;
    }
    return { pending };
  }).then(({ pending }) => pending));
  console.log('PASS over-age snapshot leaves proof available for retry');

  await expectProofSurvives(detailsAt('provider-budget', 15), async verified => {
    await db.query("UPDATE google_calendar_connection SET access_expires_at=now()-interval '1 minute' WHERE host_id=$1", [host]);
    const beforeRefresh = provider.state.refreshed;
    const beforeBusy = provider.state.busyRequests.length;
    provider.state.beforeRefreshResponse = () => delay(2_650);
    provider.state.beforeBusyResponse = () => delay(2_650);
    try {
      const result = await direct(verified);
      assert.equal(provider.state.refreshed - beforeRefresh, 1);
      assert.equal(provider.state.busyRequests.length - beforeBusy, 1, 'Refresh must complete and leave only the remaining budget for free/busy');
      return result;
    } finally {
      delete provider.state.beforeRefreshResponse;
      delete provider.state.beforeBusyResponse;
    }
  });
  console.log('PASS refresh and free/busy share a deadline and leave proof available for retry');

  // Without the email code the same locks protect the slot, and a one-off link still works once.
  await db.query('UPDATE event_type SET require_email_code=false WHERE id=$1', [host]);
  await db.query(`INSERT INTO booking_link(id, token, host_id, kind, meeting_name, duration_minutes, proposed_starts)
    VALUES ($1, $1, $2, 'one_off', 'Fixture meeting', 30, array[$3::timestamp, $4::timestamp, $5::timestamp])`, [onceToken, host, at(12), at(17), at(17, 30)]);
  const once = details => submitLink(post('/api/public/booking-links/' + onceToken, details), { params: Promise.resolve({ token: onceToken }) });
  const mailedCodes = provider.state.attempts.filter(({ payload }) => payload.subject.startsWith('Verify')).length;
  const openRace = await whileCalendarPending(3, [
    () => direct(detailsAt('open-first', 12)), () => direct(detailsAt('open-second', 12)), () => once(detailsAt('open-link', 12)),
  ]);
  assert.deepEqual(openRace.map(response => response.status).sort(), [201, 409, 409]);
  if (openRace[2].status === 409) {
    const attempts = await whileCalendarPending(2, [() => once(detailsAt('open-link', 17)), () => once({ ...detailsAt('open-link-again', 17), startUtc: at(17, 30) })]);
    assert.deepEqual(attempts.map(response => response.status).sort(), [201, 410]);
  }
  await expectStatus(once(detailsAt('open-link-late', 17)), 410);
  const linkBookings = await db.query('SELECT 1 FROM booking WHERE booking_link_id=$1', [onceToken]);
  assert.equal(linkBookings.rowCount, 1, 'A one-off link creates one booking');
  assert.equal(provider.state.attempts.filter(({ payload }) => payload.subject.startsWith('Verify')).length, mailedCodes, 'No code is sent');
  console.log('PASS concurrent submissions without an email code cannot double-book a slot or reuse a one-off link');
  await checkPollFinalizationLock();
} finally {
  await provider.close();
  await pool.end();
  await db.end();
}
