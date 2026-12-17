import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { Storage } from '@google-cloud/storage';

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function chunk(type, data = Buffer.alloc(0)) {
  const result = Buffer.alloc(12 + data.length);
  result.writeUInt32BE(data.length);
  result.write(type, 4, 'ascii');
  data.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}

const palette = Buffer.from([0, 0, 0, 255, 255, 255]);

function png(width, height, scanlines, { depth = 8, indexed = false, interlaced = false, colors = palette } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = depth;
  header[9] = indexed ? 3 : 0;
  header[12] = interlaced ? 1 : 0;
  return Buffer.concat([
    pngSignature, chunk('IHDR', header), ...(indexed ? [chunk('PLTE', colors)] : []),
    chunk('IDAT', deflateSync(scanlines)), chunk('IEND'),
  ]);
}

function animation(secondFrameRows, includeDefault, indexed = false) {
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
  const firstFrameRows = Buffer.from(indexed ? [0, 1, 2, 0] : [0, 80, 0, 160]);
  const primary = png(1, 2, firstFrameRows, { indexed });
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
    export const getAuth = () => ({ api: { getSession: ({ headers }) => {
      const account = headers.get('cookie');
      if (account === 'session=host') return { user: { id: 'fixture-host' } };
      if (account === 'session=other') return { user: { id: 'fixture-other' } };
      return null;
    } } });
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
  const photos = new Map();
  t.mock.method(Storage.prototype, 'bucket', () => ({
    file: (key) => ({
      save: async (bytes) => {
        storageWrites.push(bytes);
        photos.set(key, bytes);
      },
      download: async () => [photos.get(key)],
    }),
  }));

  const { writes: profileWrites } = await import(database);
  const { GET, POST } = await import(routeUrl.href);
  const { maximumPhotoBytes } = await import('../server/profile-photo.ts');
  const request = (body, account = 'host') => new Request('http://localhost/api/profile/photo', {
    method: body ? 'POST' : 'GET', body, headers: account ? { cookie: 'session=' + account } : {},
  });
  async function assertStored(bytes, mime, account = 'host') {
    const response = await GET(request(undefined, account));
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
  async function reject(bytes, status = 400, account = 'host') {
    const count = storageWrites.length;
    assert.equal((await POST(request(bytes, account))).status, status);
    assert.equal(storageWrites.length, count);
    assert.equal(profileWrites.length, count);
  }

  const original = png(1, 2, Buffer.from([0, 90, 0, 120]));
  await accept(original, 'image/png');
  await reject(pngSignature);
  await reject(original.subarray(0, 45));
  await reject(png(1, 2, Buffer.from([0, 50])));
  await reject(Buffer.from('<svg/>'));
  await reject(Buffer.alloc(maximumPhotoBytes + 1), 413);
  await reject(original, 401, false);
  await assertStored(original, 'image/png');
  assert.equal(profileWrites.length, 1);

  for (const includeDefault of [true, false]) {
    const complete = animation(Buffer.from([0, 40, 0, 120]), includeDefault);
    await accept(complete, 'image/png');
    await reject(animation(Buffer.from([0, 40]), includeDefault));
    await assertStored(complete, 'image/png');

    const indexed = animation(Buffer.from([0, 1, 2, 0]), includeDefault, true);
    await accept(indexed, 'image/png');
    await reject(animation(Buffer.from([0, 1, 2, 1]), includeDefault, true));
    await assertStored(indexed, 'image/png');
  }

  const indexed = png(2, 2, Buffer.from([1, 1, 255, 2, 0, 1]), { indexed: true });
  await accept(indexed, 'image/png');
  await reject(png(2, 2, Buffer.from([1, 1, 255, 2, 1, 1]), { indexed: true }));
  await assertStored(indexed, 'image/png');

  // A 5x1 image visits four nonempty Adam7 passes.
  const interlaced = { indexed: true, interlaced: true, depth: 2 };
  const passes = Buffer.from([0, 0x3f, 0, 0x7f, 0, 0x3f, 0, 0x1f]);
  await accept(png(5, 1, passes, interlaced), 'image/png');
  await reject(png(5, 1, passes.subarray(0, -1), interlaced));

  assert.equal((await POST(request(original, 'other'))).status, 201);
  await assertStored(original, 'image/png', 'other');

  // Adam7 pass 6 needs exactly 16 MiB of unpacked row storage. Pass 7
  // needs compressed blocks and uses Up to read the previous row.
  const adamWidth = 32 * 1024 * 1024;
  const shortPassBytes = 2 * (adamWidth / 8 + 1) + (adamWidth / 4 + 1) + 3 * (adamWidth / 2 + 1);
  const adamRows = Buffer.alloc(shortPassBytes + 2 * (adamWidth + 1));
  adamRows[shortPassBytes + adamWidth] = 1;
  adamRows[shortPassBytes + adamWidth + 1] = 2;
  const adamOptions = { indexed: true, interlaced: true, colors: Buffer.alloc(17 * 3) };
  const wideAdam = png(adamWidth, 4, adamRows, adamOptions);
  await accept(wideAdam, 'image/png');
  await assertStored(original, 'image/png', 'other');
});
