// Run against a Neander staging publication with native service bindings.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const origin = new URL(process.env.NEANDER_CERTIFICATION_ORIGIN);
assert.equal(origin.protocol, 'https:');
assert.equal(origin.href, origin.origin + '/');
const mailboxToken = process.env.NEANDER_CERTIFICATION_MAIL_TOKEN;
const mailbox = process.env.NEANDER_CERTIFICATION_INBOX;
const email = process.env.NEANDER_CERTIFICATION_HOST_EMAIL;
const password = process.env.NEANDER_CERTIFICATION_HOST_PASSWORD;
assert.ok(mailboxToken && mailbox && email && password);
assert.notEqual(email, mailbox, 'Use a dedicated app host and a separate test inbox');

async function web(url, options = {}) {
  return fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20_000), ...options });
}

async function data(response, expected, operation) {
  assert.equal(response.status, expected, operation);
  return response.json();
}

let cookie;
const edgeRetryDelays = [1000, 2000, 4000, 8000, 15000, 15000];

function isEdgeFallback(response) {
  return response.status === 404 &&
    /^neutral-edge-[a-z0-9-]+-v1$/.test(response.headers.get('x-neander-route-proof') ?? '');
}

async function app(path, method = 'GET', body, authenticated = false) {
  const headers = { Origin: origin.origin };
  if (authenticated) {
    assert.ok(cookie, 'Missing test app session');
    headers.Cookie = cookie;
  }
  if (body !== undefined && !Buffer.isBuffer(body)) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const url = new URL(path, origin);
  const options = { method, headers, body };
  let response = await web(url, options);
  if (method !== 'GET') return response;
  for (const wait of edgeRetryDelays) {
    if (!isEdgeFallback(response)) break;
    await response.body?.cancel();
    await delay(wait);
    response = await web(url, options);
  }
  return response;
}

async function signIn() {
  const config = await data(await app('/api/auth/managed'), 200, 'Read the active Firebase binding');
  assert.ok(config.projectId && config.tenantId && config.apiKey && !config.emulatorUrl, 'Require native Identity Platform');
  const send = (action, fields) => web(
    'https://identitytoolkit.googleapis.com/v1/accounts:' + action + '?key=' + encodeURIComponent(config.apiKey),
    { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...fields, tenantId: config.tenantId }) },
  );
  const native = await data(await send('signInWithPassword', { email, password, returnSecureToken: true }),
    200, 'Sign in with the pre-provisioned staging host in the active tenant');
  const account = await data(await send('lookup', { idToken: native.idToken }), 200, 'Read the staging host account');
  assert.ok(account.users?.some(user => user.localId === native.localId && user.emailVerified === true),
    'The staging host fixture must have a verified email in the active tenant');
  const session = await app('/api/auth/managed', 'POST', {
    idToken: native.idToken, name: 'Daymark staging certification', timezone: 'UTC',
  });
  assert.equal(session.status, 200, 'Exchange the real Firebase token');
  cookie = session.headers.getSetCookie()[0]?.split(';', 1)[0];
  const profile = await data(await app('/api/me', 'GET', undefined, true), 200, 'Read the persisted app session');
  assert.equal(profile.id, native.localId, 'The app session must belong to the native account');
  return profile.id;
}

async function inbox(path) {
  return data(await web('https://api.mail.tm/' + path,
                        { headers: { Authorization: 'Bearer ' + mailboxToken } }),
    200, 'Read the approved staging inbox');
}

async function received(subject, deadline, since = 0) {
  while (Date.now() < deadline) {
    const page = await inbox('messages?page=1');
    const match = page['hydra:member'].find(message => message.subject === subject
      && Date.parse(message.createdAt) >= since
      && message.to.some(recipient => recipient.address.toLowerCase() === mailbox.toLowerCase()));
    if (match) return match.id;
    await delay(10_000);
  }
  throw new Error('Expected live email did not arrive in the approved inbox');
}

async function chooseBooking(username, slug) {
  const now = Date.now();
  for (const offset of [0, 86_400_000]) {
    const query = new URLSearchParams({ username, eventSlug: slug, tz: 'UTC',
                                      date: new Date(now + offset).toISOString().slice(0, 10) });
    const result = await data(await app('/api/public/availability?' + query), 200, 'Read persisted availability');
    const slot = result.slots.find((value, index) => {
      const start = Date.parse(value);
      return start >= now + 12 * 60_000 && start < now + 40 * 60_000
        && Date.parse(result.slots[index + 1]) === start + 5 * 60_000;
    });
    if (slot) return slot;
  }
  throw new Error('No live reminder slot is available within the certification window');
}

const check = (reference) => ({ status: 'passed', reference });
const { address } = await inbox('me');
assert.equal(address.toLowerCase(), mailbox.toLowerCase(), 'Unexpected destination inbox');
await data(await app('/api/health'), 200, 'Reach the published staging app');
const seed = new URLSearchParams({ username: 'maya-chen', eventSlug: 'discovery-call', tz: 'UTC',
                                  date: new Date().toISOString().slice(0, 10) });
await data(await app('/api/public/availability?' + seed), 200, 'Read the seeded scheduling page');
const userId = await signIn();
const photo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+Kv9kAAAAASUVORK5CYII=', 'base64');
await data(await app('/api/profile/photo', 'POST', photo, true), 201, 'Write the test photo to GCS');
const fetched = await app('/api/profile/photo', 'GET', undefined, true);
assert.equal(fetched.status, 200, 'Read the staged bucket object');
assert.deepEqual(Buffer.from(await fetched.arrayBuffer()), photo);
assert.equal((await app('/api/profile/photo')).status, 401);

const title = 'Daymark certification ' + randomUUID();
const slug = 'staging-certification';
const event = await data(await app('/api/event-type', 'PATCH', {
  name: title, slug, durationMinutes: 5, description: '', location: 'Staging test', active: true,
}, true), 200, 'Configure the dedicated test scheduling page');
await data(await app('/api/availability', 'PUT', {
  ranges: Array.from({ length: 7 }, (_, weekday) => ({ weekday, startMinute: 0, endMinute: 1439 })),
}, true), 200, 'Save test availability');
await data(await app('/api/availability/rules', 'PUT', {
  bufferBeforeMinutes: 0, bufferAfterMinutes: 0, minimumNoticeHours: 0, bookingHorizonDays: 2,
  startTimeIncrementMinutes: 5, dailyMeetingLimit: null, weeklyMeetingLimit: null, monthlyMeetingLimit: null,
}, true), 200, 'Save test scheduling rules');
const start = await chooseBooking(event.username, slug);
const bookingDetails = {
  username: event.username, eventSlug: slug, startUtc: start, timezone: 'UTC',
  name: 'Staging certification', email: mailbox, answers: [],
};
const requestedAt = Math.floor(Date.now() / 1000) * 1000;
const pending = await data(await app('/api/public/bookings', 'POST', bookingDetails), 202, 'Request recipient proof');
assert.deepEqual(pending, { verificationRequired: true });
const pendingAvailability = new URLSearchParams({ username: event.username, eventSlug: slug, tz: 'UTC', date: start.slice(0, 10) });
const unreserved = await data(await app('/api/public/availability?' + pendingAvailability), 200, 'Read availability while proof is pending');
assert.ok(unreserved.slots.includes(start), 'The unverified request leaves the slot available');
const verificationId = await received('Verify your email for Daymark', Date.now() + 180_000, requestedAt);
const verification = await inbox('messages/' + encodeURIComponent(verificationId));
const verificationCode = verification.text?.match(/^Daymark booking code: ([A-Za-z0-9_-]{16})\r?$/m)?.[1];
assert.ok(verificationCode, 'The approved inbox received a booking code');
const booking = await data(await app('/api/public/bookings', 'POST', {
  ...bookingDetails, verificationCode,
}), 201, 'Create the verified booking and schedule its reminder');
const path = '/api/public/bookings/' + encodeURIComponent(booking.confirmationToken);
try {
  assert.equal((await app('/booking/' + encodeURIComponent(booking.confirmationToken))).status, 200,
    'Reload the persisted booking');
  const date = start.slice(0, 10);
  const nearby = new Date(Date.parse(start) + 5 * 60_000).toISOString();
  const availability = new URLSearchParams({ username: event.username, eventSlug: slug, tz: 'UTC', date });
  const { slots: newBookingSlots } = await data(await app('/api/public/availability?' + availability), 200,
    'Load new-booking availability');
  assert.ok(!newBookingSlots.includes(start) && newBookingSlots.includes(nearby),
    'New-booking availability should hide the booked start and offer the nearby slot');
  availability.set('rescheduleToken', booking.confirmationToken);
  const { slots } = await data(await app('/api/public/availability?' + availability), 200,
    'Load guest reschedule availability for the booking day');
  assert.ok(!slots.includes(start) && slots.includes(nearby),
    'Guest reschedule day should hide the current start and offer the nearby slot');
  availability.delete('date');
  availability.set('month', date.slice(0, 7));
  const { days } = await data(await app('/api/public/availability?' + availability), 200,
    'Load guest reschedule availability for the booking month');
  assert.ok(!days[date].includes(start) && days[date].includes(nearby),
    'Guest reschedule month should hide the current start and offer the nearby slot');
  const unchanged = await data(await app(path + '/reschedule', 'POST', { startUtc: start }), 409,
    'Reject an unchanged-time submission from a stale client');
  assert.equal(unchanged.error, 'Choose an available time in the future.');
  const confirmation = await received('Booking confirmed: ' + title, Date.now() + 180_000);
  const reminder = await received('Meeting reminder: ' + title, Date.parse(start) + 120_000);
  await writeFile(process.argv[2], JSON.stringify({
    database: check(booking.id),
    auth: check(userId),
    storage: check(createHash('sha256').update(photo).digest('hex')),
    email: check(confirmation),
    scheduling: check(reminder),
    functions: check(reminder),
  }));
} finally {
  await data(await app(path + '/cancel', 'POST', { reason: 'Staging certification completed' }), 200,
    'Clean up the certification booking');
  await data(await app('/api/auth/managed', 'DELETE', undefined, true), 200, 'Close the test session');
}
