import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { SESv2Client } from '@aws-sdk/client-sesv2';
import { handler } from '../lambda/booking-reminder.mjs';

export async function checkPollBookingNotifications({ db, owner, otherOwner, anonymous, dateAt, provider, codeFor }) {
  const mailbox = 'booking-allowance@example.invalid';

  async function checked(response, status) {
    assert.equal(response.status(), status, await response.text());
    return response.json();
  }

  async function create(host, offset, recipient) {
    const title = `Notification allowance fixture ${offset}`;
    const startUtc = dateAt(offset, 10);
    const poll = await checked(await host.post('/api/polls', {
      data: { title, durationMinutes: 30, showVotes: true, options: [startUtc, dateAt(offset, 11)] },
    }), 201);
    return { host, poll, startUtc, title, recipient };
  }

  async function finalize(fixture) {
    const { host, poll, startUtc, recipient } = fixture;
    const { id } = await checked(await host.post(`/api/polls/${poll.id}/book`, {
      data: { startUtc, extraAttendees: [{ name: 'Fixture guest', email: recipient }] },
    }), 201);
    return { ...fixture, id };
  }

  const mail = ({ title }) => provider.state.attempts.filter(({ payload }) => payload.subject.endsWith(`: ${title}`));
  const writes = ({ id }) => provider.state.scheduleCalls.filter(({ method, body }) => (
    method !== 'DELETE' && JSON.parse(body.Target.Input).bookingId === id
  ));
  const reminder = ({ id }) => Array.from(provider.state.schedules.values(), ({ Target }) => JSON.parse(Target.Input))
    .find(event => event.bookingId === id);
  const scheduled = booking => Boolean(reminder(booking));

  async function withReminderMailFixture(check) {
    const sender = process.env.NEANDER_EMAIL_FROM;
    const configuration = process.env.AWS_SES_CONFIGURATION_SET;
    const send = SESv2Client.prototype.send;
    const attempts = [];
    try {
      process.env.NEANDER_EMAIL_FROM = 'daymark@example.invalid';
      process.env.AWS_SES_CONFIGURATION_SET = 'fixture-config';
      SESv2Client.prototype.send = async function (command) {
        attempts.push(command.input.Destination.ToAddresses);
        return { MessageId: 'fixture-reminder-message' };
      };
      await check(attempts);
    } finally {
      SESv2Client.prototype.send = send;
      if (sender === undefined) delete process.env.NEANDER_EMAIL_FROM;
      else process.env.NEANDER_EMAIL_FROM = sender;
      if (configuration === undefined) delete process.env.AWS_SES_CONFIGURATION_SET;
      else process.env.AWS_SES_CONFIGURATION_SET = configuration;
    }
  }

  // Earlier poll meetings emailed people the host added, so start with an unused allowance.
  await db.query('DELETE FROM booking_notification_reservation');

  // Separate hosts share one destination allowance, including case variants.
  const crossHost = await Promise.all([
    create(owner, 20, mailbox), create(otherOwner, 21, mailbox.toUpperCase()),
  ]);
  const crossHostBookings = await Promise.all(crossHost.map(finalize));
  const [delivered] = crossHostBookings.filter(booking => mail(booking).length === 1);
  assert.ok(delivered, 'One confirmation and its reminder fit the destination allowance');
  assert.equal(mail(delivered)[0].payload.to[0], mailbox);
  assert.equal(writes(delivered).length, 2, 'A day and an hour before');
  const denied = crossHostBookings.find(booking => booking !== delivered);
  assert.equal(mail(denied).length, 0, 'An over-budget destination sends no booking mail');
  assert.equal(writes(denied).length, 0, 'An over-budget destination schedules no reminder');
  const deniedEvent = { ...reminder(delivered), bookingId: denied.id };

  // The winning host has two units left, even across different destinations.
  const sameHost = await Promise.all([
    create(delivered.host, 22, 'booking-allowance-a@example.invalid'),
    create(delivered.host, 23, 'booking-allowance-b@example.invalid'),
  ]);
  provider.state.mail = 'rate-limited';
  let sameHostBookings;
  try {
    sameHostBookings = await Promise.all(sameHost.map(finalize));
  } finally {
    provider.state.mail = 'ok';
  }
  const [throttled] = sameHostBookings.filter(booking => mail(booking).length === 1);
  assert.ok(throttled, 'The remaining host allowance covers one more confirmation and reminder');
  assert.equal(writes(throttled).length, 2);
  const hostDenied = sameHostBookings.find(booking => booking !== throttled);
  assert.equal(mail(hostDenied).length, 0, 'The host allowance is shared across destinations');
  assert.equal(writes(hostDenied).length, 0, 'The paired reminder is suppressed with its email');
  const { rows: [held] } = await db.query(`
    SELECT r.id, r.expires_at::text AS expires_at
    FROM booking_notification_reservation r JOIN booking_email e ON r.id = 'reminder:' || e.id
    WHERE e.booking_id = $1
  `, [throttled.id]);
  await db.query("UPDATE booking_notification_reservation SET expires_at=now() - interval '1 second' WHERE id=$1", [held.id]);
  try {
    await withReminderMailFixture(async (attempts) => {
      const allowed = reminder(delivered);
      const results = await Promise.all([handler(allowed), handler(allowed)]);
      assert.equal(results.filter(result => result.messageId).length, 1);
      assert.deepEqual(attempts, [[mailbox]], 'Concurrent function invocations claim one SES attempt');
      // An entry that fired is gone from the Scheduler (ActionAfterCompletion).
      for (const [name, { Target }] of provider.state.schedules) if (JSON.parse(Target.Input).claimKey === allowed.claimKey) provider.state.schedules.delete(name);
      assert.deepEqual(await handler(deniedEvent), { skipped: true });
      assert.equal(attempts.length, 1, 'A booking without an approved reminder produces no SES attempt');
      assert.deepEqual(await handler(reminder(throttled)), { skipped: true });
      assert.equal(attempts.length, 1, 'An installed reminder with an expired reservation produces no SES attempt');
    });
  } finally {
    await db.query('UPDATE booking_notification_reservation SET expires_at=$2 WHERE id=$1', [held.id, held.expires_at]);
  }

  const { rowCount } = await db.query(
    "UPDATE booking_email SET next_attempt_at=now() WHERE booking_id=$1 AND status='pending' AND audience='guest'", [throttled.id],
  );
  assert.equal(rowCount, 1, 'The fictional throttle leaves an eligible outbox retry');
  await checked(await throttled.host.post('/api/settings/booking-emails'), 200);
  assert.equal(mail(throttled).length, 1, 'Retrying a throttled message requires another allowance');

  const nextStart = new Date(dateAt(25, 10));
  while ([0, 6].includes(nextStart.getUTCDay())) nextStart.setUTCDate(nextStart.getUTCDate() + 1);
  await checked(await throttled.host.post(`/api/bookings/${throttled.id}/reschedule`, {
    data: { startUtc: nextStart.toISOString() },
  }), 200);
  assert.equal(mail(throttled).length, 1, 'An over-budget change sends no mail');
  assert.equal(writes(throttled).length, 2, 'An over-budget change schedules no replacement reminder');
  assert.equal(scheduled(throttled), false, 'The superseded reminder is removed');
  await checked(await delivered.host.post(`/api/bookings/${delivered.id}/cancel`, { data: {} }), 200);
  assert.equal(mail(delivered).length, 1, 'An over-budget cancellation sends no mail');
  assert.equal(scheduled(delivered), false, 'Cancellation still removes the reminder');

  const verified = await create(delivered.host, 24, mailbox);
  const code = await codeFor(verified.poll, mailbox);
  await checked(await anonymous.post(`/api/public/polls/${verified.poll.token}/vote`, {
    data: { name: 'Verified voter', email: mailbox, code, optionIds: [verified.poll.options[0].id] },
  }), 201);
  const verifiedBooking = await finalize(verified);
  assert.equal(mail(verifiedBooking).length, 1, 'The verified primary still receives the confirmation');
  assert.equal(writes(verifiedBooking).length, 2, 'The verified primary still gets both reminders');
  await withReminderMailFixture(async (attempts) => {
    const result = await handler(reminder(verifiedBooking));
    assert.ok(result.messageId, 'The verified reminder is claimed while the allowance is exhausted');
    assert.deepEqual(attempts, [[mailbox]], 'The verified reminder reaches SES once');
  });

  const { rows: [window] } = await db.query(`
    SELECT max(expires_at) < (clock_timestamp() AT TIME ZONE 'UTC') + interval '25 hours' AS retired
    FROM booking_notification_reservation
    WHERE host_id = (SELECT host_id FROM booking WHERE id = $1)
  `, [delivered.id]);
  assert.equal(window.retired, true, 'Removed reminders release their future allowance after the current window');
  await db.query(`
    UPDATE booking_notification_reservation SET expires_at = (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 second'
    WHERE host_id = (SELECT host_id FROM booking WHERE id = $1)
  `, [delivered.id]);
  const afterWindow = await finalize(await create(delivered.host, 30, mailbox));
  assert.equal(mail(afterWindow).length, 1, 'Expired reservations restore the host and destination allowance');
  assert.equal(writes(afterWindow).length, 2);

  // The confirmation has aged out, while the installed future reminder still holds a unit.
  const { rows: [confirmation] } = await db.query(
    'SELECT id FROM booking_email WHERE booking_id=$1 AND revision=0 AND audience=\'guest\'', [afterWindow.id],
  );
  await db.query("UPDATE booking_notification_reservation SET expires_at=now() - interval '1 second' WHERE id=$1", [confirmation.id]);
  const replacement = new Date(dateAt(33, 10));
  while ([0, 6].includes(replacement.getUTCDay())) replacement.setUTCDate(replacement.getUTCDate() + 1);
  provider.state.rejectScheduleUpdate = true;
  try {
    await checked(await afterWindow.host.post(`/api/bookings/${afterWindow.id}/reschedule`, {
      data: { startUtc: replacement.toISOString() },
    }), 200);
  } finally {
    provider.state.rejectScheduleUpdate = false;
  }
  const { rows: [failed] } = await db.query(
    'SELECT array_agg(status) AS status, array_agg(installed_revision) AS installed FROM meeting_reminder WHERE booking_id=$1', [afterWindow.id],
  );
  assert.deepEqual(failed, { status: ['failed', 'failed'], installed: [0, 0] });
  assert.ok(scheduled(afterWindow), 'The failed change leaves the previously installed schedule');
  const { rows: [stillInstalled] } = await db.query(`
    SELECT expires_at > (now() AT TIME ZONE 'UTC') + interval '25 hours' AS held
    FROM booking_notification_reservation WHERE id=$1
  `, ['reminder:' + confirmation.id]);
  assert.equal(stillInstalled?.held, true, 'The installed reminder keeps its reservation until confirmed deletion');
  await checked(await afterWindow.host.post(`/api/bookings/${afterWindow.id}/cancel`, { data: {} }), 200);
  assert.equal(scheduled(afterWindow), false);
  const { rows: [original] } = await db.query(`
    SELECT expires_at BETWEEN now() + interval '23 hours' AND now() + interval '25 hours' AS retired
    FROM booking_notification_reservation WHERE id=$1
  `, ['reminder:' + confirmation.id]);
  assert.equal(original.retired, true, 'Confirmed deletion retires the installed reservation after a failed replacement');

  const superseded = await create(denied.host, 40, 'superseded-reminder@example.invalid');
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  provider.state.beforeMailResponse = async ({ subject }) => {
    if (subject !== `Booking confirmed: ${superseded.title}`) return;
    entered.resolve();
    await release.promise;
  };
  const finishing = finalize(superseded);
  let booked;
  try {
    await Promise.race([
      entered.promise,
      finishing.then(() => assert.fail('Expected the initial confirmation to pause at SES')),
      delay(15_000, undefined, { ref: false }).then(() => assert.fail('Initial confirmation did not reach SES')),
    ]);
    const { rows: [initial] } = await db.query(`
      SELECT e.booking_id AS id, r.id AS reservation_id,
             r.expires_at > (now() AT TIME ZONE 'UTC') + interval '25 hours' AS future
      FROM booking b JOIN booking_email e ON e.booking_id = b.id
      JOIN booking_notification_reservation r ON r.id = 'reminder:' || e.id
      WHERE b.poll_id = $1 AND e.revision = 0
    `, [superseded.poll.id]);
    assert.ok(initial?.future, 'The initial revision reserved its future reminder');
    await checked(await superseded.host.post(`/api/bookings/${initial.id}/cancel`, { data: {} }), 200);
    assert.equal(writes(initial).length, 0, 'Cancellation committed before the first Scheduler write');
    const { rows: [skipped] } = await db.query(`
      SELECT expires_at BETWEEN (now() AT TIME ZONE 'UTC') + interval '23 hours'
                             AND (now() AT TIME ZONE 'UTC') + interval '25 hours' AS retired
      FROM booking_notification_reservation WHERE id = $1
    `, [initial.reservation_id]);
    assert.equal(skipped?.retired, true, 'A skipped revision releases its future reservation within the rolling window');
  } finally {
    release.resolve();
    delete provider.state.beforeMailResponse;
    booked = await finishing;
  }
  assert.equal(writes(booked).length, 0, 'The superseded revision never installs a reminder');
  console.log('PASS poll booking notifications apply shared host and destination allowances');
}
