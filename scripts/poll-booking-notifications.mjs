import assert from 'node:assert/strict';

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
  const scheduled = ({ id }) => [...provider.state.schedules.values()]
    .some(({ Target }) => JSON.parse(Target.Input).bookingId === id);

  // Separate hosts share one destination allowance, including case variants.
  const crossHost = await Promise.all([
    create(owner, 20, mailbox), create(otherOwner, 21, mailbox.toUpperCase()),
  ]);
  const crossHostBookings = await Promise.all(crossHost.map(finalize));
  const [delivered] = crossHostBookings.filter(booking => mail(booking).length === 1);
  assert.ok(delivered, 'One confirmation and its reminder fit the destination allowance');
  assert.equal(mail(delivered)[0].payload.to[0], mailbox);
  assert.equal(writes(delivered).length, 1);
  const denied = crossHostBookings.find(booking => booking !== delivered);
  assert.equal(mail(denied).length, 0, 'An over-budget destination sends no booking mail');
  assert.equal(writes(denied).length, 0, 'An over-budget destination schedules no reminder');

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
  assert.equal(writes(throttled).length, 1);
  const hostDenied = sameHostBookings.find(booking => booking !== throttled);
  assert.equal(mail(hostDenied).length, 0, 'The host allowance is shared across destinations');
  assert.equal(writes(hostDenied).length, 0, 'The paired reminder is suppressed with its email');

  const { rowCount } = await db.query(
    "UPDATE booking_email SET next_attempt_at=now() WHERE booking_id=$1 AND status='pending'", [throttled.id],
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
  assert.equal(writes(throttled).length, 1, 'An over-budget change schedules no replacement reminder');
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
  assert.equal(writes(verifiedBooking).length, 1, 'The verified primary still gets a reminder');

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
  assert.equal(writes(afterWindow).length, 1);
  console.log('PASS poll booking notifications apply shared host and destination allowances');
}
