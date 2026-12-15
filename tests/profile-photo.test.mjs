import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { Storage } from '@google-cloud/storage';
import sharp from 'sharp';

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function chunk(type, data = Buffer.alloc(0)) {
  const result = Buffer.alloc(12 + data.length);
  result.writeUInt32BE(data.length);
  result.write(type, 4, 'ascii');
  data.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}

function grayscalePng(width, height, scanlines, ...animationChunks) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  return Buffer.concat([
    pngSignature, chunk('IHDR', header), chunk('IDAT', deflateSync(scanlines)),
    ...animationChunks, chunk('IEND'),
  ]);
}

function animation(secondFrameRows, includeDefault) {
  const control = Buffer.alloc(8);
  control.writeUInt32BE(2);
  const frame = (sequence) => {
    const data = Buffer.alloc(26);
    data.writeUInt32BE(sequence);
    data.writeUInt32BE(1, 4);
    data.writeUInt32BE(2, 8);
    data.writeUInt16BE(1, 20);
    data.writeUInt16BE(10, 22);
    return chunk('fcTL', data);
  };
  const frameData = (sequence, rows) => {
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(sequence);
    return chunk('fdAT', Buffer.concat([prefix, deflateSync(rows)]));
  };
  const firstFrameRows = Buffer.from([0, 80, 0, 160]);
  const primary = grayscalePng(1, 2, firstFrameRows);
  return Buffer.concat([
    primary.subarray(0, 33), chunk('acTL', control),
    ...(includeDefault ? [frame(0)] : []),
    primary.subarray(33, -12),
    ...(includeDefault ? [] : [frame(0), frameData(1, firstFrameRows)]),
    frame(includeDefault ? 1 : 2), frameData(includeDefault ? 2 : 3, secondFrameRows), chunk('IEND'),
  ]);
}

test('profile photo validation preserves the saved image and profile on rejected uploads', async (t) => {
  const routeUrl = new URL('../app/api/profile/photo/route.ts', import.meta.url);
  const serverUrl = new URL('../server/', import.meta.url);
  const moduleUrl = (source) => 'data:text/javascript,' + encodeURIComponent(source);
  const auth = moduleUrl(`
    export const getAuth = () => ({ api: { getSession: ({ headers }) =>
      headers.has('cookie') ? { user: { id: 'fixture-host' } } : null } });
  `);
  const database = moduleUrl(`
    export const writes = [];
    export const getDb = () => ({ update: () => ({ set: (fields) => ({
      where: async () => { writes.push(fields); },
    }) }) });
  `);
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === routeUrl.href && specifier.includes('/server/')) {
        const name = specifier.split('/').at(-1);
        const fixture = { auth, db: database }[name];
        return nextResolve(fixture ?? new URL(name + '.ts', serverUrl).href, context);
      }
      if (context.parentURL?.startsWith(serverUrl.href) && /^\.\/[^.]+$/.test(specifier)) {
        return nextResolve(specifier + '.ts', context);
      }
      return nextResolve(specifier, context);
    },
  });
  t.after(() => hook.deregister());

  const bucket = process.env.NEANDER_STORAGE_BUCKET;
  process.env.NEANDER_STORAGE_BUCKET = 'daymark-fixture';
  t.after(() => {
    if (bucket === undefined) delete process.env.NEANDER_STORAGE_BUCKET;
    else process.env.NEANDER_STORAGE_BUCKET = bucket;
  });
  const storageWrites = [];
  t.mock.method(Storage.prototype, 'bucket', () => ({
    file: () => ({
      save: async (bytes) => { storageWrites.push(bytes); },
      download: async () => [storageWrites.at(-1)],
    }),
  }));

  const { writes: profileWrites } = await import(database);
  const { GET, POST } = await import(routeUrl.href);
  const { maximumPhotoBytes } = await import('../server/profile-photo.ts');
  const request = (body, signedIn = true) => new Request('http://localhost/api/profile/photo', {
    method: body ? 'POST' : 'GET', body, headers: signedIn ? { cookie: 'session=fixture' } : {},
  });
  async function assertStored(bytes, mime) {
    const response = await GET(request());
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), mime);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  }
  async function accept(bytes, mime) {
    assert.ok(bytes.length <= maximumPhotoBytes);
    const count = storageWrites.length;
    const response = await POST(request(bytes));
    assert.equal(response.status, 201);
    const { url } = await response.json();
    assert.equal(storageWrites.length, count + 1);
    assert.equal(profileWrites.length, count + 1);
    assert.equal(profileWrites.at(-1).image, url);
    await assertStored(bytes, mime);
  }
  async function reject(bytes, status = 400, signedIn = true) {
    const count = storageWrites.length;
    assert.equal((await POST(request(bytes, signedIn))).status, status);
    assert.equal(storageWrites.length, count);
    assert.equal(profileWrites.length, count);
  }

  const original = grayscalePng(1, 2, Buffer.from([0, 90, 0, 120]));
  await accept(original, 'image/png');
  await reject(pngSignature);
  await reject(grayscalePng(1, 2, Buffer.from([0, 50])));
  await reject(Buffer.from('<svg/>'));
  await reject(Buffer.alloc(maximumPhotoBytes + 1), 413);
  await reject(original, 401, false);
  await assertStored(original, 'image/png');

  for (const includeDefault of [true, false]) {
    const complete = animation(Buffer.from([0, 40, 0, 120]), includeDefault);
    await accept(complete, 'image/png');
    await reject(animation(Buffer.from([0, 40]), includeDefault));
    await assertStored(complete, 'image/png');
  }

  const large = grayscalePng(4097, 4096, Buffer.alloc((4097 + 1) * 4096));
  await accept(large, 'image/png');

  const pixels = sharp({ create: { width: 9, height: 9, channels: 3, background: 'red' } });
  await accept(await pixels.clone().png({ progressive: true }).toBuffer(), 'image/png');
  for (const format of ['jpeg', 'webp']) {
    const bytes = await pixels.clone().toFormat(format).toBuffer();
    await accept(bytes, 'image/' + format);
    await reject(bytes.subarray(0, 16));
    await assertStored(bytes, 'image/' + format);
  }
});
