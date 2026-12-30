import assert from 'node:assert/strict';
import test from 'node:test';
import { trustedClientSource } from '../server/client-source.ts';

const header = 'X-Neander-Client-IP';
const source = (headers, name = header) => trustedClientSource(new Headers(headers), name);

test('the visitor address comes only from the header Neander names', () => {
  const others = { 'x-forwarded-for': '192.0.2.1', 'x-real-ip': '192.0.2.2' };
  assert.equal(source({ [header]: '198.51.100.7', ...others }), '198.51.100.7');
  assert.equal(source(others), null, 'No other header is a fallback');
  for (const name of ['', 'not a header']) assert.equal(source({ [header]: '198.51.100.7' }, name), null, 'No binding, no address');
  for (const value of ['', 'unknown', '198.51.100.300', '198.51.100.7, 192.0.2.1']) assert.equal(source({ [header]: value }), null, value);
  assert.equal(source({ [header]: '::ffff:198.51.100.7' }), '198.51.100.7');
  assert.equal(source({ [header]: '2001:db8:1:2::1' }), source({ [header]: '2001:db8:1:2:ffff::9' }), 'One connection counts once');
  assert.notEqual(source({ [header]: '2001:db8:1:2::1' }), source({ [header]: '2001:db8:1:3::1' }));
});
