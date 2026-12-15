import assert from 'node:assert/strict';
import test from 'node:test';
import { readPublicJsonBody } from '../server/public-json-body.ts';

function streamedRequest(source, headers) {
  const body = new ReadableStream(source, { highWaterMark: 0 });
  return new Request('https://daymark.example.invalid/', { method: 'POST', body, duplex: 'half', headers });
}

test('public JSON rejects an oversized stream before parsing or waiting for EOF', { timeout: 1000 }, async () => {
  let pulls = 0;
  let cancelled = false;
  const request = streamedRequest({
    pull(controller) {
      pulls += 1;
      if (pulls > 2) {
        controller.error(new Error('The reader continued past the byte limit'));
        return;
      }
      controller.enqueue(Uint8Array.of(0x20, 0x20, 0x20));
    },
    cancel() { cancelled = true; },
  });
  assert.equal(request.headers.has('content-length'), false);

  const result = await readPublicJsonBody(request, 5);
  assert.equal(result.status, 413);
  assert.deepEqual(await result.json(), { error: 'Request body is too large.' });
  assert.equal(pulls, 2);
  assert.equal(cancelled, true);
});

test('public JSON uses Content-Length for early rejection and still measures smaller declarations', { timeout: 1000 }, async () => {
  const declaredLarge = streamedRequest({ pull() { assert.fail('The body should remain unread'); } }, { 'content-length': '6' });
  assert.equal((await readPublicJsonBody(declaredLarge, 5)).status, 413);

  const declaredSmall = streamedRequest({
    start(controller) {
      controller.enqueue(new Uint8Array(6));
      controller.close();
    },
  }, { 'content-length': '1' });
  assert.equal((await readPublicJsonBody(declaredSmall, 5)).status, 413);
});

test('public JSON accepts an object at the byte limit and preserves malformed-body handling', async () => {
  const expected = { name: 'É' };
  const bytes = new TextEncoder().encode(JSON.stringify(expected));
  const split = bytes.indexOf(0xc3) + 1;
  const request = streamedRequest({
    start(controller) {
      controller.enqueue(bytes.subarray(0, split));
      controller.enqueue(bytes.subarray(split));
      controller.close();
    },
  });
  assert.deepEqual(await readPublicJsonBody(request, bytes.byteLength), expected);

  for (const body of ['{', '[]', 'null', null]) {
    const request = new Request('https://daymark.example.invalid/', { method: 'POST', body });
    assert.equal(await readPublicJsonBody(request, 16), null);
  }
});
