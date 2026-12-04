// Run against a private Neander staging candidate with native service bindings.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const origin = new URL(process.env.NEANDER_CERTIFICATION_ORIGIN);
assert.match(origin.origin, /^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.run\.app$/);
assert.equal(origin.href, origin.origin + '/');
const cloudToken = process.env.NEANDER_CERTIFICATION_ID_TOKEN;
const gmailToken = process.env.NEANDER_CERTIFICATION_MAIL_TOKEN;
const mailbox = process.env.NEANDER_CERTIFICATION_INBOX;
const email = process.env.NEANDER_CERTIFICATION_HOST_EMAIL;
const password = process.env.NEANDER_CERTIFICATION_HOST_PASSWORD;
assert.ok(cloudToken && gmailToken && mailbox && email && password);
assert.notEqual(email, mailbox, 'Use a dedicated app host and a separate test inbox');

async function web(url, options = {}) {
  return fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20_000), ...options });
}

async function data(response, expected, operation) {
  assert.equal(response.status, expected, operation);
  return response.json();
}

let cookie;
async function app(path, method = 'GET', body, authenticated = false) {
  const headers = { Origin: origin.origin, 'X-Serverless-Authorization': 'Bearer ' + cloudToken };
  if (authenticated) {
    assert.ok(cookie, 'Missing test app session');
    headers.Cookie = cookie;
  }
  if (body !== undefined && !Buffer.isBuffer(body)) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  return web(new URL(path, origin), { method, headers, body });
}

async function signIn() {
  const config = await data(await app('/api/auth/managed'), 200, 'Read the active Firebase binding');
  assert.ok(config.projectId && config.tenantId && config.apiKey && !config.emulatorUrl, 'Require native Identity Platform');
  const send = (action) => web(
    'https://identitytoolkit.googleapis.com/v1/accounts:' + action + '?key=' + encodeURIComponent(config.apiKey),
    { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, tenantId: config.tenantId, returnSecureToken: true }) },
  );
  let response = await send('signInWithPassword');
  if (response.status === 400) {
    const error = await response.json();
    assert.ok(['EMAIL_NOT_FOUND', 'INVALID_LOGIN_CREDENTIALS'].includes(error.error?.message),
      'Live fixture sign-in failed');
    response = await send('signUp');
  }
  const native = await data(response, 200, 'Authenticate the test account with native Firebase');
  const session = await app('/api/auth/managed', 'POST', {
    idToken: native.idToken, name: 'Daymark staging certification', timezone: 'UTC',
  });
  assert.equal(session.status, 200, 'Exchange the real Firebase token');
  cookie = session.headers.getSetCookie()[0]?.split(';', 1)[0];
  const profile = await data(await app('/api/me', 'GET', undefined, true), 200, 'Read the persisted app session');
  assert.equal(profile.id, native.localId, 'The app session must belong to the native account');
  return profile.id;
}

async function gmail(path) {
  return data(await web('https://gmail.googleapis.com/gmail/v1/users/me/' + path,
                        { headers: { Authorization: 'Bearer ' + gmailToken } }),
    200, 'Read the approved staging inbox');
}

async function received(subject, deadline) {
  const query = new URLSearchParams({ q: 'subject:"' + subject + '"', labelIds: 'INBOX', maxResults: '10' });
  while (Date.now() < deadline) {
    const { messages = [] } = await gmail('messages?' + query);
    for (const { id } of messages) {
      const detail = await gmail('messages/' + encodeURIComponent(id) + '?format=metadata&metadataHeaders=Subject&metadataHeaders=To');
      const header = (name) => detail.payload.headers.find(item => item.name.toLowerCase() === name)?.value;
      if (header('subject') === subject && header('to')?.toLowerCase().includes(mailbox.toLowerCase())) return id;
    }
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
    const slot = result.slots.find(value => Date.parse(value) >= now + 8 * 60_000 && Date.parse(value) < now + 40 * 60_000);
    if (slot) return slot;
  }
  throw new Error('No live reminder slot is available within the certification window');
}

const check = (reference) => ({ status: 'passed', reference });
const { emailAddress } = await gmail('profile');
assert.equal(emailAddress.toLowerCase(), mailbox.toLowerCase(), 'Unexpected destination inbox');
await data(await app('/api/health'), 200, 'Reach the private app with its workload credential');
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
const booking = await data(await app('/api/public/bookings', 'POST', {
  username: event.username, eventSlug: slug, startUtc: start, timezone: 'UTC',
  name: 'Staging certification', email: mailbox, answers: [],
}), 201, 'Create the real booking and schedule its reminder');
const path = '/api/public/bookings/' + encodeURIComponent(booking.confirmationToken);
try {
  assert.equal((await app('/booking/' + encodeURIComponent(booking.confirmationToken))).status, 200,
    'Reload the persisted booking');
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
