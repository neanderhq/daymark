import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { guestPhotoMark } from '../server/public-pictures.ts';

const origin = 'https://daymark.example';
const guest = 'inbox@example.test';
const host = 'owner@example.test';
const names = ['auth', 'database', 'email', 'functions', 'scheduling', 'storage'];

// Protocol fixture only: these checks do not claim live provider delivery.
async function certify(t, { missingHost = false } = {}) {
  // Midday UTC keeps every offered slot on one date.
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 5, 12, 0, 0) });
  const directory = await mkdtemp(join(tmpdir(), 'daymark-certification-'));
  t.after(() => rm(directory, { recursive: true }));
  const report = join(directory, 'result.json');
  t.mock.property(process, 'argv', [process.execPath, 'certify.mjs', report]);
  t.mock.property(process, 'env', {
    NEANDER_CERTIFICATION_ORIGIN: origin + '/',
    NEANDER_CERTIFICATION_INBOX: guest,
    NEANDER_CERTIFICATION_MAIL_TOKEN: 'guest-reader',
    ...(missingHost ? {} : { NEANDER_CERTIFICATION_OWNER_INBOX: host, NEANDER_CERTIFICATION_OWNER_MAIL_TOKEN: 'host-reader' }),
  });

  const mail = { 'guest-reader': [], 'host-reader': [] };
  const requests = [];
  const deliver = (reader, subject, text) => mail[reader].push({
    id: 'mail' + mail[reader].length, subject, text, html: ['<p>Fictional mail</p>'],
    to: [{ address: reader === 'host-reader' ? host : guest }],
  });
  const slots = Array.from({ length: 12 }, (_, index) => new Date(Date.now() + index * 5 * 60_000).toISOString());
  const code = '204816', ballotCode = '730915';
  let verified = false, votes = [], photo, booked, title;

  function identity(action, body) {
    assert.equal(body.tenantId, 'tenant');
    if (body.email) assert.equal(body.email, host, 'Only the host creates an account');
    if (action === 'sendOobCode') deliver('host-reader', 'Verify your email for project-1',
      'https://project-1.firebaseapp.com/__/auth/action?mode=verifyEmail&oobCode=host-code&apiKey=key&tenantId=tenant');
    if (action === 'update') {
      assert.equal(body.oobCode, 'host-code');
      verified = true;
    }
    return Response.json({ localId: 'host-id', idToken: verified ? 'verified' : 'new',
      users: [{ localId: 'host-id', emailVerified: verified }] });
  }

  function application(url, method, body, signedIn) {
    const at = method + ' ' + url.pathname;
    const json = (value, status = 200) => Response.json(value, { status });
    if (at === 'GET /api/health') return json({ ok: true });
    if (at === 'GET /api/public/availability') {
      if (url.searchParams.has('month')) return json({ days: { '2026-01-05': slots.filter(slot => slot !== booked) } });
      return json({ slots: slots.filter(slot => slot !== booked) });
    }
    if (at === 'GET /api/auth/managed') return json({ projectId: 'project-1', tenantId: 'tenant', apiKey: 'key' });
    if (at === 'POST /api/auth/managed') return body.idToken === 'verified'
      ? new Response('{}', { headers: { 'Set-Cookie': 'session=host; HttpOnly' } })
      : json({ code: 'EMAIL_VERIFICATION_REQUIRED' }, 403);
    if (at === 'POST /api/polls') return json({ id: 'poll', token: 'poll', options: [{ id: 'option' }] }, 201);
    if (at === 'GET /api/public/polls/poll') return json({ votes });
    if (at === 'POST /api/public/polls/poll/vote/request') {
      deliver('guest-reader', 'Confirm your Neander Meeting Booking poll vote', 'Neander Meeting Booking poll code: ' + ballotCode + '\n');
      return json({}, 202);
    }
    if (at === 'POST /api/public/polls/poll/vote') {
      if (body.code !== ballotCode) return json({ error: 'Confirm your email.' }, 403);
      votes = [{ name: body.name, optionIds: body.optionIds }];
      return json({}, 201);
    }
    if (at === 'POST /api/public/bookings') {
      if (!body.verificationCode) {
        deliver('guest-reader', 'Verify your email for Neander Meeting Booking', 'Neander Meeting Booking booking code: ' + code + '\n');
        return json({ verificationRequired: true }, 202);
      }
      assert.equal(body.verificationCode, code);
      booked = body.startUtc;
      deliver('guest-reader', 'Booking confirmed: ' + title, 'Confirmed');
      deliver('guest-reader', 'Meeting reminder: ' + title, 'Soon');
      return json({ id: 'booking', confirmationToken: 'booking' }, 201);
    }
    if (at === 'GET /booking/booking') return new Response('Booking');
    if (at === 'POST /api/public/bookings/booking/reschedule') return json({ error: 'Choose an available time in the future.' }, 409);
    if (at === 'POST /api/public/bookings/booking/cancel') return json({});
    if (at === 'GET /api/profile/photo' && !signedIn) return json({}, 401);
    assert.ok(signedIn, at + ' needs the host session');
    if (at === 'POST /api/profile/photo') {
      if (body.length === 45) return json({}, 400);
      photo = body;
      return json({ url: '/api/profile/photo?v=1' + guestPhotoMark }, 201);
    }
    if (at === 'GET /api/profile/photo') return new Response(photo, { headers: { 'Content-Type': 'image/png' } });
    if (at === 'GET /settings/profile') return new Response(`<img src="/api/profile/photo?v=1${guestPhotoMark.replaceAll('&', '&amp;')}">`);
    if (at === 'GET /api/me') return json({ id: 'host-id' });
    if (at === 'PATCH /api/event-type') {
      title = body.name;
      return json({ username: 'host', slug: body.slug });
    }
    if (['PUT /api/availability', 'PUT /api/availability/rules', 'DELETE /api/polls/poll', 'DELETE /api/auth/managed'].includes(at)) return json({});
    throw new Error('Unexpected request ' + at);
  }

  t.mock.method(console, 'log', () => {});
  t.mock.method(globalThis, 'fetch', async (input, { method = 'GET', headers = {}, body } = {}) => {
    const url = new URL(input);
    requests.push([url.host, method, url.pathname]);
    const value = typeof body === 'string' ? JSON.parse(body) : body;
    if (url.origin === origin) return application(url, method, value, headers.Cookie === 'session=host');
    if (url.host === 'identitytoolkit.googleapis.com') return identity(url.pathname.split(':')[1], value);
    assert.equal(url.host, 'api.mail.tm');
    assert.equal(method, 'GET', 'The probe only reads its inboxes');
    const reader = headers.Authorization.slice('Bearer '.length);
    if (url.pathname === '/me') return Response.json({ address: reader === 'host-reader' ? host : guest });
    const messages = mail[reader];
    if (url.pathname === '/messages') return Response.json({ 'hydra:member': messages.map(({ id, subject, to }) => ({ id, subject, to })) });
    return Response.json(messages.find(message => url.pathname === '/messages/' + message.id));
  });
  return { requests, report, finished: import('../.neander/certify.mjs?' + encodeURIComponent(t.name)) };
}

test('host and guest use separate run-scoped inboxes through the whole certification', async t => {
  const probe = await certify(t);
  await probe.finished;
  const checks = JSON.parse(await readFile(probe.report, 'utf8'));
  assert.deepEqual(Object.keys(checks).sort(), names);
  assert.ok(Object.values(checks).every(check => check.status === 'passed'));
  assert.notEqual(checks.email.reference, checks.scheduling.reference);
  assert.deepEqual(probe.requests.at(-1), ['daymark.example', 'DELETE', '/api/auth/managed'], 'The run closes its session');
});

test('a missing host inbox stops before any request', async t => {
  const probe = await certify(t, { missingHost: true });
  await assert.rejects(probe.finished, /run-scoped host inbox/);
  assert.deepEqual(probe.requests, []);
});
