import assert from 'node:assert/strict';
import { createHash, createHmac, randomInt } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

async function json(response, status = 200) {
  assert.equal(response.status(), status, await response.text());
  return response.json();
}

const namespace = 'daymark.poll-vote:';
const digest = value => createHash('sha256').update(value).digest('hex');

async function hostScope(db, pollId) {
  const { rows: [record] } = await db.query('SELECT host_id FROM poll WHERE id=$1', [pollId]);
  return namespace + digest(record.host_id) + ':';
}

function pollScope(host, pollId) {
  return host + digest(pollId) + ':';
}

const proofId = (poll, email) => namespace + digest(poll.id + email);

export async function seedPollVoteProof(db, poll, email) {
  const host = await hostScope(db, poll.id);
  const code = String(randomInt(1_000_000)).padStart(6, '0');
  const sign = value => createHmac('sha256', process.env.DAYMARK_APP_SECRET).update(value).digest('hex');
  const identifier = pollScope(host, poll.id) + sign(JSON.stringify([poll.id, email])) + ':to:' + sign(namespace + email);
  await db.query(`INSERT INTO verification (id, identifier, value, expires_at)
    VALUES ($1, $2, $3, (now() AT TIME ZONE 'UTC') + interval '15 minutes')`,
  [proofId(poll, email), identifier, 'open:0:' + sign(identifier + ':' + code)]);
  return code;
}

export async function checkPollBallotBudget({ db, owner, anonymous, dateAt, measureLegacyRead, codeFor = (poll, email) => seedPollVoteProof(db, poll, email) }) {
  const cap = 100;
  async function createFixture(offset, ballotCount) {
    const options = [dateAt(offset, 10), dateAt(offset, 11)];
    const poll = await json(await owner.post('/api/polls', {
      data: { title: 'Ballot limit fixture', durationMinutes: 30, showVotes: true, options },
    }), 201);
    await db.query(`WITH ballots AS (
      INSERT INTO poll_vote (id, poll_id, name, email, created_at)
      SELECT $1 || '-' || n, $1, 'Voter ' || n, 'voter-' || lpad(n::text, 5, '0') || '@example.invalid',
        timestamp '2025-01-01' + n * interval '1 second'
      FROM generate_series(1, $2::int) AS n RETURNING id
    )
    INSERT INTO poll_vote_option (vote_id, option_id)
    SELECT ballots.id, poll_option.id FROM ballots CROSS JOIN poll_option WHERE poll_option.poll_id=$1`,
    [poll.id, ballotCount]);
    return poll;
  }

  async function checkResultsAndBooking(poll, truncated, measure = async (_label, _optionRows, read) => read()) {
    const path = `/api/public/polls/${poll.token}`;
    const optionRows = cap * poll.options.length;
    const visible = await measure('public results', optionRows, async () => json(await anonymous.get(path)));
    assert.equal(visible.votes.length, cap);
    assert.equal(visible.votesTruncated, truncated);
    assert.ok(visible.votes.every(vote => !Object.hasOwn(vote, 'email')));
    assert.equal(visible.votes[0].name, 'Voter 1');

    const host = await measure('host results', optionRows,
      async () => json(await owner.get(`/api/polls/${poll.id}/results`)));
    assert.equal(host.votesTruncated, truncated);
    for (const result of host.results) {
      const voters = visible.votes.filter(vote => vote.optionIds.includes(result.id));
      assert.equal(result.voteCount, voters.length);
      assert.deepEqual(result.voters.map(voter => voter.name), voters.map(voter => voter.name));
    }

    const extra = { name: 'Extra attendee', email: 'extra@example.invalid' };
    const booked = await measure('host booking', 0, async () => json(await owner.post(`/api/polls/${poll.id}/book`, {
      data: { startUtc: poll.options[0].startUtc, extraAttendees: [host.results[0].voters[0], extra] },
    }), 201));
    const attendees = await db.query(`SELECT invitee_email AS email, -1 AS position FROM booking WHERE id=$1
      UNION ALL SELECT email, position FROM booking_attendee WHERE booking_id=$1 ORDER BY position`, [booked.id]);
    assert.deepEqual(attendees.rows.map(row => row.email), [
      ...host.results[0].voters.map(voter => voter.email), extra.email,
    ]);
    assert.equal((await json(await anonymous.get(path))).status, 'closed');
  }

  const poll = await createFixture(6, cap - 1);
  const vote = (email, code) => anonymous.post(`/api/public/polls/${poll.token}/vote`, {
    data: { name: 'Boundary voter', email, code, optionIds: [poll.options[0].id] },
  });
  const usedAddress = 'voter-00001@example.invalid';
  const firstAddress = 'boundary-a@example.invalid';
  const secondAddress = 'boundary-b@example.invalid';
  const firstCode = await codeFor(poll, firstAddress);
  const secondCode = await codeFor(poll, secondAddress);
  const expiredAddress = 'expired@example.invalid';
  const expiredCode = await seedPollVoteProof(db, poll, expiredAddress);
  await db.query("UPDATE verification SET expires_at=(now() AT TIME ZONE 'UTC') - interval '1 second' WHERE id=$1",
    [proofId(poll, expiredAddress)]);
  assert.equal((await vote(expiredAddress, expiredCode)).status(), 403, 'Expired proofs must be denied');
  const differentPoll = await createFixture(5, 0);
  await json(await anonymous.post(`/api/public/polls/${differentPoll.token}/vote`, { data: {
    name: 'Boundary voter', email: firstAddress, code: firstCode, optionIds: [differentPoll.options[0].id],
  } }), 403);
  assert.equal((await db.query('SELECT id FROM poll_vote WHERE poll_id=$1', [differentPoll.id])).rowCount, 0);
  for (const code of [undefined, secondCode]) {
    const denied = await Promise.all([vote(usedAddress, code), vote(firstAddress, code)]);
    const denials = await Promise.all(denied.map(response => json(response, 403)));
    assert.deepEqual(denials[0], denials[1]);
    assert.equal((await db.query('SELECT id FROM poll_vote WHERE poll_id=$1', [poll.id])).rowCount, cap - 1);
  }

  const candidates = [[firstAddress, firstCode], [secondAddress, secondCode]];
  const initial = await Promise.all(candidates.map(([email, code]) => vote(email, code)));
  // A concurrent voter can receive a retryable response before the winning
  // transaction commits. Check the final-seat result using that same proof.
  const responses = await Promise.all(initial.map((response, index) =>
    response.status() === 503 ? vote(...candidates[index]) : response));
  assert.deepEqual(responses.map(response => response.status()).sort(), [201, 400]);
  assert.deepEqual(await responses.find(response => response.status() === 400).json(),
    { error: 'This poll has reached its voting limit.' });
  assert.equal((await db.query('SELECT id FROM poll_vote WHERE poll_id=$1', [poll.id])).rowCount, cap);
  const [winner, winnerCode] = candidates[responses.findIndex(response => response.status() === 201)];
  assert.equal((await vote(winner, winnerCode)).status(), 403, 'A used proof cannot be replayed');
  await json(await anonymous.post(`/api/public/polls/${poll.token}/vote`, { data: {
    name: 'Voter 1', email: usedAddress, code: await codeFor(poll, usedAddress), optionIds: [poll.options[0].id],
  } }));
  const changed = await db.query(`SELECT option_id FROM poll_vote_option JOIN poll_vote ON poll_vote.id=vote_id
    WHERE poll_vote.poll_id=$1 AND email=$2`, [poll.id, usedAddress]);
  assert.deepEqual(changed.rows, [{ option_id: poll.options[0].id }], 'A verified voter replaces their own earlier choice');
  assert.equal((await db.query('SELECT id FROM poll_vote WHERE poll_id=$1', [poll.id])).rowCount, cap, 'Changing a vote adds no ballot');
  await checkResultsAndBooking(poll, false);

  // Give the planner realistic statistics and enough rows to distinguish
  // bounded index reads from reading and discarding the legacy ballots.
  const legacyCount = measureLegacyRead ? 20_000 : cap + 3;
  const legacy = await createFixture(7, legacyCount);
  if (measureLegacyRead) await db.query('ANALYZE poll_vote, poll_vote_option');
  await checkResultsAndBooking(legacy, true, measureLegacyRead);
  const stored = await db.query('SELECT count(*)::int AS count FROM poll_vote WHERE poll_id=$1', [legacy.id]);
  assert.equal(stored.rows[0].count, legacyCount);
}

export async function checkPollSendBudget({ db, owner, anonymous, dateAt, provider }) {
  const polls = [];
  for (const offset of [8, 9, 10]) {
    polls.push(await json(await owner.post('/api/polls', { data: {
      title: 'Shared send budget fixture', durationMinutes: 30, showVotes: false, options: [dateAt(offset, 10), dateAt(offset, 11)],
    } }), 201));
  }
  const [first, second, third] = polls;

  const scope = await hostScope(db, first.id);
  const countActive = async () => (await db.query(
    "SELECT count(*)::int AS count FROM verification WHERE identifier LIKE $1 AND expires_at > (now() AT TIME ZONE 'UTC')",
    [scope + '%'],
  )).rows[0].count;
  const attempts = () => provider.state.attempts.filter(({ payload }) => payload.subject === 'Confirm your Neander Meeting Booking poll vote').length;
  const request = ({ token }, email) => anonymous.post(`/api/public/polls/${token}/vote/request`, { data: { email } });

  const tooMany = { error: 'Too many people are voting right now. Try again in 15 minutes.' };
  const beforePollLimit = attempts();
  await seedUsedPollSends(db, pollScope(scope, first.id), 79);
  assert.deepEqual(await json(await request(first, 'poll-budget-final@example.invalid'), 202), { ok: true });
  assert.equal(attempts(), beforePollLimit + 1, 'The first poll can use its last send');
  assert.deepEqual(await json(await request(first, 'poll-budget-suppressed@example.invalid'), 429), tooMany);
  assert.equal(attempts(), beforePollLimit + 1, 'A full poll must suppress sends even with host capacity remaining');
  const otherRecipient = 'poll-budget-other@example.invalid';
  assert.deepEqual(await json(await request(second, otherRecipient), 202), { ok: true });
  assert.equal(attempts(), beforePollLimit + 2);
  assert.ok([...provider.state.deliveries.values()].some(({ payload }) => payload.to.includes(otherRecipient)),
    'A second poll can deliver a code after the first poll reaches its allocation');

  // Use two polls with capacity remaining to exercise the last host slot.
  const headroom = 99 - await countActive();
  assert.ok(headroom > 0);
  await seedUsedPollSends(db, pollScope(scope, third.id), headroom);
  const before = attempts();
  const responses = await contendForPollSendBudget(db, () =>
    Promise.all([second, third].map((poll, index) => request(poll, `shared-budget-${index}@example.invalid`))));
  assert.deepEqual(responses.map(response => response.status()).sort(), [202, 429]);
  assert.equal(attempts(), before + 1, 'The host has one remaining send across both polls');
  assert.equal(await countActive(), 100);
  assert.deepEqual(await json(await request(second, 'over-budget@example.invalid'), 429), tooMany);
  assert.equal(attempts(), before + 1, 'Suppressed requests must never reach the mail provider');
  console.log('PASS concurrent confirmation emails share the host send budget');
}

async function seedUsedPollSends(db, prefix, total) {
  await db.query(`INSERT INTO verification (id, identifier, value, expires_at)
    SELECT $1::text || n::text, $1::text || n::text, 'used', (now() AT TIME ZONE 'UTC') + interval '15 minutes'
    FROM generate_series(1, $2::int) AS n`, [prefix, total]);
}

async function contendForPollSendBudget(db, startRequests) {
  await db.query('BEGIN');
  let pending;
  try {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [namespace]);
    pending = startRequests();
    void pending.catch(() => {});
    let waiting = 0;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      await db.query('SELECT pg_stat_clear_snapshot()');
      const result = await db.query(`SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname=current_database() AND wait_event_type='Lock' AND wait_event='advisory'
          AND query LIKE 'select pg_advisory_xact_lock%'`);
      waiting = result.rows[0].waiting;
      if (waiting === 2) break;
      await delay(50);
    }
    assert.equal(waiting, 2, 'Both polls must reach the deployment reservation lock');
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    await pending?.catch(() => {});
    throw error;
  }
  return pending;
}

export async function checkPollSharedMailBudget({ db, owner, otherOwner, anonymous, dateAt, provider }) {
  // Start a fresh allowance window after the earlier ballot and host tests.
  await db.query(`UPDATE verification SET expires_at=(now() AT TIME ZONE 'UTC') - interval '1 second'
    WHERE identifier LIKE $1`, [namespace + '%']);
  const polls = [];
  for (const [host, offset] of [[owner, 11], [owner, 12], [otherOwner, 13]]) {
    polls.push(await json(await host.post('/api/polls', { data: {
      title: 'Deployment mail budget fixture', durationMinutes: 30, showVotes: true,
      options: [dateAt(offset, 10), dateAt(offset, 11)],
    } }), 201));
  }
  const [first, second, third] = polls;
  assert.notEqual(await hostScope(db, second.id), await hostScope(db, third.id));
  const request = async (poll, email) => (await anonymous.post(`/api/public/polls/${poll.token}/vote/request`, { data: { email } })).status();
  const vote = (poll, email, code) => anonymous.post(`/api/public/polls/${poll.token}/vote`, {
    data: { name: 'Shared budget voter', email, code, optionIds: [poll.options[0].id] },
  });
  const attempts = () => provider.state.attempts.filter(({ payload }) => payload.subject === 'Confirm your Neander Meeting Booking poll vote');
  const activeCount = async () => (await db.query(`SELECT count(*)::int AS total FROM verification
    WHERE identifier LIKE $1 AND expires_at > (now() AT TIME ZONE 'UTC')`, [namespace + '%'])).rows[0].total;

  const mailbox = 'shared-destination@example.invalid';
  assert.equal(await request(first, mailbox), 202);
  const firstAttempt = attempts().at(-1).payload;
  assert.deepEqual(firstAttempt.to, [mailbox]);
  const code = firstAttempt.text.match(/^Neander Meeting Booking poll code: (\d{6})$/m)?.[1];
  assert.ok(code);
  // Two more codes went to this mailbox before, so one of its four is left.
  await db.query(`INSERT INTO verification (id, identifier, value, expires_at)
    SELECT id || n::text, identifier, 'used', expires_at FROM verification, generate_series(1, 2) AS n WHERE identifier LIKE $1`, [namespace + '%:to:%']);
  const shared = await contendForPollSendBudget(db, () => Promise.all([request(second, mailbox.toUpperCase()), request(third, mailbox)]));
  assert.deepEqual(shared.sort(), [202, 429]);
  assert.equal(attempts().filter(({ payload }) => payload.to.includes(mailbox)).length, 2,
    'Concurrent requests across hosts share the normalized mailbox allowance');
  assert.equal(await activeCount(), 4, 'Only admitted requests reserve a send');
  assert.equal((await vote(third, mailbox, code)).status(), 403, 'The original proof is scoped to its poll');
  assert.equal((await vote(first, 'other-mailbox@example.invalid', code)).status(), 403);
  assert.equal((await vote(first, mailbox, code)).status(), 201);
  assert.equal((await vote(first, mailbox, code)).status(), 403, 'The proof is single-use');
  assert.equal(await activeCount(), 4, 'Using a proof keeps its send reservation');
  console.log('PASS concurrent poll confirmation emails share the mailbox allowance across hosts');

  const waitingMailbox = 'waiting-voter@example.invalid';
  const waitingCode = await seedPollVoteProof(db, third, waitingMailbox);
  const beforeRepeat = attempts().length;
  assert.equal(await request(third, waitingMailbox), 429);
  assert.equal(attempts().length, beforeRepeat, 'A second code has to wait a moment');

  // Reserve prior sends from other fixture hosts, leaving one deployment slot.
  for (const [index, total] of [75, 75, 75, 69].entries()) {
    const historicalHost = namespace + digest(`historical-mail-host-${index}`) + ':';
    await seedUsedPollSends(db, pollScope(historicalHost, 'historical-poll'), total);
  }
  assert.equal(await activeCount(), 299);
  const before = attempts().length;
  const last = await contendForPollSendBudget(db, () => Promise.all([
    request(second, 'deployment-budget-a@example.invalid'), request(third, 'deployment-budget-b@example.invalid'),
  ]));
  assert.deepEqual(last.sort(), [202, 429]);
  assert.equal(attempts().length, before + 1, 'Different hosts share the final deployment send');
  assert.equal(await activeCount(), 300);
  assert.equal(await request(third, 'deployment-budget-suppressed@example.invalid'), 429);
  assert.equal(attempts().length, before + 1, 'A full deployment allowance suppresses further mail');
  assert.equal(await activeCount(), 300);
  assert.equal((await vote(third, waitingMailbox, waitingCode)).status(), 201,
    'A code that was sent remains redeemable even at the deployment limit');
  console.log('PASS concurrent poll confirmation emails share the deployment allowance across hosts');
}
