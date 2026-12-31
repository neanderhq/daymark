import assert from 'node:assert/strict';
import { request } from '@playwright/test';
import { nativeLogin } from './test-native-auth.mjs';

/** Invitations, privacy between colleagues, the last admin, and handing work over when somebody leaves. */
export async function peopleJourney({ origin, database, databaseUrl, auth, provider }) {
  const contexts = [];
  const visitor = async () => {
    const context = await request.newContext({ baseURL: origin, extraHTTPHeaders: { origin } });
    contexts.push(context);
    return context;
  };
  const data = async (response, status = 200) => {
    assert.equal(response.status(), status, `${response.url()} ${await response.text()}`);
    return response.json();
  };
  const password = 'Fictional-people-123', at = '@people.example.invalid';
  const sent = (to, subject) => [...provider.state.deliveries.values()].map(({ payload }) => payload)
    .filter(mail => mail.to.includes(to) && mail.subject.startsWith(subject));
  const waitFor = async (total, to, subject) => {
    for (let attempt = 0; attempt < 50 && sent(to, subject).length < total; attempt++) await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(sent(to, subject).length, total, `${subject} to ${to}`);
  };
  const tokenIn = link => new URL(link).hash.slice('#token='.length);
  const personId = async email => (await database.query('SELECT id FROM "user" WHERE email=$1', [email])).rows[0].id;

  try {
    const admin = await visitor(), anonymous = await visitor(), stranger = await visitor();
    await nativeLogin(admin, origin, { name: 'Mara Lindt', email: 'mara' + at, password, databaseUrl }, true);
    await nativeLogin(stranger, origin, { name: 'Olga Stranger', email: 'olga' + at, password, databaseUrl }, true);
    await admin.get('/dashboard'); await stranger.get('/dashboard');
    const maraId = await personId('mara' + at), olgaId = await personId('olga' + at);

    // Inviting
    assert.equal((await data(await admin.post('/api/people/invitations', { data: { emails: ['no-address'], role: 'member' } }), 400)).field, 'emails');
    assert.equal((await data(await admin.post('/api/people/invitations', { data: { emails: ['olga' + at], role: 'member' } }), 400)).field, 'emails', 'An address with an account can’t be invited yet');
    const { invited } = await data(await admin.post('/api/people/invitations', { data: { emails: ['sam' + at, 'ada' + at, 'late' + at], role: 'member' } }), 201);
    assert.ok(invited.every(({ sent: arrived }) => arrived));
    const mailed = email => tokenIn(sent(email, '').at(-1).text.match(/https?:\/\/\S+\/invite#token=\S+/)[0]);
    const copied = email => tokenIn(invited.find(invitation => invitation.email === email).link);
    const opened = token => anonymous.post('/api/invitations', { data: { token } }).then(data);
    assert.equal((await opened(mailed('sam' + at))).state, 'open');
    assert.equal((await opened(mailed('sam' + at) + 'x')).state, 'gone');
    await database.query("UPDATE invitation SET expires_at = now() - interval '1 minute' WHERE email=$1", ['late' + at]);
    assert.equal((await opened(copied('late' + at))).state, 'ended');

    // Joining: the emailed link proves the address, the copied one does not.
    const join = async (name, email, token, expectedStatus = 200) => {
      const context = await visitor();
      if (!await auth.getUserByEmail(email).catch(() => null)) await auth.createUser({ email, password, emailVerified: false });
      const answer = await nativeLogin(context, origin, { name, email, password, invitation: token, expectedStatus });
      return { context, answer };
    };
    assert.equal((await join('Late Comer', 'late' + at, copied('late' + at), 403)).answer.code, 'INVITATION_ENDED');
    assert.equal((await join('Wrong Person', 'wrong' + at, mailed('sam' + at), 403)).answer.code, 'OTHER_EMAIL');
    const { context: sam } = await join('Sam Okoye', 'sam' + at, mailed('sam' + at));
    const { context: ada } = await join('Ada Quill', 'ada' + at, copied('ada' + at));
    assert.equal((await opened(mailed('sam' + at))).state, 'used');
    const rows = (await database.query('SELECT email, role, email_verified, email_unconfirmed, username FROM "user" WHERE email=ANY($1) ORDER BY email', [['sam' + at, 'ada' + at]])).rows;
    assert.deepEqual(rows, [
      { email: 'ada' + at, role: 'member', email_verified: false, email_unconfirmed: true, username: 'ada-quill' },
      { email: 'sam' + at, role: 'member', email_verified: true, email_unconfirmed: false, username: 'sam-okoye' },
    ]);
    const samId = await personId('sam' + at), adaId = await personId('ada' + at);
    await data(await ada.post('/api/auth/confirm-email'));
    const confirmation = tokenIn(sent('ada' + at, 'Confirm your email address').at(-1).text.match(/https?:\/\/\S+#token=\S+/)[0]);
    assert.deepEqual(await data(await anonymous.put('/api/auth/confirm-email', { data: { token: confirmation.slice(0, -2) + 'xx' } })), { ok: false });
    assert.deepEqual(await data(await anonymous.put('/api/auth/confirm-email', { data: { token: confirmation } })), { ok: true });
    assert.equal((await database.query('SELECT email_unconfirmed FROM "user" WHERE id=$1', [adaId])).rows[0].email_unconfirmed, false);

    // Members can't run the workspace, and nobody reaches another workspace.
    for (const [method, path, body] of [
      ['post', '/api/people/invitations', { emails: ['x' + at], role: 'admin' }], ['patch', `/api/people/${samId}`, { role: 'admin' }],
      ['get', `/api/people/${maraId}/leaving`], ['delete', `/api/people/${maraId}`, { to: samId, meetings: 'hand' }], ['patch', '/api/workspace', { name: 'Mine now' }],
    ]) {
      assert.equal((await sam[method](path, body && { data: body })).status(), 403, `${method} ${path} as a member`);
      assert.equal((await anonymous[method](path, body && { data: body })).status(), 401, `${method} ${path} signed out`);
    }
    assert.doesNotMatch(await (await sam.get('/settings/people')).text(), /Invite people/);
    assert.equal((await admin.get('/settings/people')).status(), 200);
    assert.equal((await stranger.get(`/api/people/${samId}/leaving`)).status(), 404);
    assert.equal((await stranger.delete(`/api/people/${samId}`, { data: { to: olgaId, meetings: 'hand' } })).status(), 404);
    assert.equal((await admin.delete(`/api/people/${samId}`, { data: { to: olgaId, meetings: 'hand' } })).status(), 404);

    // The last admin stays one.
    assert.equal((await admin.patch(`/api/people/${maraId}`, { data: { role: 'member' } })).status(), 409);
    assert.equal((await admin.delete(`/api/people/${maraId}`, { data: { to: samId, meetings: 'hand' } })).status(), 409);
    assert.equal((await admin.patch(`/api/people/${maraId}`, { data: { active: true } })).status(), 409, 'Reactivating a sole active admin cannot demote them');
    assert.equal((await database.query('SELECT role FROM "user" WHERE id=$1', [maraId])).rows[0].role, 'admin');
    await data(await admin.patch(`/api/people/${samId}`, { data: { role: 'admin' } }));
    assert.equal((await admin.patch(`/api/people/${samId}`, { data: { active: true } })).status(), 409, 'Reactivating another active admin cannot change their role');
    assert.equal((await database.query('SELECT role FROM "user" WHERE id=$1', [samId])).rows[0].role, 'admin');
    await data(await admin.patch(`/api/people/${samId}`, { data: { role: 'member' } }));
    assert.equal((await stranger.patch(`/api/people/${maraId}`, { data: { active: true } })).status(), 404);
    assert.equal((await sam.patch(`/api/people/${maraId}`, { data: { active: true } })).status(), 403);

    // Sam takes bookings. One clashes with a meeting that Ada has.
    const always = { ranges: [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, startMinute: 0, endMinute: 1439 })) };
    const page = { name: 'Intro with us', description: '', durationMinutes: 30, location: 'Studio', slug: 'intro', active: true };
    for (const host of [sam, ada]) {
      await host.get('/dashboard');
      await data(await host.put('/api/availability', { data: always }));
      await data(await host.patch('/api/event-type', { data: page }));
    }
    const day = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10), start = hour => `${day}T${hour}:00:00.000Z`;
    const book = (username, startUtc, name) => anonymous.post('/api/public/bookings', { data: { username, eventSlug: 'intro', startUtc, timezone: 'UTC', name, email: `${name.toLowerCase()}${at}`, answers: [] } });
    await data(await book('sam-okoye', start('09'), 'Guesta'), 201);
    const second = await data(await book('sam-okoye', start('12'), 'Guestb'), 201);
    await data(await book('ada-quill', start('09'), 'Guestc'), 201);
    const secret = (await database.query('SELECT id FROM booking WHERE host_id=$1 AND invitee_name=$2', [samId, 'Guesta'])).rows[0].id;

    // An admin sees none of it: not by address, not in lists, not in an export.
    assert.match(await (await admin.get('/dashboard/bookings/' + secret)).text(), /Booking not found/);
    for (const path of ['/dashboard', '/dashboard/bookings', '/dashboard/contacts', '/dashboard/bookings?q=Guesta', '/api/contacts']) assert.doesNotMatch(await (await admin.get(path)).text(), /guesta@/i, path);
    assert.equal((await admin.post(`/api/bookings/${secret}/cancel`, { data: { reason: 'Not mine' } })).status(), 404);

    // Leaving
    const work = await data(await admin.get(`/api/people/${samId}/leaving?to=${adaId}`));
    assert.deepEqual([work.pages, work.meetings, work.polls, work.clashes.length, work.hours], [1, 2, 0, 1, true]);
    assert.doesNotMatch(JSON.stringify(work), /Guest/, 'The window names no guest');
    assert.equal((await admin.delete(`/api/people/${samId}`, { data: { to: samId, meetings: 'hand' } })).status(), 400);
    assert.deepEqual(await data(await admin.delete(`/api/people/${samId}`, { data: { to: adaId, meetings: 'hand' } })), { pages: 1, meetings: 2 });
    assert.equal((await sam.get('/api/me')).status(), 401, 'The access ends at once');
    const back = await nativeLogin(await visitor(), origin, { name: 'Sam Okoye', email: 'sam' + at, password, expectedStatus: 403 });
    assert.equal(back.code, 'DEACTIVATED');
    for (const guest of ['guesta' + at, 'guestb' + at]) await waitFor(1, guest, 'Your meeting is now with Ada Quill');
    await waitFor(1, 'ada' + at, 'You now have 1 event type and 2 coming meetings');
    assert.equal((await database.query('SELECT 1 FROM booking WHERE host_id=$1', [samId])).rowCount, 0);
    assert.equal((await database.query('SELECT 1 FROM contact WHERE host_id=$1', [samId])).rowCount, 0);
    assert.match(await (await ada.get('/dashboard/bookings/' + secret)).text(), /Guesta/);

    // Sam's link still takes bookings, now with Ada and Ada's free times.
    const free = await data(await anonymous.get('/api/public/availability', { params: { username: 'sam-okoye', eventSlug: 'intro', date: day, tz: 'UTC' } }));
    assert.ok(!free.slots.includes(start('12')) && free.slots.includes(start('15')));
    assert.match(await (await anonymous.get('/sam-okoye/intro')).text(), /Ada Quill/);
    await data(await book('sam-okoye', start('15'), 'Guestd'), 201);
    assert.equal((await database.query('SELECT host_id FROM booking WHERE invitee_name=$1', ['Guestd'])).rows[0].host_id, adaId);
    await data(await anonymous.post(`/api/public/bookings/${second.confirmationToken}/reschedule`, { data: { startUtc: start('17') } }));

    // Back in, Sam starts empty and can't take the shared address again. Then Ada leaves and the meetings are cancelled.
    await data(await admin.patch(`/api/people/${samId}`, { data: { active: true } }));
    assert.deepEqual((await database.query('SELECT role, deactivated_at FROM "user" WHERE id=$1', [samId])).rows[0], { role: 'member', deactivated_at: null });
    assert.equal((await admin.patch(`/api/people/${samId}`, { data: { active: true } })).status(), 409);
    const again = await visitor();
    await nativeLogin(again, origin, { name: 'Sam Okoye', email: 'sam' + at, password });
    assert.match(await (await again.get('/dashboard/bookings/' + secret)).text(), /Booking not found/);
    assert.equal((await again.post('/api/event-type', { data: page })).status(), 409);
    assert.deepEqual(await data(await admin.delete(`/api/people/${adaId}`, { data: { to: maraId, meetings: 'cancel' } })), { pages: 2, meetings: 4 });
    for (const guest of ['guesta', 'guestb', 'guestc', 'guestd']) {
      await waitFor(1, guest + at, 'Booking cancelled');
      assert.equal((await anonymous.get(`/api/public/availability?username=sam-okoye&eventSlug=intro&date=${day}&tz=UTC`)).status(), 200);
    }
    assert.match(await (await anonymous.get('/sam-okoye/intro')).text(), /Mara Lindt/, 'A page handed over twice still opens');
  } finally {
    await Promise.all(contexts.map(context => context.dispose()));
  }
}
