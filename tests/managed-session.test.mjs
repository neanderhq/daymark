import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { drizzle } from 'drizzle-orm/node-postgres';

const tenantId = 'fictional-tenant';
const origin = 'http://daymark.example.invalid';
let database;

export function getDb() { return database; }
export function authConfiguration() { return { tenantId }; }
export function tenantAuth() {
  return { verifyIdToken: async uid => ({
    uid, email: uid + '@example.invalid', auth_time: Math.floor(Date.now() / 1000),
  }) };
}
export function sessionId(cookie) { return createHash('sha256').update(cookie).digest('hex'); }
export function sessionCookieName() { return 'daymark.' + tenantId + '.session'; }
export function sessionCookie(headers) { return headers.get('cookie')?.split('=')[1]; }

test('concurrent managed sign-ins respect both per-identity limits', async () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    create table "user" (id text primary key, name text, email text, email_verified integer, image text,
      created_at text, updated_at text, timezone text, username text);
    create table session (id text primary key, token text, user_id text, created_at text,
      expires_at text, updated_at text, ip_address text, user_agent text);
    create table verification (id text primary key, identifier text, value text,
      expires_at text, created_at text, updated_at text not null);
  `);

  // Model PostgreSQL's transaction lock locally while executing the generated lease queries.
  let previous = Promise.resolve();
  database = {
    async transaction(run, options) {
      let unlock;
      const tx = drizzle({ client: { async query(query, params = []) {
        const text = typeof query === 'string' ? query : query.text;
        if (text === 'begin isolation level read committed') return { rows: [] };
        if (text.startsWith('select pg_advisory_xact_lock(')) {
          const waiting = previous;
          previous = new Promise(resolve => { unlock = resolve; });
          await waiting;
          sqlite.exec('begin');
          return { rows: [] };
        }
        assert.ok(unlock, 'The transaction must acquire its lock before accessing lease state');
        if (text === 'commit' || text === 'rollback') {
          sqlite.exec(text);
          unlock();
          return { rows: [] };
        }
        const statement = sqlite.prepare(text.replace(/\$\d+/g, '?').replace(/\bdefault\b/g, 'null'));
        statement.setReturnArrays(query.rowMode === 'array');
        return { rows: statement.all(...params.map(value => typeof value === 'boolean' ? Number(value) : value)) };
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
        if (specifier.endsWith('/server/auth') || specifier.endsWith('/server/db')) {
          return { url: import.meta.url, shortCircuit: true };
        }
        if (specifier.startsWith('.')) return nextResolve(specifier + '.ts', context);
        if (specifier === 'next/server') return nextResolve('next/server.js', context);
      }
      return nextResolve(specifier, context);
    },
  });

  try {
    const { POST } = await import(routeUrl);
    const exchange = id => POST(new Request(origin, {
      method: 'POST', headers: { origin }, body: JSON.stringify({ idToken: id, timezone: 'UTC' }),
    }));
    const active = id => sqlite.prepare('select count(*) as total from session where user_id = ?').get(id).total;
    const batch = async (id, attempts, accepted) => {
      const results = await Promise.all(Array.from({ length: attempts }, () => exchange(id)));
      assert.equal(results.filter(result => result.status === 200).length, accepted);
      for (const result of results) {
        if (result.status === 200) assert.ok(result.headers.has('set-cookie'));
        else {
          assert.equal(result.status, 429);
          assert.equal(result.headers.get('set-cookie'), null);
        }
      }
    };

    await batch('host-one', 7, 5);
    assert.equal(active('host-one'), 5);
    sqlite.exec("update session set expires_at = '2000-01-01' where id = (select min(id) from session)");
    await batch('host-one', 2, 1);
    assert.equal(active('host-one'), 5);

    // Ending every lease restores device capacity while the issuance window is still open.
    sqlite.prepare('delete from session where user_id = ?').run('host-one');
    await batch('host-one', 6, 4);
    assert.equal(active('host-one'), 4);
    await batch('host-two', 1, 1);
    assert.equal(active('host-two'), 1);

    sqlite.exec("update verification set expires_at = '2000-01-01'");
    await batch('host-one', 1, 1);
    assert.equal(active('host-one'), 5);
  } finally {
    hooks.deregister();
    if (priorOrigin === undefined) delete process.env.DAYMARK_APP_URL;
    else process.env.DAYMARK_APP_URL = priorOrigin;
    sqlite.close();
  }
});
