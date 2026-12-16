import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { registerHooks } from 'node:module';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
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

function png(width, height, scanlines, { depth = 8, indexed = false, alpha = false, interlaced = false, colors = palette } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = depth;
  header[9] = indexed ? 3 : alpha ? 4 : 0;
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

function* ppm(width, height, row) {
  yield Buffer.from(`P6\n${width} ${height}\n255\n`);
  for (let y = 0; y < height; y++) yield row;
}

async function encode(command, args, raster) {
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'] });
  const completed = once(child, 'close');
  const bytes = Array.fromAsync(child.stdout);
  const [chunks, , [status]] = await Promise.all([bytes, pipeline(Readable.from(raster), child.stdin), completed]);
  assert.equal(status, 0, command);
  return Buffer.concat(chunks);
}

function webpChunk(type, data) {
  const result = Buffer.alloc(8 + data.length + (data.length % 2));
  result.write(type, 'ascii');
  result.writeUInt32LE(data.length, 4);
  data.copy(result, 8);
  return result;
}

function webp(...chunks) {
  return webpChunk('RIFF', Buffer.concat([Buffer.from('WEBP'), ...chunks]));
}

function animatedWebp(size, frames, alpha = false) {
  const extended = Buffer.alloc(10);
  extended[0] = alpha ? 0x12 : 0x02;
  extended.writeUIntLE(size - 1, 4, 3);
  extended.writeUIntLE(size - 1, 7, 3);
  const frame = Buffer.alloc(16);
  frame.writeUIntLE(size - 1, 6, 3);
  frame.writeUIntLE(size - 1, 9, 3);
  frame.writeUIntLE(100, 12, 3);
  return webp(webpChunk('VP8X', extended), webpChunk('ANIM', Buffer.alloc(6)),
    ...frames.map(image => webpChunk('ANMF', Buffer.concat([frame, image]))));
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

  // Check a complete indexed PNG whose rows exceed 16 MiB.
  const width = 16 * 1024 * 1024 + 1;
  const wideRows = Buffer.alloc(2 * (width + 1));
  const wideIndexed = { indexed: true, colors: Buffer.from(Array.from({ length: 17 * 3 }, (_, i) => i)) };
  wideRows[width] = 1;
  wideRows[width + 1] = 2; // Up needs the first row, including its final sample.
  const wide = png(width, 2, wideRows, wideIndexed);
  assert.ok(wide.length <= maximumPhotoBytes);
  const count = storageWrites.length;
  const responses = await Promise.all([POST(request(wide)), POST(request(original, 'other'))]);
  assert.deepEqual(responses.map(response => response.status), [201, 201]);
  assert.equal(storageWrites.length, count + 2);
  assert.equal(profileWrites.length, count + 2);
  wideRows[wideRows.length - 1] = 16; // Reconstructs palette index 17.
  await reject(png(width, 2, wideRows, wideIndexed));
  await assertStored(wide, 'image/png');
  await assertStored(original, 'image/png', 'other');

  // Adam7 pass 6 needs exactly 16 MiB of unpacked row storage. Pass 7
  // needs compressed blocks and uses Up to read the previous row.
  const adamWidth = 32 * 1024 * 1024;
  const shortPassBytes = 2 * (adamWidth / 8 + 1) + (adamWidth / 4 + 1) + 3 * (adamWidth / 2 + 1);
  const adamRows = Buffer.alloc(shortPassBytes + 2 * (adamWidth + 1));
  adamRows[shortPassBytes + adamWidth] = 1;
  adamRows[shortPassBytes + adamWidth + 1] = 2;
  const adamOptions = { ...wideIndexed, interlaced: true };
  const wideAdam = png(adamWidth, 4, adamRows, adamOptions);
  await accept(wideAdam, 'image/png');
  adamRows[adamRows.length - 1] = 16;
  await reject(png(adamWidth, 4, adamRows, adamOptions));
  await assertStored(wideAdam, 'image/png');

  const jpeg = await encode('cjpeg', [], ppm(16, 16, Buffer.alloc(16 * 3, 96)));
  await accept(jpeg, 'image/jpeg');
  const scan = jpeg.indexOf(Buffer.from([0xff, 0xda])) + 2;
  const scanStart = scan + jpeg.readUInt16BE(scan);
  await reject(Buffer.concat([jpeg.subarray(0, scanStart + 1), jpeg.subarray(-2)]));
  await assertStored(jpeg, 'image/jpeg');

  // The padded 4:2:0 coefficient planes exceed the previous 192 MB budget.
  const dimension = 8400;
  const colorRow = Buffer.alloc(dimension * 3);
  for (let x = 0; x < dimension; x++) colorRow[x * 3] = 120;
  const progressive = await encode('cjpeg', ['-progressive', '-sample', '2x2'],
    ppm(dimension, dimension, colorRow));
  assert.ok(progressive.includes(Buffer.from([0xff, 0xc2])));
  await accept(progressive, 'image/jpeg');

  const size = 32;
  const rows = Buffer.alloc((size + 1) * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) rows[y * (size + 1) + 1 + x] = (x * 73 + y * 29) % 256;
  }
  const staticWebp = await encode('cwebp', ['-quiet', '-lossless', '-o', '-', '--', '-'], [png(size, size, rows)]);
  assert.equal(staticWebp.toString('ascii', 12, 16), 'VP8L');
  const lossless = staticWebp.subarray(20, 20 + staticWebp.readUInt32LE(16));
  const incompleteFrame = webpChunk('VP8L', lossless.subarray(0, Math.floor(lossless.length / 2)));
  await accept(staticWebp, 'image/webp');
  await reject(webp(incompleteFrame));
  await assertStored(staticWebp, 'image/webp');

  const fullFrame = staticWebp.subarray(12);
  const animationWebp = animatedWebp(size, [fullFrame, fullFrame]);
  await accept(animationWebp, 'image/webp');
  await reject(animatedWebp(size, [fullFrame, incompleteFrame]));
  await assertStored(animationWebp, 'image/webp');

  const repeatedFrameSize = 2048;
  const repeatedFrameCount = 129;
  const flatPng = png(repeatedFrameSize, repeatedFrameSize,
    Buffer.alloc((repeatedFrameSize + 1) * repeatedFrameSize));
  const repeatedFrame = await encode('cwebp', ['-quiet', '-lossless', '-o', '-', '--', '-'], [flatPng]);
  assert.ok(repeatedFrameSize ** 2 * repeatedFrameCount > 512 * 1024 * 1024);
  const repeatedAnimation = animatedWebp(repeatedFrameSize,
    Array(repeatedFrameCount).fill(repeatedFrame.subarray(12)));
  await accept(repeatedAnimation, 'image/webp');

  const largeWebpSize = 6000;
  const photoRows = Buffer.alloc((largeWebpSize + 1) * largeWebpSize);
  const largeLossless = await encode('cwebp', ['-quiet', '-lossless', '-m', '0', '-o', '-', '--', '-'],
    [png(largeWebpSize, largeWebpSize, photoRows)]);
  assert.equal(largeLossless.toString('ascii', 12, 16), 'VP8L');
  await accept(largeLossless, 'image/webp');
  await accept(animatedWebp(largeWebpSize, [largeLossless.subarray(12)]), 'image/webp');

  const alphaStride = 2 * largeWebpSize + 1;
  const alphaRows = Buffer.alloc(alphaStride * largeWebpSize);
  for (let y = 0; y < largeWebpSize; y++) alphaRows.fill(128, y * alphaStride + 1, (y + 1) * alphaStride);
  const largeAlpha = await encode('cwebp', ['-quiet', '-m', '0', '-o', '-', '--', '-'],
    [png(largeWebpSize, largeWebpSize, alphaRows, { alpha: true })]);
  assert.equal(largeAlpha.toString('ascii', 30, 34), 'ALPH');
  await accept(largeAlpha, 'image/webp');
  await accept(animatedWebp(largeWebpSize, [largeAlpha.subarray(30)], true), 'image/webp');

  const distinctFrames = [];
  for (let i = 0; i < 15; i++) {
    photoRows.fill(i * 16);
    for (let y = 0; y < largeWebpSize; y++) photoRows[y * (largeWebpSize + 1)] = 0;
    const largeWebp = await encode('cwebp', ['-quiet', '-m', '0', '-o', '-', '--', '-'],
      [png(largeWebpSize, largeWebpSize, photoRows)]);
    assert.equal(largeWebp.toString('ascii', 12, 16), 'VP8 ');
    if (i === 0) {
      await accept(largeWebp, 'image/webp');
      const payload = largeWebp.subarray(20, 20 + largeWebp.readUInt32LE(16));
      await reject(webp(webpChunk('VP8 ', payload.subarray(0, 12))));
      await assertStored(largeWebp, 'image/webp');
    }
    distinctFrames.push(largeWebp.subarray(12));
  }
  assert.equal(new Set(distinctFrames.map(frame => frame.toString('base64'))).size, distinctFrames.length);
  assert.ok(largeWebpSize ** 2 * distinctFrames.length > 512 * 1024 * 1024);
  await accept(animatedWebp(largeWebpSize, distinctFrames), 'image/webp');
});
