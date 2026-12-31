import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { drizzle } from 'drizzle-orm/node-postgres';

const tenantId = 'fictional-tenant';
const origin = 'http://daymark.example.invalid';
let database;
const revocationTimes = new Map();
const accountReads = new Map();

export function getDb() { return database; }
export function authConfiguration() { return { tenantId }; }
export function tenantAuth() {
  return { getUser: async uid => {
    await accountReads.get(uid)?.();
    return { email: uid + '@example.invalid', emailVerified: true, tokensValidAfterTime: revocationTimes.get(uid) };
  }, verifyIdToken: async token => {
    const { uid, authenticatedAt = Math.floor(Date.now() / 1000) } = JSON.parse(token);
    return { uid, email: uid + '@example.invalid', email_verified: true, auth_time: authenticatedAt };
  } };
}
export function sessionId(cookie) { return createHash('sha256').update(cookie).digest('hex'); }
export function sessionCookieName() { return 'daymark.' + tenantId + '.session'; }
export class UsernameTakenError extends Error {}
export async function claimUsername() {}
export class InvitationError extends Error {}
export async function readInvitation() { return null; }
export async function join() { throw new InvitationError('None here.'); }
export function sessionCookie(headers) { return headers.get('cookie')?.split('=')[1]; }

test('concurrent managed sign-ins respect both per-identity limits', async () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    create table "user" (id text primary key, name text, email text, email_verified integer, image text,
      created_at text, updated_at text, timezone text, username text, booking_emails integer, workspace_name text, workspace_logo text,
      workspace_id text, role text, deactivated_at text, email_unconfirmed integer, team_emails integer);
    create table session (id text primary key, token text, user_id text, created_at text,
      expires_at text, updated_at text, ip_address text, user_agent text);
    create table verification (id text primary key, identifier text, value text,
      expires_at text, created_at text, updated_at text not null);
  `);

  // Model PostgreSQL's transaction lock locally while executing the generated lease queries.
  // SQLite uses one connection, so assert the bound lock keys separately.
  const lockKeys = [];
  let held = false;
  function querySqlite(query, params) {
    const text = typeof query === 'string' ? query : query.text;
    const statement = sqlite.prepare(text.replace(/\$\d+/g, '?').replace(/\bdefault\b/g, 'null').replace(/::text\b/g,'')
      .replace(' for update skip locked', '').replace(' for no key update', ''));
    statement.setReturnArrays(query.rowMode === 'array');
    const rows = statement.all(...params.map(value => typeof value === 'boolean' ? Number(value) : value));
    const driverTimestamp = value => value.length === 10 ? value + ' 00:00:00' : value.replace('T',' ').replace(/Z$/,'');
    if (text.startsWith('select "created_at", "expires_at" from "verification"')) {
      // Model the PostgreSQL driver's text for timestamps without a time zone.
      return { rows: rows.map(row => row.map(driverTimestamp)) };
    }
    if (text.endsWith('returning "id", "created_at"')) {
      return { rows: rows.map(([id, createdAt]) => [id, driverTimestamp(createdAt)]) };
    }
    return { rows };
  }
  const direct = drizzle({ client: { async query(query, params = []) {
    return querySqlite(query, params);
  } } });
  database = {
    select(fields) { return direct.select(fields); },
    async transaction(run, options) {
      let unlock;
      const tx = drizzle({ client: { async query(query, params = []) {
        const text = typeof query === 'string' ? query : query.text;
        if (text === 'begin isolation level read committed' || text === 'begin') return { rows: [] };
        if (text.startsWith('select pg_try_advisory_xact_lock(')) {
          lockKeys.push(params);
          if (held) return { rows: [{ acquired: false }] };
          held = true;
          unlock = () => { held = false; };
          sqlite.exec('begin');
          return { rows: [{ acquired: true }] };
        }
        if (text === 'commit' || text === 'rollback') {
          if (unlock) {
            sqlite.exec(text);
            unlock();
          }
          return { rows: [] };
        }
        assert.ok(unlock, 'The transaction must acquire its lock before accessing lease state');
        return querySqlite(query, params);
      } } });
      return tx.transaction(run, options);
    },
  };
  const priorOrigin = process.env.DAYMARK_APP_URL;
  process.env.DAYMARK_APP_URL = origin;
  const routeUrl = new URL('../app/api/auth/managed/route.ts', import.meta.url).href;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === routeUrl) {
        if (specifier.endsWith('/server/auth') || specifier.endsWith('/server/db') || specifier.endsWith('/server/public-usernames')
          || specifier.endsWith('/server/invitations')) {
          return { url: import.meta.url, shortCircuit: true };
        }
        if (specifier.startsWith('.')) return nextResolve(specifier + '.ts', context);
        if (specifier === 'next/server') return nextResolve('next/server.js', context);
      }
      return nextResolve(specifier, context);
    },
  });

  try {
    const { DELETE, POST } = await import(routeUrl);
    let tokenSequence = 0;
    const exchangeOnly = (id, cookie, deviceRecoveryId, authenticatedAt) => POST(new Request(origin, {
      method: 'POST', headers: cookie ? { origin, cookie } : { origin },
      body: JSON.stringify({ idToken: JSON.stringify({ uid: id, sequence: ++tokenSequence, authenticatedAt }), timezone: 'UTC', deviceRecoveryId }),
    }));
    const exchange = (id, ...rest) => {
      sqlite.prepare('insert or ignore into user (id, username, email_unconfirmed) values (?, ?, 0)').run(id, 'host-' + id);
      return exchangeOnly(id, ...rest);
    };
    const stranger = await exchangeOnly('stranger');
    assert.equal(stranger.status, 403, 'Nobody gets in without an invitation');
    assert.equal((await stranger.json()).code, 'NO_ACCOUNT');
    assert.equal(stranger.headers.get('set-cookie'), null);
    assert.equal(sqlite.prepare("select count(*) as total from user where id = 'stranger'").get().total, 0);
    await exchange('gone-colleague');
    sqlite.exec("update user set deactivated_at = '2026-01-01' where id = 'gone-colleague'");
    assert.equal((await (await exchange('gone-colleague')).json()).code, 'DEACTIVATED');
    lockKeys.splice(0);
    const issuanceKey = id => 'daymark.session-issuance:' + JSON.stringify([tenantId, id]);
    const active = id => sqlite.prepare('select count(*) as total from session where user_id = ?').get(id).total;
    const issued = id => sqlite.prepare('select count(*) as total from verification where identifier = ?').get(issuanceKey(id)).total;
    const responseCookie = response => response.headers.get('set-cookie').split(';')[0];
    const leaseOwner = cookie => sqlite.prepare('select user_id from session where id = ?')
      .get(sessionId(cookie.split('=')[1]))?.user_id;
    const batch = async (id, attempts, accepted, cookie) => {
      const results = await Promise.all(Array.from({ length: attempts }, () => exchange(id, cookie)));
      assert.ok(lockKeys.length >= attempts);
      assert.ok(lockKeys.splice(0).every(([key]) => key === issuanceKey(id)));
      assert.equal(results.filter(result => result.status === 200).length, accepted);
      for (const result of results) {
        if (result.status === 200) assert.ok(result.headers.has('set-cookie'));
        else {
          assert.equal(result.status, 429);
          assert.equal(result.headers.get('set-cookie'), null);
        }
      }
      return results.filter(result => result.status === 200).map(responseCookie);
    };

    const [oldCookie, expiringCookie, ...otherCookies] = await batch('host-one', 7, 5);
    assert.equal(active('host-one'), 5);
    const [newCookie, duplicateCookie] = await batch('host-one', 2, 2, oldCookie);
    assert.equal(duplicateCookie, newCookie);
    assert.equal(leaseOwner(oldCookie), undefined);
    assert.equal(leaseOwner(newCookie), 'host-one');
    assert.equal(active('host-one'), 5);
    assert.equal(issued('host-one'), 6);

    // The browser still sends the old cookie when the replacement response is lost.
    const [recoveredCookie] = await batch('host-one', 1, 1, oldCookie);
    assert.equal(recoveredCookie, newCookie);
    assert.equal(leaseOwner(oldCookie), undefined);
    assert.equal(leaseOwner(newCookie), 'host-one');
    assert.equal(active('host-one'), 5);
    assert.equal(issued('host-one'), 6);

    sqlite.prepare('update session set expires_at = ? where id = ?')
      .run('2000-01-01', sessionId(expiringCookie.split('=')[1]));
    const [freshCookie] = await batch('host-one', 2, 1);
    assert.equal(active('host-one'), 5);

    // Ending every lease restores device capacity while the issuance window is still open.
    let remaining = 5;
    for (const cookie of [newCookie, freshCookie, ...otherCookies]) {
      assert.equal(leaseOwner(cookie), 'host-one');
      const response = await DELETE(new Request(origin, { method: 'DELETE', headers: { origin, cookie } }));
      assert.equal(response.status, 200);
      assert.equal(responseCookie(response), sessionCookieName() + '=');
      const cookieAttributes = response.headers.get('set-cookie').split(';').map(attribute => attribute.trim());
      assert.ok(cookieAttributes.includes('Max-Age=0'));
      assert.ok(cookieAttributes.includes('Path=/'));
      assert.equal(leaseOwner(cookie), undefined);
      assert.equal(active('host-one'), --remaining);
      assert.equal(issued('host-one'), 7);
      assert.deepEqual(lockKeys.splice(0), [[issuanceKey('host-one')]]);
    }
    const [currentCookie] = await batch('host-one', 6, 3);
    await batch('host-one', 1, 0, currentCookie);
    assert.equal(active('host-one'), 3);
    assert.equal(issued('host-one'), 10);
    assert.equal(leaseOwner(currentCookie), 'host-one');
    const [otherCookie] = await batch('host-two', 1, 1, currentCookie);
    assert.equal(leaseOwner(currentCookie), 'host-one');
    assert.equal(leaseOwner(otherCookie), 'host-two');
    assert.equal(active('host-two'), 1);

    const [predecessor] = await batch('predecessor-logout', 1, 1);
    const [successor] = await batch('predecessor-logout', 1, 1, predecessor);
    assert.equal(leaseOwner(predecessor), undefined);
    assert.equal(leaseOwner(successor), 'predecessor-logout');
    const logoutPredecessor = await DELETE(new Request(origin, { method: 'DELETE', headers: { origin, cookie: predecessor } }));
    assert.equal(logoutPredecessor.status, 200);
    assert.equal(leaseOwner(successor), undefined);
    assert.deepEqual(lockKeys.splice(0), [[issuanceKey('predecessor-logout')]]);
    for (const signedOutCookie of [predecessor, successor]) {
      const deferred = await exchange('predecessor-logout', signedOutCookie, undefined, Math.floor(Date.now()/1000)-2);
      assert.equal(deferred.status, 401);
      assert.equal(deferred.headers.get('set-cookie'), null);
      assert.equal(active('predecessor-logout'), 0);
    }
    assert.deepEqual(lockKeys.splice(0), [[issuanceKey('predecessor-logout')], [issuanceKey('predecessor-logout')]]);

    const [endLease] = await batch('logout-first', 1, 1);
    const ended = await DELETE(new Request(origin, { method: 'DELETE', headers: { origin, cookie: endLease } }));
    assert.equal(ended.status, 200);
    const queued = await exchange('logout-first', endLease, undefined, Math.floor(Date.now()/1000)-2);
    assert.equal(queued.status, 401);
    assert.equal(queued.headers.get('set-cookie'), null);
    assert.equal(active('logout-first'), 0);
    assert.deepEqual(lockKeys.splice(0), [[issuanceKey('logout-first')], [issuanceKey('logout-first')]]);
    sqlite.prepare('update verification set created_at=? where identifier=?')
      .run(new Date(Date.now()-2_000).toISOString(), 'daymark.session-issuance:logout:' + JSON.stringify([tenantId,'logout-first']));
    const [freshAfterLogout]=await batch('logout-first', 1, 1, endLease);
    assert.equal(leaseOwner(freshAfterLogout),'logout-first');

    const [olderCookie]=await batch('successor-first',1,1);
    const [latestCookie]=await batch('successor-first',1,1,olderCookie);
    assert.equal((await DELETE(new Request(origin,{method:'DELETE',headers:{origin,cookie:latestCookie}}))).status,200);
    const delayed=await exchange('successor-first',olderCookie,undefined,Math.floor(Date.now()/1000)-2);
    assert.equal(delayed.status,401);
    assert.equal(delayed.headers.get('set-cookie'),null);
    assert.equal(active('successor-first'),0);
    assert.deepEqual(lockKeys.splice(0),[[issuanceKey('successor-first')],[issuanceKey('successor-first')]]);
    const laterAuthentication=Math.floor(Date.now()/1000)+1;
    const newExchange=await exchange('successor-first',olderCookie,undefined,laterAuthentication);
    assert.equal(newExchange.status,200);
    const refreshedCookie=responseCookie(newExchange);
    const delayedAfterRefresh=await exchange('successor-first',olderCookie,undefined,laterAuthentication-3);
    assert.equal(delayedAfterRefresh.status,401);
    assert.equal(delayedAfterRefresh.headers.get('set-cookie'),null);
    assert.equal(leaseOwner(refreshedCookie),'successor-first');
    assert.equal(active('successor-first'),1);
    assert.equal((await DELETE(new Request(origin,{method:'DELETE',headers:{origin,cookie:olderCookie}}))).status,200);
    assert.equal(leaseOwner(refreshedCookie),'successor-first');
    lockKeys.splice(0);

    const [original]=await batch('double-rotation',1,1);
    const [intermediate]=await batch('double-rotation',1,1,original);
    const [current]=await batch('double-rotation',1,1,intermediate);
    assert.equal(active('double-rotation'),1);
    assert.equal(leaseOwner(current),'double-rotation');
    const delayedOriginalBeforeLogout=await exchange('double-rotation',original,undefined,Math.floor(Date.now()/1000)-2);
    assert.equal(delayedOriginalBeforeLogout.status,401);
    assert.equal(delayedOriginalBeforeLogout.headers.get('set-cookie'),null);
    assert.equal(active('double-rotation'),1);
    assert.equal((await DELETE(new Request(origin,{method:'DELETE',headers:{origin,cookie:original}}))).status,200);
    assert.equal(leaseOwner(current),undefined);
    const logoutRecords=sqlite.prepare('select id from verification where identifier=?')
      .all('daymark.session-issuance:logout:'+JSON.stringify([tenantId,'double-rotation']));
    assert.equal(logoutRecords.length,3,'Signing out covers every rotation in the same device chain');
    const delayedOriginal=await exchange('double-rotation',original,undefined,Math.floor(Date.now()/1000)-2);
    assert.equal(delayedOriginal.status,401);
    assert.equal(delayedOriginal.headers.get('set-cookie'),null);
    assert.equal(active('double-rotation'),0);
    assert.deepEqual(lockKeys.splice(0),Array.from({length:3},()=>[issuanceKey('double-rotation')]));

    const expired = '2000-01-01';
    const insertVerification = sqlite.prepare(
      'insert into verification (id, identifier, value, expires_at, updated_at) values (?, ?, ?, ?, ?)',
    );
    for (let index = 0; index < 101; index++) {
      insertVerification.run('abandoned-' + index, issuanceKey('former-host'), 'session-issued', expired, expired);
    }
    insertVerification.run('other-purpose', 'other-purpose', 'session-issued', expired, expired);
    sqlite.prepare('update verification set expires_at = ? where identifier = ?')
      .run('2001-01-01', issuanceKey('host-one'));

    await batch('host-one', 1, 1);
    assert.equal(active('host-one'), 4);
    assert.equal(issued('former-host'), 1);
    await batch('host-one', 1, 1);
    await batch('host-one', 1, 0, otherCookie);
    assert.equal(active('host-one'), 5);
    assert.equal(issued('former-host'), 0);
    assert.equal(issued('host-one'), 2);
    assert.equal(issued('host-two'), 1);
    assert.equal(sqlite.prepare('select count(*) as total from verification where id = ?').get('other-purpose').total, 1);

    for (const withPredecessor of [false, true]) {
      const uid = `revoked-host-${withPredecessor}`;
      const [predecessor] = await batch(uid, 5, 5);
      const [revokedCookie] = await batch(uid, 1, 1, predecessor);
      let installed = revokedCookie;
      for (let remaining=4; remaining>0; remaining--) [installed] = await batch(uid, 1, 1, installed);
      assert.equal(issued(uid), 10);
      sqlite.prepare('update session set created_at = ? where user_id = ?').run(expired, uid);
      sqlite.prepare('update verification set value = ?, created_at = ? where identifier = ?')
        .run('2000-01-01T00:00:00.000Z',new Date().toISOString(),issuanceKey(uid));
      revocationTimes.set(uid, new Date(Date.now() - 5000).toUTCString());
      assert.equal(active(uid), 5);
      const [current] = await batch(uid, 1, 1, withPredecessor ? predecessor : undefined);
      assert.notEqual(current, revokedCookie);
      assert.equal(leaseOwner(current), uid);
      assert.equal(leaseOwner(revokedCookie), undefined);
      assert.equal(active(uid), 1);
    }

    const legacy = 'over-capacity-host';
    const [oldDevice] = await batch(legacy, 5, 5);
    const insertLegacyLease = sqlite.prepare('insert into session (id,token,user_id,created_at,expires_at,updated_at) values (?,?,?,?,?,?)');
    const now = new Date().toISOString(), future = new Date(Date.now()+60_000).toISOString();
    insertLegacyLease.run('legacy-extra', 'legacy-extra', legacy, now, future, expired);
    sqlite.prepare('update session set updated_at = ? where id = ?').run(expired, sessionId(oldDevice.split('=')[1]));
    const refused = await exchange(legacy);
    assert.equal(refused.status, 429);
    const limit = await refused.json();
    assert.equal(limit.code, 'DEVICE_LIMIT');
    assert.equal(limit.replacementCount, 2);
    const recovery = limit.deviceRecoveryId;
    assert.match(recovery, /^[\da-f-]{36}$/);
    assert.equal(active(legacy), 6);
    assert.equal(issued(legacy), 5);
    const first = await exchange(legacy, undefined, recovery);
    assert.equal(first.status, 200);
    const firstCookie = responseCookie(first);
    assert.equal(active(legacy), 5);
    assert.equal(leaseOwner(firstCookie), legacy);
    assert.equal(leaseOwner(oldDevice), undefined);
    assert.equal(sqlite.prepare("select id from session where id='legacy-extra'").get(), undefined);
    const firstId = sessionId(firstCookie.split('=')[1]);
    sqlite.prepare('delete from session where id = ?').run(firstId);
    const recoveryRow = 'daymark.session-issuance:recovery:' + firstId;
    sqlite.prepare('update verification set expires_at = ? where id = ?').run(expired, recoveryRow);
    sqlite.prepare('delete from verification where id = ? and expires_at <= ?').run(recoveryRow, now);
    await batch(legacy, 1, 1);
    const liveIds = () => sqlite.prepare('select id from session where user_id=? order by id').all(legacy);
    const beforeStaleRetry = liveIds();
    const staleRetry = await exchange(legacy, undefined, recovery);
    assert.equal(staleRetry.status, 429);
    const stale = await staleRetry.json();
    assert.equal(stale.code, 'DEVICE_RECOVERY_EXPIRED');
    assert.equal(staleRetry.headers.get('set-cookie'), null);
    assert.deepEqual(liveIds(), beforeStaleRetry);
    assert.equal(issued(legacy), 7);
    const confirmedAgain = stale.deviceRecoveryId;
    assert.notEqual(confirmedAgain, recovery);
    const replacement = await exchange(legacy, undefined, confirmedAgain);
    assert.equal(replacement.status, 200);
    const replacementCookie = responseCookie(replacement);
    assert.notEqual(replacementCookie, firstCookie);
    const afterReplacement = await exchange(legacy, undefined, confirmedAgain);
    assert.equal(afterReplacement.status, 200);
    assert.equal(responseCookie(afterReplacement), replacementCookie);
    assert.equal(active(legacy), 5);
    assert.equal(issued(legacy), 8);
    assert.equal((await DELETE(new Request(origin,{method:'DELETE',headers:{origin,cookie:replacementCookie}}))).status,200);
    const loggedOutRecovery=await exchange(legacy,undefined,confirmedAgain,Math.floor(Date.now()/1000)-2);
    assert.equal(loggedOutRecovery.status,401);
    assert.equal(loggedOutRecovery.headers.get('set-cookie'),null);
    assert.equal(active(legacy),4);

    const freshProof = Math.floor(Date.now()/1000)+1;
    const reusedAfterLogout = await exchange(legacy, undefined, confirmedAgain, freshProof);
    assert.equal(reusedAfterLogout.status, 401);
    assert.equal(reusedAfterLogout.headers.get('set-cookie'), null);
    assert.equal(active(legacy), 4);
    const newDevice = await exchange(legacy, undefined, undefined, freshProof);
    assert.equal(newDevice.status, 200);
    assert.equal(active(legacy), 5);
    const earlierProof = await exchange(legacy, undefined, confirmedAgain, freshProof-3);
    assert.equal(earlierProof.status, 401);
    assert.equal(earlierProof.headers.get('set-cookie'), null);
    assert.equal(active(legacy), 5);
    lockKeys.splice(0);

    const rotatingHost = 'recovered-cookie-rotated';
    const devices = await batch(rotatingHost, 5, 5);
    const recoveryLimit = await exchange(rotatingHost);
    assert.equal(recoveryLimit.status, 429);
    const confirmationId = (await recoveryLimit.json()).deviceRecoveryId;
    const recovered = await exchange(rotatingHost, undefined, confirmationId);
    assert.equal(recovered.status, 200);
    const rotatingCookie = responseCookie(recovered);
    const rotation = await exchange(rotatingHost, rotatingCookie);
    assert.equal(rotation.status, 200);
    const remainingCookie = devices.find(cookie => leaseOwner(cookie) === rotatingHost);
    assert.ok(remainingCookie);
    assert.equal((await DELETE(new Request(origin,{method:'DELETE',headers:{origin,cookie:remainingCookie}}))).status,200);
    assert.equal(active(rotatingHost), 4);
    const retryAfterRotation = await exchange(rotatingHost, undefined, confirmationId);
    assert.equal(retryAfterRotation.status, 401);
    assert.equal(retryAfterRotation.headers.get('set-cookie'), null);
    assert.equal(active(rotatingHost), 4);
    lockKeys.splice(0);

    const revokedPredecessorHost = 'forgotten-replacement-after-revocation';
    const [revokedPredecessor] = await batch(revokedPredecessorHost, 1, 1);
    const [revokedSuccessor] = await batch(revokedPredecessorHost, 1, 1, revokedPredecessor);
    const successorId = sessionId(revokedSuccessor.split('=')[1]);
    sqlite.prepare('update session set created_at = ? where id = ?').run('2000-01-01T00:00:00.000Z',successorId);
    revocationTimes.set(revokedPredecessorHost, new Date(Date.now()-1000).toUTCString());
    const fresh = await exchange(revokedPredecessorHost, revokedPredecessor);
    assert.equal(fresh.status, 200);
    const freshAfterRevocationCookie = responseCookie(fresh);
    assert.equal(leaseOwner(revokedPredecessor), undefined);
    assert.equal(leaseOwner(freshAfterRevocationCookie), revokedPredecessorHost);
    const lostResponse = await exchange(revokedPredecessorHost, revokedPredecessor);
    assert.equal(lostResponse.status, 200);
    assert.equal(responseCookie(lostResponse), freshAfterRevocationCookie);
    assert.equal(active(revokedPredecessorHost), 1);
    const predecessorSignout = await DELETE(new Request(origin,{method:'DELETE',headers:{origin,cookie:revokedPredecessor}}));
    assert.equal(predecessorSignout.status, 200);
    assert.equal(leaseOwner(freshAfterRevocationCookie), revokedPredecessorHost);
    assert.equal(active(revokedPredecessorHost), 1);
    lockKeys.splice(0);

    const prunedHost = 'predecessor-pruned-by-another-device';
    const [prunedCookie] = await batch(prunedHost, 1, 1);
    sqlite.prepare('update session set created_at = ? where user_id = ?').run('2000-01-01T00:00:00.000Z',prunedHost);
    revocationTimes.set(prunedHost, new Date(Date.now()-1000).toUTCString());
    const [pruningDevice] = await batch(prunedHost, 1, 1);
    assert.equal(leaseOwner(prunedCookie), undefined);
    const recoveredPruned = await exchange(prunedHost, prunedCookie);
    assert.equal(recoveredPruned.status, 200);
    const recoveredPrunedCookie = responseCookie(recoveredPruned);
    assert.equal(responseCookie(await exchange(prunedHost, prunedCookie)), recoveredPrunedCookie);
    assert.equal(active(prunedHost), 2);
    const logoutPruned = await DELETE(new Request(origin,{method:'DELETE',headers:{origin,cookie:prunedCookie}}));
    assert.equal(logoutPruned.status, 200);
    assert.equal(leaseOwner(recoveredPrunedCookie), prunedHost);
    assert.equal(leaseOwner(pruningDevice), prunedHost);
    assert.equal(active(prunedHost), 2);
    lockKeys.splice(0);

    const confirmedRotationHost = 'confirmation-replaces-predecessor';
    const [previous, released] = await batch(confirmedRotationHost, 5, 5);
    const pendingConfirmation = await exchange(confirmedRotationHost);
    assert.equal(pendingConfirmation.status, 429);
    const confirmedId = (await pendingConfirmation.json()).deviceRecoveryId;
    const confirmedRotation = await exchange(confirmedRotationHost, previous, confirmedId);
    assert.equal(confirmedRotation.status, 200);
    assert.equal(leaseOwner(previous), undefined);
    assert.equal((await DELETE(new Request(origin,{method:'DELETE',headers:{origin,cookie:released}}))).status,200);
    const ordinaryRetry = await exchange(confirmedRotationHost, previous);
    assert.equal(ordinaryRetry.status, 401);
    assert.equal(ordinaryRetry.headers.get('set-cookie'), null);
    assert.equal(active(confirmedRotationHost), 4);
    lockKeys.splice(0);

    const evictedHost = 'confirmed-replacement-evicts-another-device';
    const [evicted, kept] = await batch(evictedHost, 5, 5);
    const evictedId = sessionId(evicted.split('=')[1]);
    sqlite.prepare('update session set updated_at = ? where id = ?').run(expired, evictedId);
    const changeDevice = await exchange(evictedHost);
    assert.equal(changeDevice.status, 429);
    const recoveryId = (await changeDevice.json()).deviceRecoveryId;
    assert.equal((await exchange(evictedHost, undefined, recoveryId)).status, 200);
    assert.equal(leaseOwner(evicted), undefined);
    const reading = Promise.withResolvers(), finishRead = Promise.withResolvers();
    accountReads.set(evictedHost, () => {
      reading.resolve();
      return finishRead.promise;
    });
    const pending = exchange(evictedHost, evicted, undefined, Math.floor(Date.now()/1000)-3);
    try {
      await reading.promise;
      for (const cookie of [kept, evicted]) {
        assert.equal((await DELETE(new Request(origin,{method:'DELETE',headers:{origin,cookie}}))).status, 200);
      }
    } finally {
      accountReads.delete(evictedHost);
      finishRead.resolve();
    }
    const denied = await pending;
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get('set-cookie'), null);
    assert.equal(active(evictedHost), 4);
  } finally {
    revocationTimes.clear();
    accountReads.clear();
    hooks.deregister();
    if (priorOrigin === undefined) delete process.env.DAYMARK_APP_URL;
    else process.env.DAYMARK_APP_URL = priorOrigin;
    sqlite.close();
  }
});
