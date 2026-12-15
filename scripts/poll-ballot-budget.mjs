import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

async function json(response, status = 200) {
  assert.equal(response.status(), status, await response.text());
  return response.json();
}

export async function checkPollBallotBudget({ db, owner, anonymous, dateAt, measureLegacyRead }) {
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
  const vote = (email) => anonymous.post(`/api/public/polls/${poll.token}/vote`, {
    data: { name: 'Boundary voter', email, optionIds: [poll.options[0].id] },
  });
  await db.query('BEGIN');
  let pending;
  try {
    await db.query('SELECT id FROM poll WHERE id=$1 FOR UPDATE', [poll.id]);
    pending = Promise.all([vote('boundary-a@example.invalid'), vote('boundary-b@example.invalid')]);
    const deadline = Date.now() + 10_000;
    let waiting = 0;
    while (Date.now() < deadline) {
      await db.query('SELECT pg_stat_clear_snapshot()');
      const result = await db.query(`SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%from "poll"%for update%'`);
      waiting = result.rows[0].waiting;
      if (waiting === 2) break;
      await delay(50);
    }
    assert.equal(waiting, 2, 'Both requests must reach the poll lock before the final seat is available');
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    await pending?.catch(() => {});
    throw error;
  }
  const responses = await pending;
  assert.deepEqual(responses.map(response => response.status()).sort(), [201, 400]);
  assert.deepEqual(await responses.find(response => response.status() === 400).json(),
    { error: 'This poll has reached its voting limit.' });
  assert.equal((await db.query('SELECT id FROM poll_vote WHERE poll_id=$1', [poll.id])).rowCount, cap);
  assert.equal((await vote('voter-00001@example.invalid')).status(), 409, 'Duplicate ballots keep their normal response');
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
