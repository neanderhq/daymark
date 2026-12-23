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
assert.ok(mailboxToken && mailbox);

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

// Each certification publishes into a fresh Identity Platform tenant, so no host account exists
// until this run creates one. The host gets its own disposable inbox to verify the address; the
// approved inbox stays the booking guest, so host and guest mail never mix.
async function mailTm(path, token, { method = 'GET', body, status = 200 } = {}) {
  const headers = token ? { Authorization: 'Bearer ' + token } : {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await web('https://api.mail.tm' + path,
                             { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  assert.equal(response.status, status, 'Disposable mailbox ' + method + ' ' + path);
  return status === 204 ? null : response.json();
}

async function createHostInbox() {
  const domains = await mailTm('/domains');
  const domain = domains['hydra:member'].find(row => row.isActive && !row.isPrivate)?.domain;
  assert.ok(domain, 'Require a disposable mailbox domain');
  const credentials = { address: 'daymark-host-' + randomUUID() + '@' + domain, password: randomUUID() };
  const { id } = await mailTm('/accounts', null, { method: 'POST', body: credentials, status: 201 });
  const { token } = await mailTm('/token', null, { method: 'POST', body: credentials });
  return { id, address: credentials.address, token };
}

// Identity Platform action links name their tenant and API key; accept only this tenant's code.
async function verificationCode(host, config) {
  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline) {
    for (const listed of (await mailTm('/messages', host.token))['hydra:member']) {
      const message = await mailTm('/messages/' + encodeURIComponent(listed.id), host.token);
      // The default Identity Platform email may have no plain-text part.
      const content = [message.text ?? '', ...(message.html ?? [])].join('\n');
      for (const raw of content.match(/https:\/\/[^\s<>"']+/g) || []) {
        const outer = URL.parse(raw.replaceAll('&amp;', '&'));
        const action = outer && (URL.parse(outer.searchParams.get('link') ?? '') ?? outer);
        if (action?.searchParams.get('mode') !== 'verifyEmail' || !action.searchParams.get('oobCode')) continue;
        if (action.searchParams.get('tenantId') !== config.tenantId
          || action.searchParams.get('apiKey') !== config.apiKey) continue;
        return action.searchParams.get('oobCode');
      }
    }
    await delay(3_000);
  }
  assert.fail('The verification email for the new host did not arrive');
}

async function signIn(host) {
  const config = await data(await app('/api/auth/managed'), 200, 'Read the active Firebase binding');
  assert.ok(config.projectId && config.tenantId && config.apiKey && !config.emulatorUrl, 'Require native Identity Platform');
  const send = (action, fields) => web(
    'https://identitytoolkit.googleapis.com/v1/accounts:' + action + '?key=' + encodeURIComponent(config.apiKey),
    { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...fields, tenantId: config.tenantId }) },
  );
  const name = 'Daymark staging certification';
  const password = 'Daymark-cert-' + randomUUID();
  const created = await data(await send('signUp', { email: host.address, password, returnSecureToken: true }),
    200, 'Create the host account in this tenant');
  const unverified = await data(await app('/api/auth/managed', 'POST', {
    idToken: created.idToken, name, timezone: 'UTC',
  }), 403, 'An unverified address cannot open a session');
  assert.equal(unverified.code, 'EMAIL_VERIFICATION_REQUIRED');
  await data(await send('sendOobCode', { requestType: 'VERIFY_EMAIL', idToken: created.idToken }),
    200, 'Send the verification email');
  await data(await send('update', { oobCode: await verificationCode(host, config) }), 200, 'Verify the host address');
  const native = await data(await send('signInWithPassword', { email: host.address, password, returnSecureToken: true }),
    200, 'Sign in with the verified host');
  assert.equal(native.localId, created.localId);
  const account = await data(await send('lookup', { idToken: native.idToken }), 200, 'Read the host account');
  assert.ok(account.users?.some(user => user.localId === native.localId && user.emailVerified === true),
    'The host must have a verified email in the active tenant');
  const session = await app('/api/auth/managed', 'POST', { idToken: native.idToken, name, timezone: 'UTC' });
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

async function received(subject, deadline, excluded = new Set()) {
  while (Date.now() < deadline) {
    const page = await inbox('messages?page=1');
    const match = page['hydra:member'].find(message => !excluded.has(message.id) && message.subject === subject
      && message.to.some(recipient => recipient.address.toLowerCase() === mailbox.toLowerCase()));
    if (match) return match.id;
    await delay(10_000);
  }
  throw new Error('Expected live email did not arrive in the approved inbox');
}

async function certifyPollVote() {
  const { options, token, id } = await data(await app('/api/polls', 'POST', {
    title: 'Daymark certification poll', durationMinutes: 30, showVotes: true,
    options: [86_400_000, 90_000_000].map(offset => new Date(Date.now() + offset).toISOString()),
  }, true), 201, 'Create the staging poll');
  const path = '/api/public/polls/' + encodeURIComponent(token);
  const ballot = { name: 'Staging certification', email: mailbox, optionIds: [options[0].id] };
  try {
    const denied = await data(await app(path + '/vote', 'POST', ballot), 403, 'Deny a ballot without mailbox proof');
    assert.deepEqual((await data(await app(path), 200, 'Check the empty poll')).votes, []);

    const existing = new Set((await inbox('messages?page=1'))['hydra:member'].map(message => message.id));
    await data(await app(path + '/vote/request', 'POST', { email: mailbox }), 202, 'Request the confirmation email');
    const messageId = await received('Confirm your Neander Meeting Booking poll vote', Date.now() + 120_000, existing);
    const message = await inbox('messages/' + encodeURIComponent(messageId));
    const code = message.text?.match(/^([A-Za-z0-9_-]{22})\s*$/m)?.[1];
    if (!code) throw new Error('The staging inbox did not contain a poll confirmation code');
    await data(await app(path + '/vote', 'POST', { ...ballot, code }), 201, 'Record the verified vote');

    const unused = { ...ballot, email: 'unused-voter@example.invalid' };
    const usedDenial = await data(await app(path + '/vote', 'POST', ballot), 403, 'Deny an unverified request for a used address');
    const unusedDenial = await data(await app(path + '/vote', 'POST', unused), 403, 'Deny an unverified request for an unused address');
    assert.deepEqual(usedDenial, denied);
    assert.deepEqual(unusedDenial, denied);
    const { votes } = await data(await app(path), 200, 'Confirm the verified ballot stayed unchanged');
    assert.deepEqual(votes, [{ name: ballot.name, optionIds: ballot.optionIds }]);
  } finally {
    await data(await app('/api/polls/' + encodeURIComponent(id), 'DELETE', undefined, true), 200, 'Clean up the staging poll');
  }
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
const host = await createHostInbox();
try {
  const userId = await signIn(host);
  await certifyPollVote();
  console.log('PASS managed email and verified poll voting');
  const photoPath = '/api/profile/photo';
  const photo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
  const saved = await data(await app(photoPath, 'POST', photo, true), 201, 'Write the test photo to GCS');
  await data(await app(photoPath, 'POST', photo.subarray(0, 45), true), 400, 'Reject the incomplete replacement');
  const fetched = await app(photoPath, 'GET', undefined, true);
  assert.equal(fetched.status, 200, 'Read the staged bucket object');
  assert.equal(fetched.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await fetched.arrayBuffer()), photo);
  assert.match(saved.url, /^\/api\/profile\/photo\?v=\d+$/);
  const settings = await app('/settings', 'GET', undefined, true);
  assert.equal(settings.status, 200, 'Read the saved profile settings');
  assert.ok((await settings.text()).includes(`src="${saved.url}"`), 'Keep the saved profile photo URL');
  assert.equal((await app(photoPath)).status, 401);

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
  const details = {
    username: event.username, eventSlug: slug, startUtc: start, timezone: 'UTC',
    name: 'Staging certification', email: mailbox, answers: [],
  };
  const existingMail = new Set((await inbox('messages?page=1'))['hydra:member'].map(message => message.id));
  const pending = await data(await app('/api/public/bookings', 'POST', details), 202, 'Request booking email proof');
  assert.deepEqual(pending, { verificationRequired: true });
  const pendingAvailability = new URLSearchParams({
    username: event.username, eventSlug: slug, tz: 'UTC', date: start.slice(0, 10),
  });
  const { slots: pendingSlots } = await data(await app('/api/public/availability?' + pendingAvailability),
    200, 'Check that pending email proof leaves the slot open');
  assert.ok(pendingSlots.includes(start));
  const codeMail = await received('Verify your email for Neander Meeting Booking', Date.now() + 120_000, existingMail);
  const message = await inbox('messages/' + encodeURIComponent(codeMail));
  const bookingCode = message.text?.match(/^Neander Meeting Booking booking code: ([A-Za-z0-9_-]{16})\s*$/m)?.[1];
  if (!bookingCode) throw new Error('The staging inbox did not contain a booking code');
  const booking = await data(await app('/api/public/bookings', 'POST', { ...details, verificationCode: bookingCode }),
    201, 'Create the verified booking and schedule its reminder');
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
} finally {
  await mailTm('/accounts/' + encodeURIComponent(host.id), host.token, { method: 'DELETE', status: 204 });
}
