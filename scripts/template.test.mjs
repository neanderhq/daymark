import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SchedulerClient } from '@aws-sdk/client-scheduler';
import { PgDialect } from 'drizzle-orm/pg-core';
import { availabilityDates, availabilityPayload } from '../server/calendar-availability.ts';
import { getDateInTimezone, isIanaTimezone, zonedWallTimeToUtc } from '../server/timezone.ts';
import { futureWeekday, samplePollDates, seed } from '../.neander/seed.mjs';
import '../tests/managed-session.test.mjs';
import '../tests/profile-photo.test.mjs';
import '../tests/public-json-body.test.mjs';
import '../tests/client-source.test.mjs';
import { requireCurrentPublicBooking, RetiredPublicBookingLinkError, runLockedBookingWrite, StalePublicBookingDetailsError } from '../server/public-booking-identity.ts';

test('credential forms require client readiness and use POST', async () => {
  const source = await readFile(new URL('../app/components/forms/auth-forms.tsx', import.meta.url), 'utf8');
  const [readiness, setup, login] = source.split(/export function (?:SetupForm|LoginForm)\(/);
  assert.match(readiness, /const \[ready, setReady\] = useState\(false\)/);
  assert.match(readiness, /useEffect\(\(\) => setReady\(true\), \[\]\)/);
  assert.match(login, /const busy = !ready \|\| pending;/);
  for (const form of [setup, login]) {
    assert.match(form, /const ready = useClientReady\(\)/);
    assert.match(form, /<form\b[^>]*\bmethod="post"[^>]*\bonSubmit=\{submit\}/);
    assert.match(form, /<button\b[^>]*\btype="submit"[^>]*\bdisabled=\{(?:!ready \|\| pending|busy)\}/);
  }
});

test('seed rejects missing configuration before contacting a database', async () => {
  await assert.rejects(seed({}), /DATABASE_URL/);
});

test('public usernames retain their claim and use one booking lookup', async () => {
  const files = [
    'server/public-usernames.ts',
    'app/api/event-type/route.ts',
    'server/invitations.ts',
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
  assert.match(claims, /leftJoin\(user, handed \? eq\(user.id, handed.hostId\) : and\(eq\(user.username, username\), eq\(user.id, verification.value\)\)/);
  assert.match(claims, /if \(result.claimedBy && !result.host\) return \{ kind: "retired" \}/);
  assert.match(rename, /transaction\(async \(transaction\)[\s\S]*changeUsername\(transaction, hostId, owner.username, username\)/);
  assert.match(claims, /function changeUsername[\s\S]*claimUsername\(transaction, from, hostId\)[\s\S]*claimUsername\(transaction, to, hostId\)[\s\S]*transaction.update\(user\)/);
  assert.match(signup, /claimNamedUsername\(transaction, person.id, person.name\)[\s\S]*transaction.insert\(user\)/);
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

test('the booking write stops when its locked lookup reports retirement', async () => {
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
});

test('Scheduler failures log safe reminder diagnostics and a later attempt can schedule', async (t) => {
  const server = new URL('../server/', import.meta.url).href;
  const reminderModule = new URL('../server/booking-reminders.ts', import.meta.url);
  const databaseModule = 'data:text/javascript,' + encodeURIComponent(
    'export let database; export const setDb = value => { database = value; }; export const getDb = () => database;',
  );
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === reminderModule.href && specifier === './db') {
        return nextResolve(databaseModule, context);
      }
      if (context.parentURL?.startsWith(server) && /^\.\/[^.]+$/.test(specifier)) {
        return nextResolve(specifier + '.ts', context);
      }
      return nextResolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());

  const env = {
    AWS_REGION: 'ap-south-1',
    AWS_SCHEDULER_GROUP: 'fixture-schedules',
    AWS_SCHEDULER_EXECUTION_ROLE_ARN: 'arn:aws:iam::123456789012:role/fixture-execution',
    DAYMARK_REMINDER_FUNCTION_ARN: 'arn:aws:lambda:ap-south-1:123456789012:function:fixture-reminder',
    DAYMARK_APP_SECRET: 'fictional-scheduler-test-secret',
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2030-03-01T00:00:00Z') });
  const { reconcileBookingReminder } = await import(reminderModule.href);
  const { setDb } = await import(databaseModule);
  const record = {
    status: 'active', history: [], placeChanges: 0, startsAt: new Date('2030-03-02T12:00:00Z'), reminders: [{ minutes: 60, host: false }],
    recipient: 'casey@example.invalid', token: 'fictional-booking-token',
  };
  const selection = { from: () => selection, where: () => selection, for: () => [record] };
  let stored;
  const transaction = {
    select: fields => fields ? selection : { from() { return this; }, where: () => stored ? [stored] : [] },
    insert: () => ({ values: row => ({ onConflictDoUpdate: () => { stored = { ...stored, ...row }; } }) }),
  };
  setDb({ transaction: run => run(transaction) });

  const providerFailure = Object.assign(new Error(`Rejected ${record.recipient} and ${record.token}`), {
    name: 'AccessDeniedException',
    $metadata: { requestId: '03953d5c-2046-4e53-995d-7a764fe5f9ec' },
    responseBody: record,
  });
  const conflict = { name: 'ConflictException' };
  const outcomes = [providerFailure, undefined, conflict, providerFailure, providerFailure,
    { name: record.recipient, $metadata: { requestId: record.token } }, { name: 'ResourceNotFoundException' }];
  const send = t.mock.method(SchedulerClient.prototype, 'send', async () => {
    assert.ok(outcomes.length, 'Unexpected Scheduler call');
    const failure = outcomes.shift();
    if (failure) throw failure;
    return {};
  });
  const warning = t.mock.method(console, 'warn', () => {});
  const reconcile = () => reconcileBookingReminder('fixture-booking');
  const diagnostic = (operation, code, requestId) => [
    'Booking reminder Scheduler operation failed', { operation, code, requestId },
  ];

  await reconcile();
  assert.equal(stored.status, 'failed');
  await reconcile();
  assert.equal(stored.status, 'scheduled');
  record.history = [{}];
  await reconcile();
  assert.equal(stored.status, 'failed');
  assert.equal(stored.installedRevision, 0);

  record.status = 'cancelled';
  await reconcile();
  assert.equal(stored.status, 'failed');
  await reconcile();
  assert.equal(stored.status, 'failed');
  await reconcile();
  assert.equal(stored.status, 'cancelled');
  await reconcile();
  assert.equal(outcomes.length, 0, 'Once the deletion is confirmed, the Scheduler is left alone');

  for (const { arguments: [command] } of send.mock.calls) {
    if (command.input.Target) assert.deepEqual(Object.keys(JSON.parse(command.input.Target.Input)), ['bookingId', 'minutes', 'claimKey'], 'Nobody is named in the Scheduler');
  }
  assert.deepEqual(send.mock.calls.map(({ arguments: [command] }) => command.constructor.name), [
    'CreateScheduleCommand', 'CreateScheduleCommand', 'CreateScheduleCommand', 'UpdateScheduleCommand',
    'DeleteScheduleCommand', 'DeleteScheduleCommand', 'DeleteScheduleCommand',
  ]);
  assert.deepEqual(warning.mock.calls.map(call => call.arguments), [
    ...['CreateSchedule', 'UpdateSchedule', 'DeleteSchedule'].map(operation =>
      diagnostic(operation, providerFailure.name, providerFailure.$metadata.requestId)),
    diagnostic('DeleteSchedule', undefined, undefined),
  ]);

  // Whoever books too late for a reminder doesn't get it, and the Scheduler never hears of it.
  const kept = new Map();
  transaction.select = fields => fields ? selection : { from() { return this; }, where: () => [...kept.values()] };
  transaction.insert = () => ({ values: row => ({ onConflictDoUpdate: () => { kept.set(row.minutes, { claimedAt: null, ...kept.get(row.minutes), ...row }); } }) });
  Object.assign(record, { status: 'active', history: [], reminders: [{ minutes: 1440, host: false }, { minutes: 60, host: false }] });
  const late = async (startsAt, statuses, calls) => {
    kept.clear(); send.mock.resetCalls(); record.startsAt = new Date(startsAt);
    outcomes.push(...Array(calls));
    await reconcile();
    assert.deepEqual([kept.get(1440).status, kept.get(60).status], statuses);
    assert.equal(send.mock.callCount(), calls);
  };
  await late('2030-03-02T00:02:00Z', ['scheduled', 'scheduled'], 2);
  await late('2030-03-02T00:01:00Z', ['too-soon', 'scheduled'], 1);
  await late('2030-03-01T05:00:00Z', ['too-soon', 'scheduled'], 1);
  await late('2030-03-01T01:01:00Z', ['too-soon', 'too-soon'], 0);
  await late('2030-03-01T00:20:00Z', ['too-soon', 'too-soon'], 0);
  const { lastReminderTime } = await import(reminderModule.href);
  assert.equal(lastReminderTime(new Date('2030-03-01T00:20:00Z'), null).toISOString(), '2030-03-01T00:15:00.000Z', 'Meetings from before keep five minutes');
});

test('sample poll options stay distinct when the first option rolls past a weekend', () => {
  const dates = samplePollDates(new Date('2026-12-04T12:00:00Z'));
  assert.deepEqual(dates.map(date => date.toISOString()), [
    '2026-12-14T10:00:00.000Z',
    '2026-12-16T10:00:00.000Z',
  ]);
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
    assert.equal(zonedWallTimeToUtc('2026-03-08', 150, 'America/New_York', 'earliest').toISOString(), '2026-03-08T07:00:00.000Z');
    assert.equal(zonedWallTimeToUtc('2026-11-01', 90, 'America/New_York', 'latest').toISOString(), '2026-11-01T06:30:00.000Z');
  }
});

test('availability and booking writes honor elapsed meeting time across a clock change', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2030-03-01T00:00:00Z') });
  const server = new URL('../server/', import.meta.url).href;
  const publicRoute = new URL('../app/api/public/availability/route.ts', import.meta.url);
  const linkRoute = new URL('../app/api/public/booking-links/[token]/availability/route.ts', import.meta.url);
  const linkBookingRoute = new URL('../app/api/public/booking-links/[token]/route.ts', import.meta.url);
  const routePaths = new Set([publicRoute, linkRoute, linkBookingRoute].map(url => fileURLToPath(url)));
  const moduleUrl = source => `data:text/javascript,${encodeURIComponent(source)}`;
  const database = moduleUrl('export let database; export const setDb = value => { database = value; }; export const getDb = () => database;');
  const calendar = moduleUrl(`
    export const busyRequests = [];
    export const googleBusyTimes = () => [];
    export const googleBusyForDates = (hostId, dates) => { busyRequests.push({ hostId, dates }); return []; };
    export const calendarErrorResponse = () => null;
    export const recordCalendarFailure = () => {};
    export const bookingChecks = [];
    export const snapshotBookingCalendar = hostId => { bookingChecks.push(hostId); throw new Error("This test stops before the booking is written"); };
    export const requireCurrentBookingCalendar = () => { throw new Error("This test must not enter a booking write"); };
  `);
  const fixtures = new Map([
    ['./db', database],
    ['./google-calendar', calendar],
    ['./auth', moduleUrl('export const getAuth = () => { throw new Error("Public availability does not need a session"); }; export const tenantAuth = () => { throw new Error("Public availability must not access the auth provider"); };')],
    ['./booking-email', moduleUrl(`
      export const queueBookingEmails = () => [];
      export const deliverBookingEmails = () => {};
      export const bookingEmailConfigured = () => false;
      export const sendBookingVerificationEmail = () => { throw new Error("Email is unconfigured"); };
      export const sendSecurityEmail = () => { throw new Error("Email is unconfigured"); };
    `)],
    ['./booking-reminders', moduleUrl('export const reconcileSavedBookingReminder = () => {};')],
    ['./contacts', moduleUrl('export const upsertBookingContact = () => {};')],
  ]);
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.includes('/server/') && context.parentURL?.startsWith('file:') &&
          routePaths.has(fileURLToPath(context.parentURL))) {
        const module = specifier.split('/').at(-1);
        return nextResolve(fixtures.get('./' + module) ?? new URL(module + '.ts', server).href, context);
      }
      if (context.parentURL?.startsWith(server) && /^\.\/[^.]+$/.test(specifier)) {
        return nextResolve(fixtures.get(specifier) ?? `${specifier}.ts`, context);
      }
      return nextResolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());

  const { availabilityRange, availabilityOverride, availabilityRule, blockedTime, booking, bookingLink, eventType, handedPage, user } = await import('../server/schema.ts');
  const { getAvailableSlots, getAvailableProposedStarts } = await import('../server/slots.ts');
  const { GET: monthAvailability } = await import(publicRoute.href);
  const { GET: linkAvailability } = await import(linkRoute.href);
  const { POST: submitLinkBooking } = await import(linkBookingRoute.href);
  const { createBooking, rescheduleBookingAsHost, StaleBookingDetailsError } = await import('../server/bookings.ts');
  const { setDb } = await import(database);
  const { busyRequests, bookingChecks } = await import(calendar);
  const hostId = 'fixture-host';
  const eventTypeId = 'fixture-event';
  const bookingId = 'fixture-booking';
  const hostTimezone = 'America/New_York';
  const date = '2030-03-10';
  const durationMinutes = 60;
  const blocked = [];
  const existing = {
    id: bookingId, hostId, hostTimezone, eventTypeId, status: 'active', inviteeTimezone: 'UTC', pollId: null,
    startUtc: new Date('2030-03-11T12:00:00Z'), endUtc: new Date('2030-03-11T13:00:00Z'),
  };
  const rows = new Map([
    [handedPage, []],
    [user, [{ id: hostId, timezone: hostTimezone }]],
    [eventType, [{ id: eventTypeId, userId: hostId, hostId, hostTimezone, active: true, durationMinutes }]],
    [availabilityRange, [{ weekday: 0, startMinute: 0, endMinute: 210 }]],
    [availabilityOverride, []],
    [availabilityRule, [{ startTimeIncrementMinutes: 15 }]],
    [blockedTime, blocked],
  ]);
  const inserted = [];
  const slotConflicts = [];
  const reads = [];
  const publicLinksByToken = new Map();
  const overlapQueries = [];
  const meetingLimitQueries = [];
  const dialect = new PgDialect();
  const executor = {
    select: fields => ({ from: table => {
      reads.push(table);
      const selection = { innerJoin: () => selection, leftJoin: () => selection, limit: () => {
        assert.ok(fields?.host && fields?.event && fields?.claimedBy);
        return [{ claimedBy: hostId, host: rows.get(user)[0], event: rows.get(eventType)[0] }];
      }, where: condition => {
        if (table === bookingLink && fields?.token === bookingLink.token) {
          const { sql, params } = dialect.sqlToQuery(condition);
          assert.match(sql, /"booking_link"\."token" = /);
          assert.equal(params.length, 1);
          const record = publicLinksByToken.get(params[0]);
          return { limit: count => {
            assert.equal(count, 1);
            return record ? [record] : [];
          } };
        }
        let result = rows.get(table);
        if (table === booking) {
          if (fields?.hostTimezone || !fields?.startUtc) result = [existing];
          else {
            const query = dialect.sqlToQuery(condition);
            result = query.sql.includes('"booking"."id" <>') ? [] : slotConflicts;
            if (fields.id) {
              overlapQueries.push(query);
            } else {
              meetingLimitQueries.push(query);
              const [, , from, until] = query.params;
              result = result.filter(row => row.startUtc >= new Date(from) && row.startUtc < new Date(until));
            }
          }
        }
        assert.ok(result, 'Expected a scheduling fixture for the selected table');
        return Object.assign(Promise.resolve(result), { limit: () => result, for: () => result });
      } };
      return selection;
    } }),
    insert: table => ({ values: row => { assert.equal(table, booking); inserted.push(row); } }),
    transaction: run => run(executor),
  };
  setDb(executor);
  const list = () => getAvailableSlots({ hostId, hostTimezone, durationMinutes, date, timezone: 'UTC' });
  const create = startUtc => createBooking({
    hostId, eventTypeId, startUtc,
    endUtc: new Date(startUtc.getTime() + durationMinutes * 60_000),
    inviteeName: 'Casey Example', inviteeEmail: 'casey@example.invalid', inviteeTimezone: 'UTC', answers: [],
  });
  const assertUnavailable = async start => {
    assert.ok(!(await list()).some(slot => slot.getTime() === start.getTime()));
    await assert.rejects(create(start), StaleBookingDetailsError);
    await assert.rejects(rescheduleBookingAsHost({ hostId, bookingId, startUtc: start }), StaleBookingDetailsError);
  };
  await assertUnavailable(new Date(`${date}T06:45:00Z`));
  blocked.push({ date, startMinute: 170, endMinute: 190 });
  await assertUnavailable(new Date(`${date}T06:15:00Z`));

  const inside = new Date(`${date}T06:00:00Z`);
  assert.ok((await list()).some(slot => slot.getTime() === inside.getTime()));
  const created = await create(inside);
  assert.deepEqual(inserted.map(row => [row.id, row.startUtc]), [[created.id, inside]]);

  t.mock.timers.setTime(new Date('2030-11-01T00:00:00Z').getTime());
  const fall = '2030-11-03';
  rows.set(availabilityRange, [{ weekday: 0, startMinute: 0, endMinute: 120 }]);
  blocked.length = 0;
  const fallQuery = { hostId, hostTimezone, date: fall, timezone: 'UTC' };
  const betweenOccurrences = new Date(fall + 'T05:30:00Z');
  assert.ok((await getAvailableSlots({ ...fallQuery, durationMinutes: 60 })).some(slot => +slot === +betweenOccurrences));

  const publicFall = async () => {
    const response = await monthAvailability(new Request(
      `http://127.0.0.1:3000/api/public/availability?username=fixture&eventSlug=review&date=${fall}&tz=UTC`,
    ));
    assert.equal(response.status, 200);
    return (await response.json()).slots;
  };
  const lateRange = { weekday: 0, startMinute: 90, endMinute: 150 };
  rows.set(availabilityRange, [{ weekday: 0, startMinute: 0, endMinute: 90 }, lateRange]);
  assert.ok((await publicFall()).includes(betweenOccurrences.toISOString()));
  const foldedBooking = await create(betweenOccurrences);
  assert.deepEqual(inserted.at(-1).startUtc, betweenOccurrences);
  assert.equal(inserted.at(-1).id, foldedBooking.id);
  rows.set(availabilityRange, [{ weekday: 0, startMinute: 0, endMinute: 80 }, lateRange]);
  assert.ok(!(await publicFall()).includes(betweenOccurrences.toISOString()));
  await assert.rejects(create(betweenOccurrences), StaleBookingDetailsError);
  rows.set(availabilityRange, [{ weekday: 0, startMinute: 0, endMinute: 120 }]);

  blocked.push({ date: fall, startMinute: 75, endMinute: 90 });
  const firstBlocked = new Date(fall + 'T05:15:00Z');
  const secondBlocked = new Date(fall + 'T06:15:00Z');
  const availableFall = await getAvailableSlots({ ...fallQuery, durationMinutes: 15 });
  assert.ok(availableFall.some(slot => +slot === +betweenOccurrences));
  assert.ok(!availableFall.some(slot => +slot === +firstBlocked));
  assert.deepEqual(await getAvailableProposedStarts({
    hostId, hostTimezone, durationMinutes: 15, starts: [firstBlocked, betweenOccurrences, secondBlocked],
  }), [betweenOccurrences]);

  blocked.length = 0;
  rows.set(availabilityRange, [{ weekday: 0, startMinute: 75, endMinute: 135 }]);
  existing.startUtc = new Date('2030-11-04T12:00:00Z');
  existing.endUtc = new Date('2030-11-04T13:00:00Z');
  const crossesClosedTime = new Date(fall + 'T05:45:00Z');
  assert.ok(!(await getAvailableSlots({ ...fallQuery, durationMinutes })).some(slot => +slot === +crossesClosedTime));
  await assert.rejects(create(crossesClosedTime), StaleBookingDetailsError);
  await assert.rejects(rescheduleBookingAsHost({ hostId, bookingId, startUtc: crossesClosedTime }), StaleBookingDetailsError);

  const formatToParts = Intl.DateTimeFormat.prototype.formatToParts;
  const formatCalls = t.mock.method(Intl.DateTimeFormat.prototype, 'formatToParts', function (instant) {
    return formatToParts.call(this, instant);
  });
  const monthRequest = () => monthAvailability(new Request(
    'http://127.0.0.1:3000/api/public/availability?username=fixture&eventSlug=review&month=2030-11&tz=UTC',
  ));
  blocked.push({ date: fall, startMinute: 60, endMinute: 125 });
  const merged = await monthRequest();
  assert.equal(merged.status, 200);
  const mergedConversions = formatCalls.mock.callCount();
  blocked.splice(0, blocked.length, ...Array.from({ length: 30 }, (_, index) => ({
    date: fall, startMinute: 60 + index, endMinute: 96 + index,
  })));
  const overlapping = await monthRequest();
  assert.equal(overlapping.status, 200);
  assert.deepEqual(await overlapping.json(), await merged.json());
  assert.equal(formatCalls.mock.callCount() - mergedConversions, mergedConversions);

  blocked.length = 0;
  const retained = { weekday: 0, startMinute: 75, endMinute: 135 };
  rows.set(availabilityRange, [retained]);
  const fallBaselineStart = formatCalls.mock.callCount();
  const unfragmentedFall = await monthRequest();
  assert.equal(unfragmentedFall.status, 200);
  const fallBaselineCalls = formatCalls.mock.callCount() - fallBaselineStart;
  const shortSundayRanges = Array.from({ length: 600 }, (_, index) => ({
    weekday: 0, startMinute: 150 + index * 2, endMinute: 151 + index * 2,
  }));
  rows.set(availabilityRange, [retained, ...shortSundayRanges]);
  const fallFragmentedStart = formatCalls.mock.callCount();
  const fragmentedFall = await monthRequest();
  assert.equal(fragmentedFall.status, 200);
  assert.deepEqual(await fragmentedFall.json(), await unfragmentedFall.json());
  assert.equal(formatCalls.mock.callCount() - fallFragmentedStart, fallBaselineCalls);
  assert.ok(fallBaselineCalls < 3000, "the fall-back host date is converted once during the monthly request");

  const endOfYear = '9999-12-31';
  const blockedStart = new Date(endOfYear+'T15:00:00Z');
  const availableStart = new Date(endOfYear+'T16:00:00Z');
  const proposedStarts = [blockedStart, availableStart];
  blocked.splice(0, blocked.length, {date:endOfYear,startMinute:600,endMinute:630});
  const token = 'a'.repeat(32);
  const oneOff = {
    id: 'fixture-one-off', token, hostId, hostTimezone, kind: 'one_off',
    status: 'active', meetingName: 'Fixture meeting', durationMinutes: 30, proposedStarts,
  };
  rows.set(bookingLink, [oneOff]);
  publicLinksByToken.set(token, oneOff);
  assert.deepEqual(await getAvailableProposedStarts({hostId,hostTimezone,durationMinutes:30,starts:proposedStarts}), [availableStart]);
  const writes = inserted.length;
  const submit = start => submitLinkBooking(new Request(`http://127.0.0.1:3000/api/public/booking-links/${token}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      startUtc: start.toISOString(), name: 'Casey Example', email: 'casey@example.invalid', timezone: 'UTC', answers: [],
    }),
  }), { params: Promise.resolve({ token }) });
  assert.equal((await submit(blockedStart)).status, 409);
  assert.deepEqual(bookingChecks, [], 'A blocked time is refused before anything else');
  // Without a code to wait for, a free time goes straight on to the booking.
  assert.equal((await submit(availableStart)).status, 500);
  assert.deepEqual(bookingChecks, [hostId]);
  assert.equal(inserted.length, writes);
  assert.equal(oneOff.status, 'active');

  t.mock.timers.setTime(new Date('2030-01-01T00:00:00Z').getTime());
  blocked.length = 0;
  rows.set(availabilityRange, []);
  const january = () => monthAvailability(new Request(
    'http://127.0.0.1:3000/api/public/availability?username=fixture&eventSlug=review&month=2030-01&tz=UTC',
  ));
  const noRangesStart = formatCalls.mock.callCount();
  const noRanges = await january();
  assert.equal(noRanges.status, 200);
  const noRangeConversions = formatCalls.mock.callCount() - noRangesStart;
  const fragmented = Array.from({ length: 7 }, (_, weekday) => Array.from({ length: 40 }, (_, index) => ({
    weekday, startMinute: index * 30, endMinute: index * 30 + 15,
  }))).flat();
  rows.set(availabilityRange, fragmented);
  const fragmentedStart = formatCalls.mock.callCount();
  const fragmentedMonth = await january();
  assert.equal(fragmentedMonth.status, 200);
  assert.deepEqual(await fragmentedMonth.json(), await noRanges.json());
  assert.ok(formatCalls.mock.callCount() - fragmentedStart <= noRangeConversions + 1000);

  await t.test('guest reschedule day and month offer only alternate starts', async () => {
    t.mock.timers.setTime(Date.parse('2030-11-01T00:00:00Z'));
    const date = '2030-11-04';
    rows.set(availabilityRange, [{ weekday: 1, startMinute: 540, endMinute: 720 }]);
    existing.startUtc = new Date(`${date}T15:00:00Z`);
    existing.endUtc = new Date(`${date}T16:00:00Z`);
    const availability = async query => {
      const response = await monthAvailability(new Request(
        `http://127.0.0.1:3000/api/public/availability?username=fixture&eventSlug=review&tz=UTC&${query}`,
      ));
      assert.equal(response.status, 200);
      return response.json();
    };
    const { slots: openSlots } = await availability(`date=${date}`);
    const currentStart = existing.startUtc.toISOString();
    assert.ok(openSlots.includes(currentStart));
    slotConflicts.push(existing);

    const { slots: newBookingSlots } = await availability(`date=${date}`);
    assert.deepEqual(newBookingSlots, [`${date}T14:00:00.000Z`, `${date}T16:00:00.000Z`]);
    const { slots } = await availability(`date=${date}&rescheduleToken=fixture-token`);
    const { days } = await availability('month=2030-11&rescheduleToken=fixture-token');
    assert.deepEqual(slots, openSlots.filter(slot => slot !== currentStart));
    assert.deepEqual(days[date], slots);
    await assert.rejects(rescheduleBookingAsHost({ hostId, bookingId, startUtc: existing.startUtc }), StaleBookingDetailsError);
  });

  await t.test('public availability bounds provider and scheduling reads to eligible dates', async () => {
    t.mock.timers.setTime(Date.parse('2030-11-01T00:00:00Z'));
    const eventToken = 'a'.repeat(32);
    const oneOffToken = 'b'.repeat(32);
    const linkHost = { hostId, hostTimezone, hostName: 'Fixture Host', username: 'fixture', status: 'active' };
    publicLinksByToken.set(eventToken, {
      ...linkHost, id: 'fixture-event-link', token: eventToken, kind: 'event_type', proposedStarts: null,
      eventTypeId, eventTypeOwnerId: hostId, eventTypeName: 'Review', eventTypeActive: true,
      eventTypeDurationMinutes: durationMinutes,
    });
    publicLinksByToken.set(oneOffToken, {
      ...linkHost, id: 'fixture-one-off-link', token: oneOffToken, kind: 'one_off', eventTypeId: null,
      meetingName: 'One-off review', durationMinutes,
      proposedStarts: [
        new Date('2030-10-31T18:00:00Z'),
        new Date('2030-12-03T18:00:00Z'),
        new Date('2030-12-05T18:00:00Z'),
      ],
    });
    rows.set(availabilityRule, [{
      bookingHorizonDays: 30, dailyMeetingLimit: 100, weeklyMeetingLimit: 1, monthlyMeetingLimit: 100,
    }]);
    rows.set(availabilityRange, Array.from({ length: 7 }, (_, weekday) => ({ weekday, startMinute: 540, endMinute: 600 })));
    slotConflicts.splice(0, slotConflicts.length, {
      id: 'earlier-in-week',
      startUtc: new Date('2030-10-29T13:00:00Z'),
      endUtc: new Date('2030-10-29T14:00:00Z'),
    });
    const requestPublic = query => monthAvailability(new Request(
      `http://127.0.0.1:3000/api/public/availability?username=fixture&eventSlug=review&tz=UTC&${query}`,
    ));
    const requestLink = token => query => linkAvailability(
      new Request(`http://127.0.0.1:3000/api/public/booking-links/${token}/availability?tz=UTC&${query}`),
      { params: Promise.resolve({ token }) },
    );
    const requestEventLink = requestLink(eventToken);
    for (const request of [requestPublic, requestEventLink]) {
      busyRequests.length = 0;
      const past = await request('date=2030-10-31');
      assert.equal(past.status, 200);
      assert.deepEqual(await past.json(), { slots: [] });
      const later = await request('month=2030-12');
      assert.equal(later.status, 200);
      const { days: empty } = await later.json();
      assert.equal(Object.keys(empty).length, 31);
      assert.ok(Object.values(empty).every(slots => slots.length === 0));
      assert.deepEqual(busyRequests, []);

      reads.length = 0;
      meetingLimitQueries.length = 0;
      const current = await request('month=2030-11');
      assert.equal(current.status, 200);
      const { days } = await current.json();
      assert.deepEqual(days['2030-11-01'], [], 'An October booking counts in the same host-local week');
      assert.deepEqual(days['2030-11-04'], ['2030-11-04T14:00:00.000Z']);
      // A page's address may lead to a colleague who took it over; a link names its page already.
      const lookups = request === requestEventLink ? [bookingLink] : [handedPage, reads[1]];
      assert.equal(reads.length, lookups.length + 6, 'The lookups, four configuration reads and two booking reads');
      assert.deepEqual(reads, [...lookups, availabilityRule, availabilityRange, availabilityOverride, blockedTime, booking, booking]);
      assert.equal(busyRequests.length, 1);
      assert.equal(meetingLimitQueries.length, 1);
      const [{ sql, params }] = meetingLimitQueries;
      assert.match(sql, /"booking"\."start_utc" >= /);
      assert.match(sql, /"booking"\."start_utc" < /);
      assert.deepEqual(params.slice(2), ['2030-10-27T00:00:00.000Z', '2030-12-03T00:00:00.000Z']);
      const day = await request('date=2030-11-04');
      assert.equal(day.status, 200);
      assert.deepEqual((await day.json()).slots, days['2030-11-04']);
    }

    rows.set(availabilityRule, [{ bookingHorizonDays: 2 }]);
    busyRequests.length = 0;
    const partial = await requestPublic('month=2030-11');
    assert.equal(partial.status, 200);
    assert.deepEqual(busyRequests, [{ hostId, dates: ['2030-11-01', '2030-11-02'] }]);

    const requestOneOff = requestLink(oneOffToken);
    busyRequests.length = 0;
    const expired = await requestOneOff('date=2030-10-31');
    assert.equal(expired.status, 200);
    assert.deepEqual(await expired.json(), { slots: [] });
    const withoutProposals = await requestOneOff('month=2030-11');
    assert.equal(withoutProposals.status, 200);
    assert.deepEqual(busyRequests, []);
    reads.length = 0;
    overlapQueries.length = 0;
    const withProposals = await requestOneOff('month=2030-12');
    assert.equal(withProposals.status, 200);
    const { days } = await withProposals.json();
    assert.deepEqual(days['2030-12-03'], ['2030-12-03T18:00:00.000Z']);
    assert.deepEqual(days['2030-12-04'], []);
    assert.deepEqual(days['2030-12-05'], ['2030-12-05T18:00:00.000Z']);
    assert.deepEqual(busyRequests, [{ hostId, dates: ['2030-12-03', '2030-12-05'] }]);
    assert.deepEqual(reads, [bookingLink, availabilityOverride, blockedTime, availabilityRule, booking]);
    assert.equal(overlapQueries.length, 1);
    const [{ sql, params }] = overlapQueries;
    assert.match(sql, /"booking"\."start_utc" < /);
    assert.match(sql, /"booking"\."end_utc" > /);
    // Two hours more on both sides: a meeting of another event type may have the longest break.
    assert.deepEqual(params, [hostId, 'active', '2030-12-05T21:00:00.000Z', '2030-12-03T16:00:00.000Z']);
  });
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


test('profile photo content types are identified by signature', async () => {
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
    // An event scheduled before the reader's time zone was sent along.
    assert.ok(body.Data.includes('Tue, Jan 1, 2030, 10:00 AM (UTC)'));
    assert.ok(body.Data.includes(link));
    assert.ok(!body.Data.includes('untrusted.example.invalid'));
  }
  assert.ok(Html.Data.includes('href="' + link + '"'));
  const detailed = reminderEmail({ ...event, timezone: 'Asia/Kolkata', hostName: 'Maya <Chen>', location: 'https://meet.example.invalid/a' }, env).Content.Simple.Body;
  assert.match(detailed.Text.Data, /Starts: Tue, Jan 1, 2030, 3:30 PM \(India Standard Time, Asia\/Kolkata\)/);
  assert.match(detailed.Text.Data, /With: Maya <Chen>\nWhere: https:\/\/meet/);
  assert.match(detailed.Html.Data, /Maya &lt;Chen&gt;/);
  assert.ok(detailed.Html.Data.includes('href="https://meet.example.invalid/a"'));
  assert.throws(()=>reminderEmail({...event,token:'../other-user'},env),/Invalid booking/);
  const forHost = { ...event, token: undefined, path: '/dashboard/bookings/' + 'a'.repeat(36), with: 'Casey', action: 'Open the booking', note: 'You can turn these off.' };
  const hostText = reminderEmail(forHost, env).Content.Simple.Body.Text.Data;
  assert.ok(hostText.includes('With: Casey') && hostText.includes('You can turn these off.') && hostText.includes('https://app.example.invalid' + forHost.path));
  assert.match(reminderEmail({ ...forHost, path: '/booking/with/' + 'a'.repeat(32) }, env).Content.Simple.Body.Text.Data, /\/booking\/with\/a{32}$/);
  assert.throws(() => reminderEmail({ ...forHost, path: '//untrusted.example.invalid' }, env), /Invalid booking/);
});

test('a rejected booking page URL ending names the rule it breaks', async () => {
  const { invalidSlugMessage, normalizeSlug, slugProblem } = await import('../server/profile-validation.ts');
  for (const [value, problem] of [
    ['', /at least one letter or number/], ['Intro-call', /lowercase letters instead of capitals/],
    ['intro call', /hyphens instead of spaces/], ['intro_call', /only letters, numbers, and hyphens/],
    ['-intro', /not a hyphen/], ['intro-', /not a hyphen/], ['intro--call', /one hyphen at a time/],
    ['a'.repeat(65), /64 characters or fewer/],
  ]) {
    assert.equal(normalizeSlug(value), null, value);
    assert.match(slugProblem(value), problem);
    assert.notEqual(slugProblem(value), invalidSlugMessage);
  }
  for (const value of ['intro-call', '30-min', 'a'.repeat(64)]) assert.equal(normalizeSlug(value), value);
});

test('a workspace name is trimmed, kept to one line and limited', async () => {
  const { normalizeWorkspaceName } = await import('../server/profile-validation.ts');
  assert.equal(normalizeWorkspaceName('  Fernbank \n Studio '), 'Fernbank Studio');
  assert.equal(normalizeWorkspaceName('ü'.repeat(80)), 'ü'.repeat(80));
  for (const value of ['', '  ', 'x'.repeat(81), 'a\u0000b', null, 5]) assert.equal(normalizeWorkspaceName(value), null);
});

test('the booking calendar shows whole weeks and goes on when a month is nearly over', async () => {
  const hooks = registerHooks({ resolve: (specifier, context, next) => next(context.parentURL?.endsWith('/booking-days.ts') && specifier.startsWith('.') ? specifier + '.ts' : specifier, context) });
  try {
    const { monthDays, weekOf, weekPlan } = await import('../app/components/booking-days.ts');
    const usual = monthDays('2026-11', '2026-11-03', true);
    assert.equal(usual.length % 7, 0);
    assert.deepEqual([usual[5], usual[6], usual.at(-7), usual.at(-1)], [null, '2026-11-01', '2026-11-30', null]);
    const late = monthDays('2026-12', '2026-12-30', true);
    assert.equal(late.length, 42);
    assert.deepEqual([late[0], late.at(-1), late.includes(null)], ['2026-12-07', '2027-01-17', false]);
    assert.equal(monthDays('2026-12', '2026-12-30', false).at(-1), null, 'The small month stays one month');
    assert.equal(monthDays('2027-01', '2026-12-30', true)[4], '2027-01-01');
    assert.deepEqual(weekOf('2026-12-30', '2026-12-30').slice(0, 2), ['2026-12-30', '2026-12-31']);
    assert.equal(weekOf('2027-01-06', '2026-12-30')[0], '2027-01-06', 'Weeks count from today');
    assert.equal(weekOf('2027-01-05', '2026-12-30')[6], '2027-01-05');

    // Every free time once, nothing added, and the whole meeting counts as a time that can be booked.
    const [day] = weekPlan(['2027-01-04'], { '2027-01-04': ['2027-01-04T09:00:00.000Z', '2027-01-04T09:15:00.000Z', '2027-01-04T12:00:00.000Z'] }, 'UTC', 60);
    assert.deepEqual(day.starts.map(({ minute, height }) => [minute, height]), [[540, 15], [555, 60], [720, 60]]);
    assert.deepEqual(day.open, [{ from: 540, to: 615 }, { from: 720, to: 780 }]);

    // A meeting over midnight fills the next morning too, also when the evening before is not in the week.
    const night = { '2027-01-03': ['2027-01-03T23:00:00.000Z'], '2027-01-04': ['2027-01-04T23:00:00.000Z'] };
    assert.deepEqual(weekPlan(['2027-01-04', '2027-01-05'], night, 'UTC', 120).map(({ open }) => open), [[{ from: 0, to: 60 }, { from: 1380, to: 1440 }], [{ from: 0, to: 60 }]]);

    // 1:30 comes twice when the clocks go back in New York, so both stand side by side.
    const [fold] = weekPlan(['2026-11-01'], { '2026-11-01': ['2026-11-01T05:30:00.000Z', '2026-11-01T06:30:00.000Z'] }, 'America/New_York', 30);
    assert.deepEqual(fold.starts.map(({ minute, side }) => [minute, side]), [[90, 'left'], [90, 'right']]);
    // 2:00 to 3:00 does not exist when they go forward.
    const [gap] = weekPlan(['2027-03-14'], { '2027-03-14': ['2027-03-14T06:30:00.000Z'] }, 'America/New_York', 60);
    assert.deepEqual(gap.open, [{ from: 90, to: 210 }]);
  } finally {
    hooks.deregister();
  }
});

test('guests see a photo only when the host chose it after being told so', async () => {
  const { guestPhotoMark, publicPictures } = await import('../server/public-pictures.ts');
  const host = { username: 'maya', image: '/api/profile/photo?v=5', workspaceLogo: '/api/workspace/logo?v=7' };
  assert.deepEqual(publicPictures(host), { photo: null, logo: '/api/public/hosts/maya/logo?v=7' });
  assert.equal(publicPictures({ ...host, image: host.image + guestPhotoMark }).photo, '/api/public/hosts/maya/photo?v=5');
  assert.deepEqual(publicPictures({ ...host, username: null }), { photo: null, logo: null });
});
