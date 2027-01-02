import assert from 'node:assert/strict';
import { request } from '@playwright/test';
import { nativeLogin } from './test-native-auth.mjs';

/** Invitations, privacy between colleagues, sharing, the last admin, handing work over, and moving here with an account. */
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

    // Showing an event type to the team says nothing about who booked it.
    const teamPage = context => context.get('/dashboard/event-type?view=team').then(response => response.text());
    assert.doesNotMatch(await teamPage(ada), /sam-okoye/);
    const shown = (await database.query('SELECT id FROM event_type WHERE user_id=$1 AND slug=$2', [samId, 'intro'])).rows[0].id;
    await data(await sam.patch('/api/event-type', { data: { ...page, team: true, id: shown } }));
    await data(await sam.patch('/api/event-type', { data: { ...page, id: shown } }));
    for (const colleague of [ada, admin]) {
      const text = await teamPage(colleague);
      assert.match(text, /sam-okoye/, 'An older window that doesn’t know the switch leaves it alone');
      assert.doesNotMatch(text, /guest[ab]@|Guest[ab]/);
    }
    assert.doesNotMatch(await teamPage(stranger), /sam-okoye/);
    assert.equal((await ada.patch('/api/event-type', { data: { ...page, name: 'Taken over', id: shown } })).status(), 404);

    // Sharing bookings: only the owner decides, for one colleague at a time.
    const share = (context, to, level) => context.put('/api/sharing', { data: { to, level } });
    assert.equal((await share(anonymous, adaId, 'read')).status(), 401);
    for (const [to, level, status] of [[olgaId, 'read', 404], [samId, 'read', 404], ['nobody', 'read', 404], [adaId, 'own', 400], [adaId, undefined, 400]]) {
      assert.equal((await share(sam, to, level)).status(), status, `share with ${to} ${level}`);
    }
    const list = '/dashboard/bookings?of=' + samId, change = (context, action, body) => context.post(`/api/bookings/${secret}/${action}`, { data: body });
    assert.doesNotMatch(await (await ada.get(list)).text(), /guesta@/);
    const timesFor = context => context.get('/api/public/availability', { params: { username: 'sam-okoye', eventSlug: 'intro', date: day, tz: 'UTC', rescheduleBookingId: secret } });
    await data(await share(sam, adaId, 'read'));
    for (const context of [ada, admin, stranger, anonymous]) assert.equal((await timesFor(context)).status(), 404, 'Times for moving are only for who may move it');
    await waitFor(1, 'ada' + at, 'Sam Okoye shared their bookings with you');
    for (const path of [list, list + '&q=Guesta', '/dashboard/bookings/' + secret]) assert.match(await (await ada.get(path)).text(), /guesta@/, path);
    for (const path of ['/dashboard/bookings', '/dashboard', '/dashboard/contacts', '/api/contacts']) assert.doesNotMatch(await (await ada.get(path)).text(), /guesta@/, `${path} stays Ada’s own`);
    for (const [action, body] of [['cancel', { reason: 'No' }], ['place', { location: 'Elsewhere' }], ['reschedule', { startUtc: start('10') }]]) {
      assert.equal((await change(ada, action, body)).status(), 403, `${action} with “can see”`);
      assert.equal((await change(admin, action, body)).status(), 404, `${action} as an admin without a share`);
      assert.equal((await change(stranger, action, body)).status(), 404, `${action} from another workspace`);
    }
    for (const outsider of [admin, stranger]) for (const path of [list, '/dashboard/bookings/' + secret]) assert.doesNotMatch(await (await outsider.get(path)).text(), /guesta@/, path);
    await data(await share(sam, adaId, 'manage'));
    assert.ok((await data(await timesFor(ada))).slots.includes(start('10')));
    await data(await change(ada, 'place', { location: 'Room 4' }));
    await data(await change(ada, 'reschedule', { startUtc: start('10') }));
    await data(await change(ada, 'reschedule', { startUtc: start('09') }));
    // Sam hears who did it. The guest only deals with Sam.
    await waitFor(2, 'sam' + at, 'Booking moved'); await waitFor(2, 'guesta' + at, 'Booking rescheduled');
    for (const mail of [...sent('sam' + at, 'Booking moved'), ...sent('sam' + at, 'Place changed')]) assert.match(mail.text, /Changed by: Ada Quill/);
    for (const mail of sent('guesta' + at, 'Booking rescheduled')) assert.doesNotMatch(mail.text, /Ada Quill/);
    assert.equal(sent('ada' + at, 'Sam Okoye shared their bookings with you').length, 1, 'A changed share sends no second email');
    // A share that outlived its workspace opens nothing.
    await database.query('INSERT INTO booking_share (owner_id, viewer_id, level) VALUES ($1,$2,$3)', [samId, olgaId, 'manage']);
    assert.doesNotMatch(await (await stranger.get(list)).text(), /guesta@/);
    assert.equal((await change(stranger, 'cancel', { reason: 'No' })).status(), 404);
    await database.query('DELETE FROM booking_share WHERE viewer_id=$1', [olgaId]);
    await data(await sam.delete('/api/sharing', { data: { to: adaId } }));
    assert.doesNotMatch(await (await ada.get('/dashboard/bookings/' + secret)).text(), /guesta@/, 'It ends at once');
    assert.match((await data(await change(ada, 'cancel', { reason: 'No' }), 404)).error, /the sharing has ended/);
    await data(await share(sam, maraId, 'read')); await data(await share(ada, samId, 'read'));

    // Leaving
    const work = await data(await admin.get(`/api/people/${samId}/leaving?to=${adaId}`));
    assert.deepEqual([work.pages, work.meetings, work.polls, work.clashes, work.hours], [1, 2, 0, 1, true]);
    // Only numbers, whoever is chosen. Which meetings they are stays private until the handover.
    for (const to of [adaId, maraId]) {
      const answer = await data(await admin.get(`/api/people/${samId}/leaving?to=${to}`));
      assert.deepEqual(Object.entries(answer).map(([key, value]) => `${key} ${typeof value}`).sort(), ['clashes number', 'hours boolean', 'meetings number', 'name string', 'pages number', 'polls number']);
      assert.doesNotMatch(JSON.stringify(answer), /Guest|Intro|T09:00/);
    }
    assert.equal((await admin.delete(`/api/people/${samId}`, { data: { to: samId, meetings: 'hand' } })).status(), 400);
    assert.deepEqual(await data(await admin.delete(`/api/people/${samId}`, { data: { to: adaId, meetings: 'hand' } })), { pages: 1, meetings: 2 });
    assert.equal((await sam.get('/api/me')).status(), 401, 'The access ends at once');
    assert.equal((await database.query('SELECT 1 FROM booking_share WHERE owner_id=$1 OR viewer_id=$1', [samId])).rowCount, 0);
    const back = await nativeLogin(await visitor(), origin, { name: 'Sam Okoye', email: 'sam' + at, password, expectedStatus: 403 });
    assert.equal(back.code, 'DEACTIVATED');
    for (const guest of ['guesta' + at, 'guestb' + at]) await waitFor(1, guest, 'Your meeting is now with Ada Quill');
    await waitFor(1, 'ada' + at, 'You now have 1 event type and 2 coming meetings');
    // Now they are Ada's, so she hears which one clashes, and where the place is still Sam's.
    const news = provider.state.attempts.filter(({ payload }) => payload.to[0] === 'ada' + at && payload.text.startsWith('You now have')).at(-1).payload.text;
    assert.match(news, /At the same time as a meeting you have: Intro with us, .*9:00/);
    assert.doesNotMatch(news.split('\n').find(line => line.startsWith('At the same time')), /12:00/);
    assert.match(news, /Check the place, it was Sam Okoye’s: Intro with us: Studio/);
    assert.match(await (await ada.get('/dashboard/bookings')).text(), /Clashes with another meeting/);
    assert.match(await (await ada.get('/dashboard/bookings/' + secret)).text(), /At the same time.*Guestc/s);
    assert.match(await (await ada.get('/dashboard/event-type')).text(), /Check it, it was (?:<!-- -->)?Sam Okoye/);
    const taken = (await database.query('SELECT event_type_id AS id FROM handed_page WHERE user_id=$1 AND slug=$2', [samId, 'intro'])).rows[0].id;
    assert.match(await (await ada.get('/dashboard/event-type/' + taken)).text(), /This was Sam Okoye’s place/);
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
      const mail = provider.state.attempts.filter(({ payload }) => payload.to[0] === guest + at).at(-1).payload.text;
      assert.match(mail, /Reason: Ada Quill no longer takes meetings here/);
      assert.doesNotMatch(mail, /Cancelled by/, 'An admin did it, not the host who left');
      assert.equal((await anonymous.get(`/api/public/availability?username=sam-okoye&eventSlug=intro&date=${day}&tz=UTC`)).status(), 200);
    }
    const cancelled = await (await anonymous.get('/booking/' + second.confirmationToken)).text();
    assert.match(cancelled, /This meeting is cancelled/);
    assert.match(cancelled, /<dt>Reason</); assert.doesNotMatch(cancelled, /<dt>Cancelled by</);
    assert.match(await (await anonymous.get('/sam-okoye/intro')).text(), /Mara Lindt/, 'A page handed over twice still opens');

    // Olga runs another workspace with Pia, and moves here with everything.
    await data(await stranger.put('/api/availability', { data: always }));
    const olgaUrl = (await database.query('SELECT username FROM "user" WHERE id=$1', [olgaId])).rows[0].username;
    await data(await stranger.patch('/api/event-type', { data: { ...page, name: 'Olga talks', slug: 'talk', team: true } }));
    await data(await anonymous.post('/api/public/bookings', { data: { username: olgaUrl, eventSlug: 'talk', startUtc: start('09'), timezone: 'UTC', name: 'Guesto', email: 'guesto' + at, answers: [] } }), 201);
    const oldHome = (await database.query('SELECT workspace_id FROM "user" WHERE id=$1', [olgaId])).rows[0].workspace_id;
    const invited2 = async (by, email, role) => (await data(await by.post('/api/people/invitations', { data: { emails: [email], role } }), 201)).invited[0].link;
    const { context: pia } = await join('Pia Sund', 'pia' + at, tokenIn(await invited2(stranger, 'pia' + at, 'member')));
    const piaId = await personId('pia' + at);
    const { context: nora } = await join('Nora Vale', 'nora' + at, tokenIn(await invited2(stranger, 'nora' + at, 'member')));
    const noraId = await personId('nora' + at);
    await data(await share(stranger, piaId, 'manage'));
    const here = tokenIn(await invited2(admin, 'olga' + at, 'member')), accept = (context, token) => context.post('/api/invitations/accept', { data: { token } });
    assert.deepEqual(await opened(here), { state: 'open', email: 'olga' + at, workspace: 'My workspace', account: true, signedIn: false });
    assert.equal((await data(await stranger.post('/api/invitations', { data: { token: here } }))).signedIn, true);
    assert.equal((await anonymous.put('/api/invitations', { data: { token: here, password } })).status(), 403, 'An invitation never changes the password of an account');
    assert.equal((await accept(anonymous, here)).status(), 401);
    assert.equal((await data(await accept(pia, here), 409)).code, 'OTHER_EMAIL');
    assert.equal((await data(await accept(stranger, here), 409)).code, 'LAST_ADMIN');
    assert.equal((await database.query('SELECT workspace_id FROM "user" WHERE id=$1', [olgaId])).rows[0].workspace_id, oldHome, 'A refusal changes nothing');
    await data(await stranger.patch(`/api/people/${piaId}`, { data: { role: 'admin' } }));
    await data(await accept(stranger, here));
    assert.equal((await data(await accept(stranger, here), 409)).code, 'INVITATION_ENDED');
    const [moved] = (await database.query('SELECT workspace_id = (SELECT workspace_id FROM "user" WHERE id=$2) AS here, role FROM "user" WHERE id=$1', [olgaId, maraId])).rows;
    assert.deepEqual(moved, { here: true, role: 'member' });
    assert.match(await (await stranger.get('/dashboard/bookings')).text(), /guesto@/, 'Her bookings came along');
    assert.match(await (await anonymous.get(`/${olgaUrl}/talk`)).text(), /Olga/, 'Her link still opens');
    assert.doesNotMatch(await teamPage(admin), /Olga talks/, 'Nothing is shown to the new team');
    for (const path of ['/dashboard/bookings?of=' + olgaId, '/dashboard/bookings']) for (const outsider of [admin, pia]) assert.doesNotMatch(await (await outsider.get(path)).text(), /guesto@/, path);
    assert.equal((await database.query('SELECT 1 FROM booking_share WHERE owner_id=$1 OR viewer_id=$1', [olgaId])).rowCount, 0);
    // Moving via a copied link does not confirm an unconfirmed native account.
    await data(await accept(nora, tokenIn(await invited2(admin, 'nora' + at, 'member'))));
    assert.deepEqual((await database.query('SELECT role,email_verified,email_unconfirmed FROM "user" WHERE id=$1', [noraId])).rows[0], { role: 'member', email_verified: false, email_unconfirmed: true });
    assert.equal((await auth.getUser(noraId)).emailVerified, false);
    await nativeLogin(await visitor(), origin, { name: 'Nora Vale', email: 'nora' + at, password });
    // Pia is the last one there, so the empty workspace goes when she comes too.
    await invited2(admin, 'pia' + at, 'admin');
    assert.equal((await auth.getUser(piaId)).emailVerified, false, 'Copied-link account has not proved the mailbox yet');
    const emailedMove = mailed('pia' + at);
    assert.equal((await data(await accept(stranger, emailedMove), 409)).code, 'OTHER_EMAIL');
    assert.equal((await auth.getUser(piaId)).emailVerified, false, 'A different account may not verify this mailbox');
    // Even if the native provider confirms the mailbox and the DB commit fails,
    // the invitation remains usable and the next attempt can finish the move.
    await database.query("CREATE FUNCTION fixture_fail_invitation_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Fictional invitation write failure'; END; $$");
    await database.query('CREATE TRIGGER fixture_fail_invitation_update BEFORE UPDATE ON invitation FOR EACH ROW EXECUTE FUNCTION fixture_fail_invitation_update()');
    try {
      assert.equal((await accept(pia, emailedMove)).status(), 500);
      assert.equal((await auth.getUser(piaId)).emailVerified, true);
      assert.equal((await opened(emailedMove)).state, 'open');
      assert.deepEqual((await database.query('SELECT workspace_id,role,email_unconfirmed FROM "user" WHERE id=$1', [piaId])).rows[0], { workspace_id: oldHome, role: 'admin', email_unconfirmed: true });
    } finally {
      await database.query('DROP TRIGGER fixture_fail_invitation_update ON invitation');
      await database.query('DROP FUNCTION fixture_fail_invitation_update()');
    }
    await data(await accept(pia, emailedMove));
    assert.equal((await database.query('SELECT 1 FROM workspace WHERE id=$1', [oldHome])).rowCount, 0);
    assert.deepEqual((await database.query('SELECT role,email_verified,email_unconfirmed FROM "user" WHERE id=$1', [piaId])).rows[0], { role: 'admin', email_verified: true, email_unconfirmed: false });
    await nativeLogin(await visitor(), origin, { name: 'Pia Sund', email: 'pia' + at, password });
    assert.equal((await auth.getUser(piaId)).emailVerified, true, 'The emailed invitation also confirms the provider identity');
    // Somebody who was deactivated elsewhere can't sign in to say yes, so the invitation says so at once.
    await database.query('INSERT INTO workspace (id,name) VALUES ($1,$2)', ['elsewhere', 'Elsewhere']);
    await database.query('UPDATE "user" SET workspace_id=$2, deactivated_at=now() WHERE id=$1', [samId, 'elsewhere']);
    assert.equal((await data(await admin.post('/api/people/invitations', { data: { emails: ['sam' + at], role: 'member' } }), 400)).field, 'emails');
  } finally {
    await Promise.all(contexts.map(context => context.dispose()));
  }
}
