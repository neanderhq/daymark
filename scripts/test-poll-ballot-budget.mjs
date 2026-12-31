import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { request } from '@playwright/test';
import { Client } from 'pg';
import { checkPollBallotBudget, checkPollSendBudget, checkPollSharedMailBudget } from './poll-ballot-budget.mjs';
import { checkPollBookingNotifications } from './poll-booking-notifications.mjs';
import { controlledProviders } from './test-milestone-providers.mjs';
import { nativeLogin, startAuthEmulator } from './test-native-auth.mjs';

const databaseUrl = process.env.NEANDER_TEMPLATE_TEST_DATABASE_URL;
assert.ok(databaseUrl && new URL(databaseUrl).hostname === '127.0.0.1', 'Use a disposable loopback database');
assert.equal(process.env.DATABASE_URL, databaseUrl);
const origin = new URL(process.env.DAYMARK_APP_URL);
assert.equal(origin.origin, `http://127.0.0.1:${origin.port}`);
assert.ok(origin.port, 'Use a dedicated loopback app port');

function rowsVisited(node) {
  // EXPLAIN rounds per-loop averages. Require a single execution for scans
  // in this budget so the reported counts are exact.
  assert.equal(node['Actual Loops'], 1, 'Expected a single scan execution');
  return (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)
    + (node['Rows Removed by Index Recheck'] ?? 0));
}

function relationScans(plan, relation) {
  const scans = (plan.Plans ?? []).flatMap(child => relationScans(child, relation));
  if (plan['Relation Name'] !== relation) return scans;
  assert.equal(plan['Lossy Heap Blocks'] ?? 0, 0, `${relation} must use an exact bitmap`);
  // A bitmap heap scan can discard candidates before returning any rows.
  // Count the bitmap's index work as well, without counting those rows twice.
  function bitmapRows(node) {
    if (node['Node Type'] === 'Bitmap Index Scan') return rowsVisited(node);
    return (node.Plans ?? []).reduce((total, child) => total + bitmapRows(child), 0);
  }
  const bitmap = plan['Node Type'] === 'Bitmap Heap Scan' ? bitmapRows(plan) : 0;
  return [...scans, Math.max(rowsVisited(plan), bitmap)];
}

const db = new Client({ connectionString: databaseUrl });
async function measureLegacyRead(label, optionBudget, read) {
  const { rows: [{ file, byte_offset: offset }] } = await db.query(`
    SELECT pg_current_logfile('jsonlog') AS file,
      (pg_stat_file(pg_current_logfile('jsonlog'))).size AS byte_offset
  `);
  assert.ok(file, 'The disposable PostgreSQL server must collect JSON logs');
  const marker = `poll-budget-${randomUUID()}`;
  await db.query(`DO $$ BEGIN RAISE LOG '${marker}-start'; END $$`);
  const result = await read();
  await db.query(`DO $$ BEGIN RAISE LOG '${marker}-end'; END $$`);

  // Everybody in a poll's meeting gets an email, so one booking logs several megabytes.
  // The collector writes asynchronously. Both markers bracket the statements
  // executed by the app while handling this one request.
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    // PostgreSQL starts another file at 10 MB, also in the middle of a request.
    const { rows: [{ log }] } = await db.query(`
      SELECT string_agg(CASE WHEN name = $1 THEN pg_read_file('log/' || name, $2, 16777216)
        ELSE pg_read_file('log/' || name) END, '' ORDER BY name) AS log
      FROM pg_ls_logdir() WHERE name >= $1 AND name LIKE '%.json'
    `, [file.split('/').at(-1), offset]);
    const lines = log.split('\n').slice(0, -1);
    const start = lines.findIndex(line => line.includes(`${marker}-start`));
    const end = lines.findIndex(line => line.includes(`${marker}-end`));
    if (start >= 0 && end > start) {
      const plans = lines.slice(start + 1, end)
        .map(line => JSON.parse(line).message?.match(/^duration: .* plan:\n([\s\S]+)$/)?.[1])
        .filter(Boolean)
        .map(plan => JSON.parse(plan).Plan);
      const ballots = plans.flatMap(plan => relationScans(plan, 'poll_vote'));
      const options = plans.flatMap(plan => relationScans(plan, 'poll_vote_option'));
      assert.deepEqual(ballots, [101], `${label} ballot scan rows`);
      if (optionBudget === 0) {
        assert.deepEqual(options, [], `${label} must not scan vote options`);
      } else {
        assert.deepEqual(options, [optionBudget], `${label} vote-option scan rows for fully populated ballots`);
      }
      console.log(`PASS ${label} database work (${ballots[0]} ballot rows, ${options[0] ?? 0} vote-option rows)`);
      return result;
    }
    await delay(50);
  }
  assert.fail(`${label} did not produce a complete PostgreSQL log window`);
}

let auth;
let provider;
let app;
let appExit;
let owner;
let otherOwner;
let anonymous;
try {
  await db.connect();
  await db.query('SET auto_explain.log_min_duration = -1');
  auth = await startAuthEmulator();
  provider = await controlledProviders({ proxyMail: false });
  app = spawn(process.execPath, ['.next/standalone/server.js'], {
    env: {
      ...process.env, ...auth.environment, HOSTNAME: origin.hostname, PORT: origin.port,
      DAYMARK_TEST_SES_ORIGIN: provider.origin,
      DAYMARK_TEST_PROVIDER_ORIGIN: provider.origin,
      DAYMARK_UNVERIFIED_BOOKING_HOST_LIMIT: '4',
      DAYMARK_UNVERIFIED_BOOKING_RECIPIENT_LIMIT: '3',
      AWS_REGION: 'ap-south-1', AWS_ACCESS_KEY_ID: 'fixture-daymark',
      AWS_SECRET_ACCESS_KEY: 'fictional-test-secret-only',
      NEANDER_EMAIL_FROM: 'daymark@example.invalid', AWS_SES_CONFIGURATION_SET: 'fixture-config',
      AWS_SCHEDULER_GROUP: 'fixture-schedules',
      AWS_SCHEDULER_EXECUTION_ROLE_ARN: 'arn:aws:iam::123456789012:role/fixture-execution',
      DAYMARK_REMINDER_FUNCTION_ARN: 'arn:aws:lambda:ap-south-1:123456789012:function:fixture-reminder',
    },
    stdio: 'inherit',
  });
  appExit = once(app, 'exit');
  const deadline = Date.now() + 30_000;
  let ready = false;
  while (!ready && Date.now() < deadline && app.exitCode === null) {
    ready = await fetch(new URL('/api/health', origin), { signal: AbortSignal.timeout(1000) })
      .then(response => response.ok, () => false);
    if (!ready) await delay(100);
  }
  assert.ok(ready, 'The standalone build must be ready before running the poll checks');
  const requestOptions = { baseURL: origin.origin, extraHTTPHeaders: { origin: origin.origin } };
  owner = await request.newContext(requestOptions);
  otherOwner = await request.newContext(requestOptions);
  anonymous = await request.newContext(requestOptions);
  await nativeLogin(owner, origin.origin, {
    name: 'Poll Budget Host',
    email: 'poll-budget-host@example.invalid',
    password: `Fixture-only-${randomUUID()}`,
    timezone: 'UTC',
  }, true);
  const dashboard = await owner.get('/dashboard');
  assert.ok(dashboard.ok(), 'The signed-in host must be provisioned');
  await nativeLogin(otherOwner, origin.origin, {
    name: 'Second Poll Budget Host',
    email: 'poll-budget-second-host@example.invalid',
    password: `Fixture-only-${randomUUID()}`,
    timezone: 'UTC',
  }, true);
  assert.ok((await otherOwner.get('/dashboard')).ok(), 'The second host must be provisioned');
  const dateAt = (offset, hour) => {
    const date = new Date();
    date.setUTCDate(date.getUTCDate() + 14 + offset);
    date.setUTCHours(hour, 0, 0, 0);
    return date.toISOString();
  };
  async function codeFor(poll, email) {
    const isPollCode = ({ payload }) => payload.to.includes(email)
      && payload.subject === 'Confirm your Neander Meeting Booking poll vote';
    const response = await anonymous.post(`/api/public/polls/${poll.token}/vote/request`, { data: { email } });
    assert.equal(response.status(), 202);
    assert.deepEqual(await response.json(), { ok: true });
    const repeated = await anonymous.post(`/api/public/polls/${poll.token}/vote/request`, { data: { email } });
    assert.equal(repeated.status(), 429, 'A second code has to wait a moment');
    assert.equal(provider.state.attempts.filter(isPollCode).length, 1,
      'The recipient cooldown allows only one attempt');
    const deliveries = [...provider.state.deliveries.values()].filter(isPollCode);
    assert.equal(deliveries.length, 1);
    const code = deliveries[0].payload.text.match(/^Neander Meeting Booking poll code: (\d{6})$/m)?.[1];
    assert.ok(code, 'The test mailbox must receive a confirmation code');
    return code;
  }
  await checkPollBallotBudget({ db, owner, anonymous, dateAt, measureLegacyRead, codeFor });
  await checkPollBookingNotifications({ db, owner, otherOwner, anonymous, dateAt, provider, codeFor });
  await checkPollSendBudget({ db, owner, anonymous, dateAt, provider });
  await checkPollSharedMailBudget({ db, owner, otherOwner, anonymous, dateAt, provider });
  console.log('PASS poll ballot cap, concurrent voting, results and booking');
} finally {
  await owner?.dispose();
  await otherOwner?.dispose();
  await anonymous?.dispose();
  if (app?.kill()) await appExit;
  await auth?.close();
  await provider?.close();
  await db.end();
}
