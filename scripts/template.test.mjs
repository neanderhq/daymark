import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { availabilityDates, availabilityPayload } from '../server/calendar-availability.ts';
import { getDateInTimezone, isIanaTimezone, zonedWallTimeToUtc } from '../server/timezone.ts';
import { futureWeekday, seed } from '../.neander/seed.mjs';
import { requireCurrentPublicBooking, RetiredPublicBookingLinkError, runLockedBookingWrite, StalePublicBookingDetailsError } from '../server/public-booking-identity.ts';

test('credential forms require client readiness and use POST', async () => {
  const source = await readFile(new URL('../app/components/forms/auth-forms.tsx', import.meta.url), 'utf8');
  const [readiness, signup, login] = source.split(/export function (?:SignupForm|LoginForm)\(\)/);
  assert.match(readiness, /const \[ready, setReady\] = useState\(false\)/);
  assert.match(readiness, /useEffect\(\(\) => setReady\(true\), \[\]\)/);
  for (const form of [signup, login]) {
    assert.match(form, /const ready = useClientReady\(\)/);
    assert.match(form, /<form\b[^>]*\bmethod="post"[^>]*\bonSubmit=\{submit\}/);
    assert.match(form, /<Button\b[^>]*\btype="submit"[^>]*\bdisabled=\{!ready \|\| pending\}/);
  }
});

test('seed rejects missing configuration before contacting a database', async () => {
  await assert.rejects(seed({}), /DATABASE_URL/);
});

test('public usernames retain their claim and use one booking lookup', async () => {
  const files = [
    'server/public-usernames.ts',
    'app/api/event-type/route.ts',
    'app/api/auth/managed/route.ts',
    'app/[username]/[eventSlug]/page.tsx',
    'app/api/public/availability/route.ts',
    'app/api/public/bookings/route.ts',
  ];
  const [claims, rename, signup, page, availability, bookings] = await Promise.all(
    files.map(file => readFile(new URL(`../${file}`, import.meta.url), 'utf8')),
  );
  assert.match(claims, /'infinity'::timestamp/);
  assert.match(claims, /onConflictDoNothing\(\{ target: verification.id \}\)/);
  assert.match(claims, /if \(claim\?\.ownerId !== ownerId\) throw new UsernameTakenError/);
  assert.match(claims, /leftJoin\(user, and\(eq\(user.username, username\), eq\(user.id, verification.value\)\)/);
  assert.match(claims, /if \(result.claimedBy && !result.host\) return \{ kind: "retired" \}/);
  assert.match(rename, /transaction\(async \(transaction\)[\s\S]*claimUsername\(transaction, owner.username, hostId\)[\s\S]*claimUsername\(transaction, username, hostId\)[\s\S]*transaction.update\(user\)/);
  assert.match(signup, /transaction\(async \(transaction\)[\s\S]*claimAvailableUsername\(transaction, identity.uid\)[\s\S]*transaction.insert\(user\)/);
  assert.match(page, /await getPublicEvent\(publicUsername, publicEventSlug\)/);
  assert.match(page, /result\?\.kind === "retired"/);
  for (const route of [availability, bookings]) {
    assert.match(route, /await getPublicEvent\(username, eventSlug\)/);
    assert.match(route, /if \(result.kind === "retired"\).*status: 410/);
  }
});

test('sample meetings use UTC workdays across weekends and year boundaries', () => {
  assert.equal(futureWeekday(2, new Date('2026-12-31T23:59:00-08:00')).toISOString(), '2027-01-04T10:00:00.000Z');
  assert.equal(futureWeekday(2, new Date('2026-11-06T23:00:00Z')).toISOString(), '2026-11-09T10:00:00.000Z');
});

test('a booking write requires the original public owner and event', () => {
  const current = { kind: 'event', host: { id: 'fixture-host' }, event: { id: 'fixture-event', active: true } };
  assert.doesNotThrow(() => requireCurrentPublicBooking(current, 'fixture-host', 'fixture-event'));
  for (const result of [{ kind: 'missing' }, { ...current, host: { id: 'another-host' } },
    { ...current, event: { id: 'another-event', active: true } },
    { ...current, event: { ...current.event, active: false } }]) {
    assert.throws(() => requireCurrentPublicBooking(result, 'fixture-host', 'fixture-event'), StalePublicBookingDetailsError);
  }
});

test('the booking transaction stops before writes when its locked lookup reports retirement', async () => {
  const calls = [];
  await assert.rejects(runLockedBookingWrite(
    async () => { calls.push('lock'); },
    {
      hostId: 'fixture-host', eventId: 'fixture-event',
      load: async () => { calls.push('lookup'); return { kind: 'retired' }; },
    },
    async () => { calls.push('write'); },
  ), RetiredPublicBookingLinkError);
  assert.deepEqual(calls, ['lock', 'lookup']);

  const service = await readFile(new URL('../server/bookings.ts', import.meta.url), 'utf8');
  const transaction = service.indexOf('transaction((transaction) => runLockedBookingWrite(');
  assert.ok(transaction >= 0);
  const flow = service.slice(transaction).split('await deliverBookingEmail', 1)[0];
  const lock = flow.indexOf('await lockBookingHost(transaction, input.hostId)');
  const lookup = flow.indexOf('load: () => getPublicEvent(publicLink.username, publicLink.eventSlug, transaction)');
  const writeCallback = flow.indexOf('} : null, async () => {');
  const insert = flow.indexOf('await transaction.insert(booking)');
  assert.ok(lock > 0 && lookup > lock && writeCallback > lookup && insert > writeCallback);
  const route = await readFile(new URL('../app/api/public/bookings/route.ts', import.meta.url), 'utf8');
  assert.match(route, /error instanceof RetiredPublicBookingLinkError\) \{\s*return Response.json\(\{ error: retiredUsernameMessage \}, \{ status: 410 \}\)/);
});


test('availability accepts real calendar dates and complete leap-aware months', () => {
  const dates = availabilityDates(new URLSearchParams({ month: '2028-02' }));
  assert.equal(dates.length, 29);
  assert.equal(dates.at(-1), '2028-02-29');
  assert.deepEqual(availabilityDates(new URLSearchParams({ date: '2028-02-29' })), ['2028-02-29']);
  for (const query of [{ month: '2026-13' }, { month: '2026-00' }, { date: '2026-02-29' },
    { month: '2026-12', date: '2026-12-01' }, {}]) {
    assert.equal(availabilityDates(new URLSearchParams(query)), null);
  }
});

test('month availability preserves the individual date slot results', async () => {
  const dates = ['2026-12-14', '2026-12-15'];
  const load = async date => date === dates[0] ? [new Date(`${date}T09:00:00Z`)] : [];
  const month = await availabilityPayload(dates, true, load);
  for (const date of dates) {
    const day = await availabilityPayload([date], false, load);
    assert.deepEqual(month.days[date], day.slots);
  }
});

test('repeated time-zone lookups preserve local dates and daylight-saving rules', () => {
  assert.equal(isIanaTimezone('UTC'), true);
  assert.equal(isIanaTimezone('America/New_York'), true);
  assert.equal(isIanaTimezone('Asia/Kolkata'), true);
  assert.equal(isIanaTimezone('Invalid/Zone'), false);
  assert.equal(isIanaTimezone('+01:00'), false);
  for (let i = 0; i < 2; i++) {
    const instant = new Date('2026-12-14T00:00:00.000Z');
    assert.equal(getDateInTimezone(instant, 'America/New_York'), '2026-12-13');
    assert.equal(getDateInTimezone(instant, 'Asia/Kolkata'), '2026-12-14');
    assert.equal(zonedWallTimeToUtc('2026-03-08', 150, 'America/New_York'), null);
    assert.equal(zonedWallTimeToUtc('2026-11-01', 90, 'America/New_York').toISOString(), '2026-11-01T05:30:00.000Z');
  }
});

test('calendar snapshots escape event fields and fold UTF-8 lines', async () => {
  const { calendarFile } = await import('../server/calendar-file.ts');
  const start = new Date('2026-12-14T15:00:00Z');
  const result = calendarFile({
    id: 'fictional-booking', start, end: new Date('2026-12-14T15:15:00Z'), stamp: start, revision: 2,
    name: 'Research 👋 '.repeat(10), location: 'Room A, floor 2; entrance\\west\nDESCRIPTION:unexpected',
  });
  assert.ok(result.split('\r\n').every(line => Buffer.byteLength(line) <= 75));
  assert.match(result, /UID:fictional-booking@daymark\r\n/);
  assert.match(result, /DTEND:20261214T151500Z\r\nSEQUENCE:2\r\n/);
  assert.ok(result.replaceAll('\r\n ', '').includes('LOCATION:Room A\\, floor 2\\; entrance\\\\west\\nDESCRIPTION:unexpected'));
  assert.doesNotMatch(result, /\r\nDESCRIPTION:/);
});


test('profile photos reject active HTML/SVG and accept supported image signatures', async () => {
  const {photoContentType}=await import('../server/profile-photo.ts');
  assert.equal(photoContentType(Buffer.from('<svg onload="alert(1)"></svg>')),null);
  assert.equal(photoContentType(Buffer.from('<html>not an image</html>')),null);
  assert.equal(photoContentType(Buffer.from([137,80,78,71,13,10,26,10])), 'image/png');
});

test('reminder handler uses bound origin and sender, not event-supplied URLs', async () => {
  const {reminderEmail}=await import('../lambda/booking-reminder.mjs');
  const event={bookingId:'fixture',token:'a'.repeat(32),recipient:'guest@example.invalid',title:'Plan & review <studio> 🗓️',startsAt:'2030-01-01T10:00:00Z',url:'https://untrusted.example.invalid'};
  const env={DAYMARK_APP_URL:'https://app.example.invalid',NEANDER_EMAIL_FROM:'owned@apps.example.invalid',AWS_SES_CONFIGURATION_SET:'owned-config'};
  const result=reminderEmail(event,env);
  assert.equal(result.FromEmailAddress,env.NEANDER_EMAIL_FROM);assert.equal(result.ConfigurationSetName,env.AWS_SES_CONFIGURATION_SET);
  assert.deepEqual(result.Destination.ToAddresses, [event.recipient]);
  const { Text, Html } = result.Content.Simple.Body;
  const link = 'https://app.example.invalid/booking/' + event.token;
  assert.equal(Text.Charset, 'UTF-8');
  assert.equal(Html.Charset, 'UTF-8');
  assert.ok(Text.Data.includes(event.title));
  assert.match(Html.Data, /Plan &amp; review &lt;studio&gt; 🗓️/);
  assert.doesNotMatch(Html.Data, /<studio>/);
  for (const body of [Text, Html]) {
    assert.ok(body.Data.includes('January 1, 2030 at 10:00:00 AM UTC'));
    assert.ok(body.Data.includes(link));
    assert.ok(!body.Data.includes('untrusted.example.invalid'));
  }
  assert.ok(Html.Data.includes('href="' + link + '"'));
  assert.throws(()=>reminderEmail({...event,token:'../other-user'},env),/Invalid booking/);
});
